/**
 * The browser runtime. It owns everything the views may not touch: the
 * address, focus, the network and the try-it drafts. Reference links and
 * the search form remain native when the runtime is unavailable.
 */
import { domHost, effect, type HostNode, type Mounted, mount, signal } from '@faifoapp/ketjs-view'
import { attachClientModalInteractions } from 'faifo-design'
import { languageHref, LOCALE_QUERY, matchTheme, readAppearance, THEME_QUERY } from './appearance.ts'
import { matchSpecLocale, specTranslator } from './messages.ts'
import { findOperation, readSpec, type SpecModel, type SpecOperation } from './model.ts'
import { jsonTokens } from './payload.ts'
import {
  type BuiltRequest,
  buildRequest,
  credentialOptions,
  curlOf,
  fieldName,
  initialValues,
  newIdempotencyKey,
  readResponse,
} from './request.ts'
import {
  emptyRoute,
  fieldId,
  GENERATE_SUFFIX,
  isDarkTheme,
  operationTriggerId,
  ReferenceBar,
  routeFrom,
  routeSearch,
  SIGN_IN_CANCEL_ID,
  SIGN_IN_FORM_ID,
  SIGN_IN_ID,
  SIGN_OUT_ID,
  type SourceFeedback,
  SpecDialogs,
  type SpecBrand,
  SpecMain,
  type SpecRoute,
  type SpecState,
  TRY_CANCEL_ID,
  TRY_ENABLE_ID,
  TRY_EXIT_ID,
  TRY_FORM_ID,
  TRY_RESET_ID,
  TRY_SIGN_IN_ID,
  type TryState,
  typedSchemes,
} from './views.tsx'

export type MountSpecOptions = {
  /** The application root: an element carrying `data-faifo-design`. */
  root: HTMLElement
  /** An OpenAPI document already in the page. Takes precedence over `specUrl`. */
  document?: unknown
  /** Where to fetch the OpenAPI document from when none is given. */
  specUrl?: string
  locale?: string
  brand: SpecBrand
  /** Seconds before an unanswered try-it request is abandoned. Default 30. */
  timeoutSeconds?: number
  /** Attaches the design-system runtime (drawer, search dialog, tree keys) once the page has settled. */
  attachInteractions?: (root: HTMLElement) => () => void
  fetch?: typeof fetch
}

export type SpecController = {
  /** Navigates in place, as a link click would. */
  navigate: (route: SpecRoute, mode?: 'push' | 'replace') => void
  dispose: () => void
}

/** Typing pauses this long before the curl preview is rebuilt. */
const PREVIEW_DELAY_MS = 150

const blankTry = (): TryState => ({ values: {}, problems: {}, phase: 'idle', response: null, preview: null })

const isSecretField = (name: string) => name.startsWith('auth.')

export const mountSpec = (options: MountSpecOptions): SpecController => {
  const { root } = options
  const appearanceDefaults = {
    locale: options.locale ?? root.dataset.specBaseLocale ?? root.closest('[lang]')?.getAttribute('lang'),
    theme: matchTheme(root.dataset.specBaseTheme ?? root.dataset.theme),
  }
  const appearance = signal(readAppearance(new URLSearchParams(location.search), appearanceDefaults))
  const currentUrl = signal(location.href)
  const darkMedia = window.matchMedia('(prefers-color-scheme: dark)')
  const systemDark = signal(darkMedia.matches)
  const onSystemTheme = (event: MediaQueryListEvent) => systemDark.set(event.matches)
  const translator = () => specTranslator(appearance().locale)
  const applyAppearance = () => {
    currentUrl.set(location.href)
    const next = readAppearance(new URLSearchParams(location.search), appearanceDefaults)
    document.documentElement.lang = next.locale
    for (const element of [root, document.documentElement]) {
      if (next.theme === 'system') delete element.dataset.theme
      else element.dataset.theme = next.theme
    }
    document
      .querySelector('meta[name="color-scheme"]')
      ?.setAttribute('content', next.theme === 'system' ? 'light dark' : next.theme)
    appearance.set(next)
  }
  applyAppearance()
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis)
  const timeoutSeconds = options.timeoutSeconds ?? 30
  const basePath = location.pathname

  const state = signal<SpecState>({ kind: 'loading' })
  const source = signal<{ address: string; feedback: SourceFeedback | null }>({
    address: options.document === undefined ? (options.specUrl ?? '') : '',
    feedback: null,
  })
  let sourceRequest: AbortController | null = null
  let replacedSource = false
  const route = signal<SpecRoute>(routeFrom(location.search))
  const tryOperation = signal<string | null>(null)
  /** Settled try-it states by operation id. Drafts live outside the store so typing never re-renders. */
  const tries = signal<ReadonlyMap<string, TryState>>(new Map())
  const drafts = new Map<string, Record<string, string>>()
  /** Credentials are entered once, under Sign in, shared by every operation and kept only in this tab's memory. */
  const credentials = signal<Readonly<Record<string, string>>>({})
  const signInOpen = signal(false)
  let inflight: {
    operation: string
    controller: AbortController
    reason: 'cancel' | 'timeout' | null
  } | null = null

  const model = (): SpecModel | null => {
    const current = state()
    return current.kind === 'ready' && current.result.ok ? current.result.model : null
  }

  const draftOf = (operation: SpecOperation): Record<string, string> => {
    let values = drafts.get(operation.id)
    if (!values) {
      const current = model()
      values = current ? initialValues(current, operation, newIdempotencyKey) : {}
      drafts.set(operation.id, values)
    }
    return values
  }

  const tryState = (operation: SpecOperation): TryState => {
    const settled = tries().get(operation.id) ?? blankTry()
    return { ...settled, values: { ...draftOf(operation), ...credentials() } }
  }

  const setTry = (operation: SpecOperation, patch: Partial<TryState>) => {
    const next = new Map(tries.peek())
    next.set(operation.id, { ...(next.get(operation.id) ?? blankTry()), ...patch })
    tries.set(next)
  }

  const href = (target: SpecRoute) => `${basePath}${routeSearch(target, location.search)}`

  const props = () => ({
    state: state(),
    route: route(),
    t: translator(),
    href,
    brand: options.brand,
    tryState,
    timeoutSeconds,
    interactive: true,
    tryOperation: tryOperation(),
  })

  const region = (name: string): HTMLElement => {
    const element = root.querySelector<HTMLElement>(`[data-spec-region="${name}"]`)
    if (!element) throw new Error(`Spec: the page has no "${name}" region`)
    // Server markup is replaced rather than adopted: the client renders the same view, and
    // replacing keeps this runtime independent of hydration markers.
    element.replaceChildren()
    return element
  }

  const mainRegion = region('main')
  mainRegion.tabIndex = -1
  const host = domHost(document)
  // The DOM host's nodes are the document's own elements.
  const node = (element: HTMLElement) => element as unknown as HostNode
  let detachInteractions: (() => void) | null = null
  const attachOnce = () => {
    if (!detachInteractions && options.attachInteractions)
      detachInteractions = options.attachInteractions(root)
  }
  const dialogRegion = region('dialog')
  const mounted: Mounted[] = [
    mount(host, node(region('topbar')), () => {
      const current = model()
      const url = new URL(currentUrl())
      return ReferenceBar({
        brand: options.brand,
        t: translator(),
        theme: appearance().theme,
        systemDark: systemDark(),
        languageHref: (locale) => languageHref(basePath, url, locale),
        interactive: true,
        canSignIn: current !== null && typedSchemes(current).length > 0,
        signedIn: Object.values(credentials()).some((value) => value !== ''),
        ...source(),
      })
    }),
    mount(host, node(mainRegion), () => SpecMain(props())),
    mount(host, node(dialogRegion), () =>
      SpecDialogs({ signInOpen: signInOpen(), model: model(), t: translator(), credentials: credentials() }),
    ),
  ]

  const currentOperation = (): SpecOperation | null => {
    const current = model()
    return current ? findOperation(current, route().operation) : null
  }

  const syncTitle = () => {
    const t = translator()
    const current = model()
    const operation = currentOperation()
    const name = current?.title ?? t('spec.brand')
    document.title = operation
      ? `${operation.summary ?? operation.operationId ?? operation.path} · ${name} · ${t('spec.brand')}`
      : `${name} · ${t('spec.brand')}`
  }

  const applyRoute = (target: SpecRoute) => {
    const active = tryOperation.peek()
    const current = model()
    if (active && (!current || findOperation(current, target.operation)?.id !== active)) {
      if (inflight?.operation === active) {
        inflight.reason = 'cancel'
        inflight.controller.abort()
      }
      tryOperation.set(null)
    }
    route.set(target)
    currentUrl.set(location.href)
    syncTitle()
  }

  const focusLater = (id: string | null, scroll: 'nearest' | 'top' | 'none') => {
    requestAnimationFrame(() => {
      if (!root.isConnected) return
      const element = (id ? document.getElementById(id) : null) ?? mainRegion
      if (!root.contains(element)) return
      if (scroll === 'top') window.scrollTo({ top: 0 })
      else if (scroll === 'nearest') element.scrollIntoView({ block: 'nearest' })
      element.focus({ preventScroll: true })
    })
  }

  const navigate = (target: SpecRoute, mode: 'push' | 'replace' = 'push') => {
    const url = href(target)
    if (mode === 'push') history.pushState(null, '', url)
    else history.replaceState(null, '', url)
    const current = model()
    const id = current ? findOperation(current, target.operation)?.id : null
    applyRoute(target)
    focusLater(id ? operationTriggerId(id) : null, id ? 'nearest' : 'top')
  }

  // -------------------------------------------------------------------------
  // Loading

  const settle = (next: SpecState) => {
    state.set(next)
    syncTitle()
    // Hosts and tests can wait on this instead of guessing when the page is usable.
    root.dataset['specState'] = next.kind
    if (next.kind !== 'loading') attachOnce()
  }

  const explore = async (input: string) => {
    const address = input.trim()
    sourceRequest?.abort()
    sourceRequest = null
    let url: URL
    try {
      if (!address || address.length > 2048) throw new TypeError('Missing or oversized URL')
      url = new URL(address, document.baseURI)
      if (!/^https?:$/.test(url.protocol) || url.username || url.password)
        throw new TypeError('Unsupported URL')
    } catch {
      source.set({ address, feedback: 'sourceAddress' })
      return
    }
    const controller = new AbortController()
    sourceRequest = controller
    source.set({ address, feedback: 'sourceLoading' })
    try {
      const response = await fetcher(url.href, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      })
      if (!response.ok) throw new TypeError('OpenAPI request failed')
      const result = readSpec(await response.json())
      if (sourceRequest !== controller) return
      if (!result.ok) throw new TypeError('Not an OpenAPI document')
      const base = response.url || url.href
      const declared = result.model.servers.length ? result.model.servers : [{ url: '/', description: null }]
      const servers = declared.map((option) => {
        try {
          return { ...option, url: new URL(option.url, base).href }
        } catch {
          return option
        }
      })

      // A new document may reuse operation IDs or scheme names. Never carry its predecessor's state over.
      replacedSource = true
      const previous = inflight
      inflight = null
      previous?.controller.abort()
      closeSignIn()
      tryOperation.set(null)
      drafts.clear()
      tries.set(new Map())
      credentials.set({})
      navigate(emptyRoute, 'replace')
      settle({ kind: 'ready', result: { ok: true, model: { ...result.model, servers } } })
      source.set({ address, feedback: 'sourceLoaded' })
    } catch {
      if (sourceRequest === controller) source.set({ address, feedback: 'sourceFailed' })
    } finally {
      if (sourceRequest === controller) sourceRequest = null
    }
  }

  const load = async () => {
    if (replacedSource) return
    if (options.document !== undefined) {
      settle({ kind: 'ready', result: readSpec(options.document) })
      return
    }
    settle({ kind: 'loading' })
    if (!options.specUrl) {
      settle({ kind: 'failed', failure: { reason: 'network' } })
      return
    }
    try {
      const response = await fetcher(options.specUrl, { headers: { Accept: 'application/json' } })
      if (replacedSource) return
      if (!response.ok) {
        settle({ kind: 'failed', failure: { reason: 'fetch', status: response.status } })
        return
      }
      const text = await response.text()
      if (replacedSource) return
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        settle({ kind: 'failed', failure: { reason: 'json' } })
        return
      }
      settle({ kind: 'ready', result: readSpec(parsed) })
    } catch {
      if (!replacedSource) settle({ kind: 'failed', failure: { reason: 'network' } })
    }
  }

  // -------------------------------------------------------------------------
  // Try it

  const tryForm = (): HTMLFormElement | null => {
    const element = document.getElementById(TRY_FORM_ID)
    return element instanceof HTMLFormElement && root.contains(element) ? element : null
  }

  const syncPayload = (editor: HTMLTextAreaElement, paint: boolean) => {
    const overlay = editor.parentElement?.querySelector<HTMLElement>('[data-spec-payload-overlay]')
    if (!overlay) return
    if (paint) {
      const fragment = document.createDocumentFragment()
      for (const { text, kind } of jsonTokens(editor.value)) {
        if (!kind) fragment.append(text)
        else {
          const span = document.createElement('span')
          span.dataset['specPayloadToken'] = kind
          span.textContent = text
          fragment.append(span)
        }
      }
      fragment.append('\n')
      overlay.replaceChildren(fragment)
      editor.dataset['specPayloadReady'] = 'true'
    }
    overlay.scrollTop = editor.scrollTop
    overlay.scrollLeft = editor.scrollLeft
  }

  const onScroll = (event: Event) => {
    if (event.target instanceof HTMLTextAreaElement) syncPayload(event.target, false)
  }

  /** Copies what the reader typed into the drafts. Credentials are shown read-only; Sign in owns them. */
  const collect = (operation: SpecOperation, element: HTMLFormElement) => {
    const values = draftOf(operation)
    for (const [name, value] of new FormData(element)) {
      if (typeof value === 'string' && !isSecretField(name)) values[name] = value
    }
  }

  // -------------------------------------------------------------------------
  // Sign in

  let detachDialog: (() => void) | null = null
  /** Where focus returns: the opener may be re-rendered while the dialog is open. */
  let opener: string | null = null

  const openSignIn = (from: string) => {
    if (signInOpen.peek() || !model()) return
    // Typed drafts survive the re-render that follows signing in.
    const operation = currentOperation()
    const element = tryForm()
    if (operation && element) collect(operation, element)
    opener = from
    signInOpen.set(true)
    detachDialog = attachClientModalInteractions(root)
    // The runtime focuses the first control, the close button; a reader opened this to type.
    dialogRegion.querySelector<HTMLInputElement>('input')?.focus()
  }

  const closeSignIn = () => {
    if (!signInOpen.peek()) return
    detachDialog?.()
    detachDialog = null
    signInOpen.set(false)
    if (opener) document.getElementById(opener)?.focus()
    opener = null
  }

  const updateCredentials = (next: Record<string, string>) => {
    const kept = Object.fromEntries(Object.entries(next).filter(([, value]) => value !== ''))
    credentials.set(kept)
    const operation = currentOperation()
    if (!operation) return
    const problems = { ...(tries.peek().get(operation.id)?.problems ?? {}) }
    for (const name of Object.keys(problems)) if (isSecretField(name) && kept[name]) delete problems[name]
    setTry(operation, { problems, preview: previewOf(operation) })
  }

  const saveSignIn = (element: HTMLFormElement) => {
    const next: Record<string, string> = {}
    for (const [name, value] of new FormData(element))
      if (typeof value === 'string' && isSecretField(name)) next[name] = value.trim()
    updateCredentials(next)
    closeSignIn()
  }

  const previewOf = (operation: SpecOperation): string | null => {
    const current = model()
    if (!current) return null
    const built = buildRequest(current, operation, tryState(operation).values, location.origin)
    return built.ok ? curlOf(built.request) : null
  }

  let previewTimer: ReturnType<typeof setTimeout> | null = null
  const schedulePreview = (operation: SpecOperation) => {
    if (previewTimer) clearTimeout(previewTimer)
    previewTimer = setTimeout(() => {
      previewTimer = null
      if (currentOperation()?.id === operation.id) setTry(operation, { preview: previewOf(operation) })
    }, PREVIEW_DELAY_MS)
  }

  /** Writes into a control the reader may already have edited, where a re-rendered attribute would not show. */
  const setControl = (operation: SpecOperation, name: string, value: string) => {
    const control = document.getElementById(fieldId(operation, name))
    if (
      control instanceof HTMLInputElement ||
      control instanceof HTMLTextAreaElement ||
      control instanceof HTMLSelectElement
    ) {
      control.value = value
      if (control instanceof HTMLTextAreaElement) syncPayload(control, true)
    }
  }

  const focusFirstProblem = (operation: SpecOperation, problems: Readonly<Record<string, string>>) => {
    const first = Object.keys(problems)[0]
    if (first) document.getElementById(fieldId(operation, first))?.focus()
  }

  /** Cookie schemes need the browser to send its cookies, including to another origin. */
  const credentialsMode = (operation: SpecOperation): RequestCredentials => {
    const current = model()
    if (!current) return 'same-origin'
    const choices = credentialOptions(current, operation)
    const chosen =
      choices.find((choice) => choice.id === tryState(operation).values[fieldName.credential]) ?? choices[0]
    return chosen?.schemes.some((scheme) => scheme.type === 'apiKey' && scheme.in === 'cookie')
      ? 'include'
      : 'same-origin'
  }

  const send = async (operation: SpecOperation, request: BuiltRequest) => {
    const controller = new AbortController()
    const call: { operation: string; controller: AbortController; reason: 'cancel' | 'timeout' | null } = {
      operation: operation.id,
      controller,
      reason: null,
    }
    inflight = call
    const timer = setTimeout(() => {
      call.reason = 'timeout'
      controller.abort()
    }, timeoutSeconds * 1000)
    setTry(operation, { phase: 'sending', problems: {}, response: null, preview: curlOf(request) })
    const started = performance.now()
    try {
      const response = await fetcher(request.url, {
        method: request.method,
        headers: request.headers.map(([name, value]) => [name, value] as [string, string]),
        body: request.body,
        credentials: credentialsMode(operation),
        cache: 'no-store',
        signal: controller.signal,
      })
      const text = await response.text()
      if (inflight !== call) return
      setTry(operation, {
        phase: 'done',
        response: readResponse({
          status: response.status,
          statusText: response.statusText,
          headers: [...response.headers],
          text,
          durationMs: performance.now() - started,
        }),
      })
    } catch {
      if (inflight !== call) return
      setTry(operation, {
        phase:
          call.reason === 'timeout'
            ? 'timeout'
            : call.reason === 'cancel'
              ? 'cancelled'
              : navigator.onLine
                ? 'network'
                : 'offline',
      })
    } finally {
      clearTimeout(timer)
      if (inflight === call) inflight = null
    }
  }

  const submit = (operation: SpecOperation, element: HTMLFormElement) => {
    const current = model()
    if (!current || inflight) return
    collect(operation, element)
    if (!navigator.onLine) {
      setTry(operation, { phase: 'offline', response: null })
      return
    }
    const built = buildRequest(current, operation, tryState(operation).values, location.origin)
    if (!built.ok) {
      setTry(operation, { phase: 'invalid', problems: built.problems, response: null, preview: null })
      queueMicrotask(() => focusFirstProblem(operation, built.problems))
      return
    }
    void send(operation, built.request)
  }

  // -------------------------------------------------------------------------
  // Events: one listener per kind on the root, so re-rendered regions need no rebinding.

  const sameDocumentLink = (anchor: HTMLAnchorElement): URL | null => {
    if (anchor.target && anchor.target !== '_self') return null
    if (anchor.hasAttribute('download')) return null
    const url = new URL(anchor.href, location.href)
    return url.origin === location.origin && url.pathname === basePath ? url : null
  }

  const changeAppearance = (key: typeof LOCALE_QUERY | typeof THEME_QUERY, value: string) => {
    const operation = currentOperation()
    const form = tryForm()
    if (operation && form) collect(operation, form)
    const url = new URL(location.href)
    url.searchParams.set(key, value)
    history.replaceState(history.state, '', url)
    applyAppearance()
    syncTitle()
  }

  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    if (target.closest('#spec-retry')) {
      void load()
      return
    }
    if (target.closest('#spec-theme')) {
      changeAppearance(
        THEME_QUERY,
        isDarkTheme(appearance.peek().theme, systemDark.peek()) ? 'light' : 'dark',
      )
      return
    }
    const signIn = target.closest(`#${SIGN_IN_ID}, #${TRY_SIGN_IN_ID}`)
    if (signIn) {
      openSignIn(signIn.id)
      return
    }
    if (dialogRegion.contains(target)) {
      if (target.closest(`#${SIGN_OUT_ID}`)) {
        updateCredentials({})
        closeSignIn()
      } else if (target.closest(`#${SIGN_IN_CANCEL_ID}, [data-ui="modal-close"], [data-ui="modal-backdrop"]`))
        closeSignIn()
      return
    }
    const operation = currentOperation()
    if (operation && target.closest(`#${TRY_ENABLE_ID}`)) {
      tryOperation.set(operation.id)
      focusLater(TRY_FORM_ID, 'nearest')
      return
    }
    if (operation && target.closest(`#${TRY_EXIT_ID}`) && inflight?.operation !== operation.id) {
      tryOperation.set(null)
      focusLater(TRY_ENABLE_ID, 'nearest')
      return
    }
    if (operation && target.closest(`#${TRY_CANCEL_ID}`)) {
      if (inflight?.operation === operation.id) {
        inflight.reason = 'cancel'
        inflight.controller.abort()
      }
      return
    }
    if (operation && target.closest(`#${TRY_RESET_ID}`)) {
      const current = model()
      if (!current) return
      const body = initialValues(current, operation, newIdempotencyKey)[fieldName.body] ?? ''
      draftOf(operation)[fieldName.body] = body
      setControl(operation, fieldName.body, body)
      const problems = { ...(tries.peek().get(operation.id)?.problems ?? {}) }
      delete problems[fieldName.body]
      setTry(operation, { problems, preview: previewOf(operation) })
      return
    }
    const generate = target.closest(`[id$="${GENERATE_SUFFIX}"]`)
    if (operation && generate) {
      const control = document.getElementById(generate.id.slice(0, -GENERATE_SUFFIX.length))
      if (control instanceof HTMLInputElement) {
        control.value = newIdempotencyKey()
        draftOf(operation)[control.name] = control.value
        setTry(operation, { preview: previewOf(operation) })
        control.focus()
      }
      return
    }
    const anchor = target.closest('a[href]')
    if (!(anchor instanceof HTMLAnchorElement)) return
    const url = sameDocumentLink(anchor)
    const languagePicker = anchor.closest('[data-spec-language-picker]')
    if (languagePicker && url) {
      const locale = matchSpecLocale(url.searchParams.get(LOCALE_QUERY))
      if (!locale) return
      event.preventDefault()
      const menu = anchor.closest('details')
      if (menu) menu.open = false
      changeAppearance(LOCALE_QUERY, locale)
      root.querySelector<HTMLElement>('[data-spec-language-picker] summary')?.focus({ preventScroll: true })
      return
    }
    if (!url || (url.search === location.search && url.hash)) return
    event.preventDefault()
    if (anchor.hasAttribute('data-spec-operation-toggle')) {
      history.pushState(null, '', `${url.pathname}${url.search}${url.hash}`)
      applyRoute(routeFrom(url.search))
      focusLater(anchor.id, 'nearest')
      return
    }
    navigate(routeFrom(url.search))
  }

  const onSubmit = (event: SubmitEvent) => {
    const element = event.target
    if (!(element instanceof HTMLFormElement)) return
    if (element.matches('[data-spec-openapi-form]')) {
      event.preventDefault()
      void explore(String(new FormData(element).get('source') ?? ''))
      return
    }
    if (element.matches('[data-spec-search]')) {
      event.preventDefault()
      const data = new FormData(element)
      const query = String(data.get('q') ?? '').trim()
      const group = String(data.get('group') ?? '').trim()
      navigate({ ...emptyRoute, q: query || null, group: group || null })
      return
    }
    if (element.id === SIGN_IN_FORM_ID) {
      event.preventDefault()
      saveSignIn(element)
      return
    }
    if (element.id !== TRY_FORM_ID) return
    event.preventDefault()
    const operation = currentOperation()
    if (operation && tryOperation.peek() === operation.id && element.dataset['specTry'] === operation.id)
      submit(operation, element)
  }

  const onInput = (event: Event) => {
    const target = event.target
    if (target instanceof HTMLTextAreaElement) syncPayload(target, true)
    const element = tryForm()
    const operation = currentOperation()
    if (!element || !operation || !(event.target instanceof Node) || !element.contains(event.target)) return
    collect(operation, element)
    schedulePreview(operation)
  }

  const onPopState = () => {
    const before = currentOperation()
    applyAppearance()
    applyRoute(routeFrom(location.search))
    const active = currentOperation() ?? before
    focusLater(active ? operationTriggerId(active.id) : null, 'none')
  }

  const onOnline = () => {
    const operation = currentOperation()
    if (operation && tries.peek().get(operation.id)?.phase === 'offline') setTry(operation, { phase: 'idle' })
    if (state.peek().kind === 'failed') void load()
  }

  root.addEventListener('click', onClick)
  root.addEventListener('submit', onSubmit)
  root.addEventListener('input', onInput)
  root.addEventListener('change', onInput)
  root.addEventListener('scroll', onScroll, true)
  window.addEventListener('popstate', onPopState)
  window.addEventListener('online', onOnline)
  darkMedia.addEventListener('change', onSystemTheme)

  // Only an enabled console needs a preview. Preparing it never sends a request.
  const stopPreview = effect(() => {
    const operation = currentOperation()
    if (operation && tryOperation() === operation.id)
      queueMicrotask(() => {
        if (tryOperation.peek() === operation.id) setTry(operation, { preview: previewOf(operation) })
      })
  })
  const stopPayload = effect(() => {
    tries()
    if (!tryOperation()) return
    queueMicrotask(() => {
      const editor = tryForm()?.querySelector<HTMLTextAreaElement>('[data-spec-payload-json]')
      if (editor) syncPayload(editor, true)
    })
  })

  void load()

  return {
    navigate,
    dispose: () => {
      const pendingSource = sourceRequest
      sourceRequest = null
      pendingSource?.abort()
      replacedSource = true
      inflight?.controller.abort()
      if (previewTimer) clearTimeout(previewTimer)
      root.removeEventListener('click', onClick)
      root.removeEventListener('submit', onSubmit)
      root.removeEventListener('input', onInput)
      root.removeEventListener('change', onInput)
      root.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('popstate', onPopState)
      window.removeEventListener('online', onOnline)
      darkMedia.removeEventListener('change', onSystemTheme)
      detachDialog?.()
      detachInteractions?.()
      stopPreview()
      stopPayload()
      for (const entry of mounted) entry.dispose()
      credentials.set({})
    },
  }
}
