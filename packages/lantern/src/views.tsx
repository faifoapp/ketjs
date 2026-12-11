/**
 * Spec's render-pure views. They read the model, the route and the try-it
 * state, and return markup; they never touch the document, history or the
 * network. The browser runtime (`./client.ts`) owns those.
 */
import {
  ActionGroup,
  AppBrand,
  Badge,
  Button,
  Code,
  CodeBlock,
  DataTable,
  DescriptionList,
  Disclosure,
  EmptyState,
  Field,
  Icon,
  IconButton,
  Inline,
  LinkButton,
  LoadingState,
  Menu,
  ModalSheet,
  Notice,
  SearchField,
  Section,
  Select,
  Stack,
  Surface,
  Text,
  TextField,
  WorkspacePage,
} from 'faifo-design'
import type { Tone } from 'faifo-design'
import type { JSXChild, TemplateResult } from '@faifoapp/ketjs-view'
import type { ReferenceTheme } from './appearance.ts'
import { JSON_MEDIA } from './media.ts'
import { jsonTokens } from './payload.ts'
import {
  type MessageKey,
  referenceMessage,
  SPEC_LOCALES,
  type SpecLocale,
  type Translate,
} from './messages.ts'
import {
  findOperation,
  type HttpMethod,
  isIdempotencyHeader,
  isMutating,
  type JsonObject,
  type ParameterLocation,
  type SecurityScheme,
  searchOperations,
  resolvePointer,
  type SpecModel,
  type SpecOperation,
  type SpecParameter,
  type SpecProblem,
  type SpecResponse,
  type SpecResult,
  schemesAreAlternatives,
} from './model.ts'
import {
  credentialOptions,
  type FieldProblem,
  fieldName,
  isPublic,
  MAX_BODY_CHARS,
  type ReadResponse,
  schemeField,
  schemeTakesValue,
  tryParameters,
} from './request.ts'
import {
  exampleOf,
  MAX_SCHEMA_ROWS,
  type SchemaRow,
  schemaExample,
  schemaRowsForView,
  typeLabel,
} from './schema.ts'

export type SpecRoute = { operation: string | null; group: string | null; q: string | null }

export type LoadFailure = { reason: 'fetch'; status: number } | { reason: 'network' } | { reason: 'json' }

export type SpecState =
  | { kind: 'loading' }
  | { kind: 'failed'; failure: LoadFailure }
  | { kind: 'ready'; result: SpecResult }

export type TryPhase =
  | 'idle'
  | 'invalid'
  | 'sending'
  | 'done'
  | 'network'
  | 'offline'
  | 'timeout'
  | 'cancelled'

export type TryState = {
  values: Readonly<Record<string, string>>
  problems: Readonly<Record<string, FieldProblem>>
  phase: TryPhase
  response: ReadResponse | null
  /** The curl command for the current values, or null while they are invalid. */
  preview: string | null
}

export type SpecBrand = { href: string; image: string; darkImage: string }

export type SpecViewProps = {
  state: SpecState
  route: SpecRoute
  t: Translate
  /** Builds a link for a route; the runtime and the server must agree on it. */
  href: (route: SpecRoute) => string
  brand: SpecBrand
  /** The try-it state of an operation; views never create it. */
  tryState: (operation: SpecOperation) => TryState
  /** Seconds before an unanswered request is abandoned; shown in the timeout notice. */
  timeoutSeconds: number
}

/** The search result list is bounded; the page says how many were left out. */
export const MAX_SEARCH_RESULTS = 200

export const TRY_ENABLE_ID = 'spec-try-enable'
export const TRY_EXIT_ID = 'spec-try-exit'
export const TRY_FORM_ID = 'spec-try'
export const TRY_CANCEL_ID = 'spec-try-cancel'
export const TRY_RESET_ID = 'spec-try-reset-body'
/** Generate buttons carry this suffix on the id of the field they fill. */
export const GENERATE_SUFFIX = '-generate'
/** The topbar command that opens the sign-in dialog, and the try form's own way to it. */
export const SIGN_IN_ID = 'spec-sign-in'
export const TRY_SIGN_IN_ID = 'spec-try-sign-in'
export const SIGN_IN_DIALOG_ID = 'spec-sign-in-dialog'
export const SIGN_IN_FORM_ID = 'spec-sign-in-form'
export const SIGN_OUT_ID = 'spec-sign-out'
export const SIGN_IN_CANCEL_ID = 'spec-sign-in-cancel'

/** Schemes a reader can supply by typing a value; cookies come from the browser. */
export const typedSchemes = (model: SpecModel): readonly SecurityScheme[] =>
  model.securitySchemes.filter(schemeTakesValue)

/** Whether any credential has been entered in this tab. */
export const isSignedIn = (credentials: Readonly<Record<string, string>>): boolean =>
  Object.values(credentials).some((value) => value !== '')

export const emptyRoute: SpecRoute = { operation: null, group: null, q: null }

/** `?operation=` wins over `?group=`, which wins over `?q=`; blank values count as absent. */
export const routeFrom = (search: string | URLSearchParams): SpecRoute => {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search
  const read = (name: string) => {
    const value = params.get(name)?.trim()
    return value ? value : null
  }
  return { operation: read('operation'), group: read('group'), q: read('q') }
}

/** Writes a route into a query string, keeping unrelated parameters such as `lang`. */
export const routeSearch = (route: SpecRoute, base: string | URLSearchParams = ''): string => {
  const params = new URLSearchParams(base)
  for (const key of ['operation', 'group', 'q'] as const) {
    params.delete(key)
    const value = route[key]
    if (value) params.set(key, value)
  }
  const text = params.toString()
  return text ? `?${text}` : '?'
}

const METHOD_TONE: Record<HttpMethod, Tone> = {
  get: 'info',
  head: 'info',
  options: 'neutral',
  trace: 'neutral',
  post: 'positive',
  put: 'warning',
  patch: 'warning',
  delete: 'danger',
}

const methodKey = (method: HttpMethod): MessageKey => `spec.method.${method}`

export const MethodBadge = (props: { method: HttpMethod; t: Translate; size?: 'small' | 'default' }) => (
  <Badge
    label={props.t(methodKey(props.method))}
    tone={METHOD_TONE[props.method]}
    size={props.size ?? 'default'}
  />
)

const statusTone = (status: string | number): Tone => {
  const first = String(status)[0]
  if (first === '2') return 'positive'
  if (first === '3') return 'info'
  if (first === '4') return 'warning'
  if (first === '5') return 'danger'
  return 'neutral'
}

const operationTitle = (operation: SpecOperation): string =>
  operation.summary ?? operation.operationId ?? `${operation.method.toUpperCase()} ${operation.path}`

const domId = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '_')

/** Bytes in the reader's locale, e.g. `1.2 kB`. */
const bytes = (count: number, locale: string): string => {
  const format = (value: number, unit: string) =>
    `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value)} ${unit}`
  if (count < 1000) return format(count, 'B')
  if (count < 1_000_000) return format(count / 1000, 'kB')
  return format(count / 1_000_000, 'MB')
}

// ---------------------------------------------------------------------------
// Shell regions

type ReferenceProps = SpecViewProps & {
  interactive?: boolean
  tryOperation?: string | null
}

export const operationTriggerId = (operation: string) => `spec-operation-${encodeURIComponent(operation)}`

export const SpecMain = (props: ReferenceProps): TemplateResult => {
  const { state, t } = props
  if (state.kind === 'loading')
    return (
      <WorkspacePage title={t('spec.loading')} body={<LoadingState label={t('spec.loading')} lines={6} />} />
    )
  if (state.kind === 'failed') return <LoadFailurePage failure={state.failure} t={t} />
  if (!state.result.ok) return <ProblemPage problem={state.result.problem} t={t} />
  const model = state.result.model
  const { route } = props
  const opened = findOperation(model, route.operation)
  if (route.operation && !opened) return <NotFoundPage {...props} id={route.operation} />
  const group = model.groups.find((candidate) => candidate.id === route.group)
  if (!opened && route.group && !group) return <NotFoundPage {...props} id={route.group} />
  // Older links may contain all three parameters. Honor the open operation even when a filter does not match.
  const groupId = group && (!opened || group.operations.includes(opened)) ? group.id : null
  const query = route.group && !groupId ? null : route.q
  return <ReferencePage {...props} model={model} opened={opened} groupId={groupId} query={query} />
}

/**
 * Where credentials are entered once for every operation. Values stay in the runtime's
 * memory; the dialog only shows them, masked, so a reader can replace or clear them.
 */
export const SignInDialog = (props: {
  model: SpecModel
  t: Translate
  credentials: Readonly<Record<string, string>>
}): TemplateResult => {
  const { t } = props
  return (
    <ModalSheet
      id={SIGN_IN_DIALOG_ID}
      mode="client"
      presentation="dialog"
      size="small"
      title={t('spec.signIn.title')}
      description={t('spec.signIn.description')}
      closeLabel={t('spec.signIn.close')}
      body={
        <form id={SIGN_IN_FORM_ID} method="get" action="#" novalidate>
          <Stack
            items={typedSchemes(props.model).map((scheme) => {
              const name = schemeField(scheme)
              const key: MessageKey =
                scheme.type === 'http'
                  ? scheme.scheme === 'basic'
                    ? 'spec.try.basic'
                    : 'spec.try.bearer'
                  : 'spec.try.apiKey'
              return (
                <TextField
                  id={`${SIGN_IN_FORM_ID}-${domId(scheme.id)}`}
                  name={name}
                  label={t(key, { scheme: scheme.id })}
                  type="password"
                  autocomplete="off"
                  value={props.credentials[name] ?? ''}
                  help={t('spec.signIn.help', { where: schemeLocation(scheme, t) })}
                />
              )
            })}
          />
        </form>
      }
      actions={
        <ActionGroup
          actions={[
            <Button label={t('spec.signIn.save')} variant="primary" type="submit" form={SIGN_IN_FORM_ID} />,
            ...(isSignedIn(props.credentials)
              ? [<Button id={SIGN_OUT_ID} label={t('spec.signIn.signOut')} tone="danger" />]
              : []),
            <Button id={SIGN_IN_CANCEL_ID} label={t('spec.signIn.cancel')} />,
          ]}
        />
      }
    />
  )
}

/** The dialog region: empty until the runtime opens Sign in. */
export const SpecDialogs = (props: {
  signInOpen: boolean
  model: SpecModel | null
  t: Translate
  credentials: Readonly<Record<string, string>>
}): TemplateResult => (
  <>
    {props.signInOpen && props.model
      ? SignInDialog({ model: props.model, t: props.t, credentials: props.credentials })
      : null}
  </>
)

/** The complete application. The runtime mounts the regions separately. */
export const SpecApp = (props: SpecViewProps): TemplateResult => ReferenceApp({ ...props, theme: 'system' })

type ReferenceAppProps = SpecViewProps & {
  theme: ReferenceTheme
  languageHref?: (locale: SpecLocale) => string
}

export const ReferenceApp = (props: ReferenceAppProps): TemplateResult => (
  <>
    {/* First in the root, so the dialog runtime finds it and makes the shell beside it inert. */}
    <div data-spec-region="dialog" />
    {SpecShell(props)}
  </>
)

export type SourceFeedback = 'sourceLoading' | 'sourceLoaded' | 'sourceAddress' | 'sourceFailed'

const LANGUAGE_NAMES: Record<SpecLocale, string> = {
  en: 'English',
  vi: 'Tiếng Việt',
  ja: '日本語',
  'zh-CN': '简体中文',
  es: 'Español',
}

const LANGUAGE_FLAGS: Record<SpecLocale, string> = {
  en: '🇬🇧',
  vi: '🇻🇳',
  ja: '🇯🇵',
  'zh-CN': '🇨🇳',
  es: '🇪🇸',
}

const LanguageFlag = (props: { locale: SpecLocale }) => (
  <span data-spec-language-flag aria-hidden="true">
    {LANGUAGE_FLAGS[props.locale]}
  </span>
)

export const ReferenceBar = (
  props: Pick<SpecViewProps, 't' | 'brand'> & {
    interactive?: boolean
    canSignIn?: boolean
    signedIn?: boolean
    theme: ReferenceTheme
    systemDark?: boolean
    languageHref?: (locale: SpecLocale) => string
    address?: string
    feedback?: SourceFeedback | null
  },
) => (
  <div data-spec-topbar-content>
    <div data-spec-topbar-brand>
      <AppBrand
        label={props.t('spec.brand')}
        href={props.brand.href}
        image={props.brand.image}
        darkImage={props.brand.darkImage}
      />
    </div>
    <form data-spec-openapi-form>
      <TextField
        id="spec-openapi-url"
        name="source"
        label={referenceMessage(props.t.locale, 'spec.reference.source')}
        labelHidden
        appearance="embedded"
        placeholder="https://example.com/openapi.json"
        inputMode="url"
        autocomplete="off"
        maxLength={2048}
        value={props.address ?? ''}
        disabled={!props.interactive}
      />
      <div data-spec-explore-action>
        <Button
          type="submit"
          label={referenceMessage(props.t.locale, 'spec.reference.explore')}
          variant="tertiary"
          disabled={!props.interactive}
        />
      </div>
    </form>
    <div data-spec-topbar-account>
      <div data-spec-language-picker>
        <Menu
          id="spec-language"
          label={`${referenceMessage(props.t.locale, 'spec.reference.language')} · ${LANGUAGE_NAMES[props.t.locale]}`}
          trigger={<LanguageFlag locale={props.t.locale} />}
          align="end"
          mobileAlign="end"
          selectionMode="single"
          items={SPEC_LOCALES.map((locale) => ({
            id: locale,
            label: LANGUAGE_NAMES[locale],
            leading: <LanguageFlag locale={locale} />,
            checked: locale === props.t.locale,
            href: props.languageHref?.(locale),
            disabled: !props.languageHref,
          }))}
        />
      </div>
      <IconButton
        id="spec-theme"
        icon={<Icon name={isDarkTheme(props.theme, props.systemDark) ? 'moon' : 'sun'} />}
        label={referenceMessage(
          props.t.locale,
          isDarkTheme(props.theme, props.systemDark)
            ? 'spec.reference.theme.switchLight'
            : 'spec.reference.theme.switchDark',
        )}
        pressed={isDarkTheme(props.theme, props.systemDark)}
        disabled={!props.interactive}
      />
      <Button
        id={SIGN_IN_ID}
        label={props.t(props.signedIn ? 'spec.signIn.signedIn' : 'spec.signIn.open')}
        variant={props.signedIn ? 'secondary' : 'primary'}
        controls={SIGN_IN_DIALOG_ID}
        disabled={!props.interactive || !props.canSignIn}
      />
    </div>
    {props.feedback && (
      <div data-spec-openapi-feedback role="status" aria-live="polite">
        <Text breakWord>{referenceMessage(props.t.locale, `spec.reference.${props.feedback}`)}</Text>
      </div>
    )}
  </div>
)

export const isDarkTheme = (theme: ReferenceTheme, systemDark = false): boolean =>
  theme === 'dark' || (theme === 'system' && systemDark)

const SpecShell = (props: ReferenceAppProps): TemplateResult => (
  <>
    <header data-spec-region="topbar">
      <ReferenceBar {...props} />
    </header>
    <main data-spec-region="main">
      <SpecMain {...props} />
    </main>
  </>
)

// ---------------------------------------------------------------------------
// Pages

const LoadFailurePage = (props: { failure: LoadFailure; t: Translate }) => {
  const { t, failure } = props
  const message =
    failure.reason === 'fetch'
      ? t('spec.problem.fetch', { status: String(failure.status) })
      : failure.reason === 'json'
        ? t('spec.problem.json')
        : t('spec.problem.network')
  return (
    <WorkspacePage
      title={t('spec.problem.title')}
      body={
        <Notice
          tone="danger"
          title={t('spec.problem.title')}
          message={message}
          actions={<Button label={t('spec.problem.retry')} variant="primary" id="spec-retry" />}
        />
      }
    />
  )
}

const ProblemPage = (props: { problem: SpecProblem; t: Translate }) => {
  const { problem, t } = props
  const key =
    problem.code === 'not-object'
      ? 'problemObject'
      : problem.code === 'no-paths'
        ? 'problemPaths'
        : 'problemVersion'
  const detail = t.locale === 'en' ? problem.detail : referenceMessage(t.locale, `spec.reference.${key}`)
  return (
    <WorkspacePage
      title={t('spec.problem.title')}
      body={<Notice tone="danger" title={t('spec.problem.title')} message={detail} />}
    />
  )
}

const NotFoundPage = (props: SpecViewProps & { id: string }) => (
  <WorkspacePage
    title={props.t('spec.operation.notFoundTitle')}
    body={
      <Surface
        body={
          <EmptyState
            icon="search"
            title={props.t('spec.operation.notFoundTitle')}
            message={props.t('spec.operation.notFoundMessage', { id: props.id })}
            actions={
              <LinkButton label={props.t('spec.operation.backToOverview')} href={props.href(emptyRoute)} />
            }
          />
        }
      />
    }
  />
)

/** A component that may render nothing, as the items of a Stack. */
const optional = (child: JSXChild | null): JSXChild[] => (child === null ? [] : [child])

const issueText = (issue: SpecModel['issues'][number], t: Translate): string => {
  if (t.locale === 'en') return issue.detail
  if (issue.code === 'invalid-operation') return referenceMessage(t.locale, 'spec.reference.issueOperation')
  if (issue.code === 'invalid-parameter') return referenceMessage(t.locale, 'spec.reference.issueParameter')
  if (issue.code === 'duplicate-operation-id')
    return referenceMessage(
      t.locale,
      'spec.reference.issueDuplicate',
      issue.detail.slice('operationId '.length, -' is used more than once'.length),
    )
  const circular = issue.detail.startsWith('circular reference ')
  return referenceMessage(
    t.locale,
    circular ? 'spec.reference.issueCircular' : 'spec.reference.issueReference',
    issue.detail.slice(circular ? 'circular reference '.length : 'cannot resolve '.length),
  )
}

const IssuesNotice = (props: { model: SpecModel; t: Translate }) =>
  props.model.issues.length === 0 ? null : (
    <Stack
      gap="compact"
      items={[
        <Notice
          tone="warning"
          announcement="off"
          title={props.t('spec.issues.title')}
          message={props.t('spec.issues.message', { count: props.model.issues.length })}
        />,
        <Disclosure
          summary={props.t('spec.issues.details')}
          body={
            <Stack
              gap="tight"
              items={props.model.issues.map((issue) => (
                <Inline
                  wrap
                  items={[
                    <Code value={issue.pointer} />,
                    <Text tone="muted">{issueText(issue, props.t)}</Text>,
                  ]}
                />
              ))}
            />
          }
        />,
      ]}
    />
  )

const schemeLocation = (scheme: SecurityScheme, t: Translate): string => {
  if (scheme.type === 'http' && scheme.scheme === 'bearer') return t('spec.auth.bearer')
  if (scheme.type === 'http' && scheme.scheme === 'basic') return t('spec.auth.basic')
  if (scheme.type === 'apiKey' && scheme.in && scheme.name)
    return t(`spec.auth.${scheme.in}` as MessageKey, { name: scheme.name })
  return scheme.scheme ?? scheme.type
}

const ReferencePanel = (props: { id: string; title: string; icon: JSXChild; body: JSXChild }) => (
  <section data-spec-reference-panel aria-labelledby={`${props.id}-heading`}>
    <header data-spec-reference-panel-heading>
      {props.icon}
      <div id={`${props.id}-heading`}>
        <Text as="h2" variant="headingLg" fontWeight="semibold">
          {props.title}
        </Text>
      </div>
    </header>
    <div data-spec-reference-panel-body>{props.body}</div>
  </section>
)

const ReferenceControls = (props: ReferenceProps & { model: SpecModel }) => {
  const { model, t } = props
  if (model.securitySchemes.length === 0) return null
  return (
    <ReferencePanel
      id="spec-authentication"
      icon={<Icon name="lock" />}
      title={t('spec.auth.title')}
      body={
        <Disclosure
          summary={t('spec.auth.scheme')}
          body={
            <DataTable
              title={t('spec.auth.scheme')}
              description={
                model.securitySchemes.length > 1
                  ? t(schemesAreAlternatives(model) ? 'spec.auth.anyOne' : 'spec.auth.perOperation')
                  : null
              }
              gutter="compact"
              responsive="stack"
              rows={model.securitySchemes}
              id={(scheme) => scheme.id}
              columns={[
                { key: 'scheme', label: t('spec.auth.scheme'), cell: (s) => <Code value={s.id} /> },
                { key: 'type', label: t('spec.auth.type'), cell: (s) => s.type },
                {
                  key: 'where',
                  label: t('spec.auth.where'),
                  cell: (s) => <Code value={schemeLocation(s, t)} />,
                },
              ]}
            />
          }
        />
      }
    />
  )
}

const ReferenceSearch = (props: SpecViewProps & { query: string | null; groupId: string | null }) => {
  const { t } = props
  const href = props.href(emptyRoute)
  const separator = href.indexOf('?')
  const action = separator < 0 ? href : href.slice(0, separator) || './'
  const fields = separator < 0 ? [] : [...new URLSearchParams(href.slice(separator))]
  return (
    <form data-spec-search role="search" aria-label={t('spec.search.label')} method="get" action={action}>
      {fields.map(([name, value]) => (
        <input type="hidden" name={name} value={value} />
      ))}
      {props.groupId && <input type="hidden" name="group" value={props.groupId} />}
      <SearchField
        id="spec-search"
        name="q"
        label={t('spec.search.label')}
        placeholder={t('spec.search.placeholder')}
        value={props.query ?? ''}
        autocomplete="off"
        maxLength={200}
      />
      <Button type="submit" label={t('spec.search.submit')} />
    </form>
  )
}

const ReferencePage = (
  props: ReferenceProps & {
    model: SpecModel
    opened: SpecOperation | null
    groupId: string | null
    query: string | null
  },
) => {
  const { model, t, opened, groupId, query } = props
  const grouped = groupId ? new Set(model.groups.find((group) => group.id === groupId)?.operations) : null
  const matches = (query ? searchOperations(model, query) : model.operations).filter(
    (operation) => !grouped || grouped.has(operation),
  )
  const visible = new Set(query ? matches.slice(0, MAX_SEARCH_RESULTS) : matches)
  if (opened) visible.add(opened)
  const groups = model.groups.flatMap((group) => {
    const operations = group.operations.filter((operation) => visible.has(operation))
    return operations.length > 0 ? [{ ...group, operations }] : []
  })
  return (
    <WorkspacePage
      eyebrow={t('spec.overview.eyebrow', { version: model.openapi })}
      title={model.title}
      status={model.version ? <Badge label={model.version} /> : undefined}
      body={
        <Stack
          items={[
            ...(model.description ? [<Paragraphs text={model.description} />] : []),
            ...optional(IssuesNotice({ model, t })),
            ...optional(ReferenceControls(props)),
            <ReferencePanel
              id="spec-operations"
              icon={<Icon name="route" />}
              title={t('spec.navigation.operations')}
              body={
                <Stack
                  items={[
                    <ReferenceSearch {...props} />,
                    ...(query
                      ? [
                          <Text breakWord>
                            {t('spec.search.count', {
                              count: matches.length,
                              total: model.operations.length,
                              query,
                            })}
                          </Text>,
                        ]
                      : []),
                    ...(query && matches.length > MAX_SEARCH_RESULTS
                      ? [
                          <Notice
                            tone="info"
                            announcement="off"
                            title={t('spec.search.title')}
                            message={t('spec.search.capped', { shown: MAX_SEARCH_RESULTS })}
                          />,
                        ]
                      : []),
                    ...(groupId || query
                      ? [<LinkButton label={t('spec.search.clear')} href={props.href(emptyRoute)} />]
                      : []),
                    groups.length === 0 ? (
                      <EmptyState
                        title={t(query ? 'spec.search.emptyTitle' : 'spec.overview.emptyTitle')}
                        message={
                          query ? t('spec.search.emptyMessage', { query }) : t('spec.overview.emptyMessage')
                        }
                      />
                    ) : (
                      <Stack
                        gap="column"
                        items={groups.map((group) => (
                          <Disclosure
                            summary={group.label}
                            meta={
                              <Badge
                                label={
                                  group.operations.length === 1
                                    ? referenceMessage(t.locale, 'spec.reference.singleOperation')
                                    : t('spec.group.operations', { count: group.operations.length })
                                }
                                size="small"
                              />
                            }
                            open
                            body={
                              <Stack
                                gap="compact"
                                items={group.operations.map((operation) => (
                                  <OperationRow
                                    {...props}
                                    operation={operation}
                                    open={operation === opened}
                                  />
                                ))}
                              />
                            }
                          />
                        ))}
                      />
                    ),
                  ]}
                />
              }
            />,
            ...optional(ComponentSchemas(props)),
          ]}
        />
      }
    />
  )
}

const OperationRow = (
  props: ReferenceProps & {
    model: SpecModel
    operation: SpecOperation
    groupId: string | null
    query: string | null
    open: boolean
  },
) => {
  const { operation, open, t } = props
  const id = operationTriggerId(operation.id)
  const panelId = `spec-details-operation-${encodeURIComponent(operation.id)}`
  const target = { operation: open ? null : operation.id, group: props.groupId, q: props.query }
  return (
    <div data-spec-operation={METHOD_TONE[operation.method]}>
      <a
        id={id}
        data-spec-operation-toggle
        href={`${props.href(target)}#${encodeURIComponent(id)}`}
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={panelId}
        aria-current={open ? 'page' : undefined}
      >
        <Inline
          wrap
          gap="compact"
          blockAlign="center"
          items={[
            <MethodBadge method={operation.method} t={t} />,
            <Code value={operation.path} />,
            <Text breakWord fontWeight="semibold">
              {operationTitle(operation)}
            </Text>,
            ...(operation.deprecated
              ? [<Badge label={t('spec.operation.deprecated')} tone="warning" />]
              : []),
          ]}
        />
        <span data-spec-operation-chevron data-open={open ? true : undefined}>
          <Icon name="chevron-down" size="small" />
        </span>
      </a>
      <div id={panelId} data-spec-operation-details hidden={!open}>
        {open ? <OperationDetails {...props} /> : null}
      </div>
    </div>
  )
}

const asObject = (value: unknown): JsonObject | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : null

const ComponentSchemas = (props: SpecViewProps & { model: SpecModel }) => {
  const { model, t } = props
  const schemas = asObject(asObject(model.document['components'])?.['schemas'])
  if (!schemas || Object.keys(schemas).length === 0) return null
  return (
    <ReferencePanel
      id="spec-schemas"
      icon={<Icon name="layers-3" />}
      title={referenceMessage(t.locale, 'spec.reference.schemas')}
      body={
        <Stack
          items={Object.entries(schemas).map(([name, schema]) => (
            <Disclosure
              summary={name}
              body={<SchemaView document={model.document} schema={asObject(schema)} t={t} label={name} />}
            />
          ))}
        />
      }
    />
  )
}

/** Description text from the document is shown as plain paragraphs, never as markup. */
const Paragraphs = (props: { text: string }) => (
  <Stack
    gap="compact"
    items={props.text
      .split(/\n\s*\n/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean)
      .map((paragraph) => (
        <Text as="p" breakWord>
          {paragraph}
        </Text>
      ))}
  />
)

// ---------------------------------------------------------------------------
// Operation

const authSummary = (operation: SpecOperation, t: Translate): JSXChild => {
  if (operation.security === null) return <Text tone="muted">{t('spec.auth.unspecified')}</Text>
  if (isPublic(operation)) return <Badge label={t('spec.auth.public')} tone="positive" size="small" />
  // Requirements are alternatives (any one is accepted); the schemes inside one
  // requirement are all presented together.
  const joined = (parts: readonly JSXChild[][], word: string): JSXChild[] =>
    parts.flatMap((part, index) => (index === 0 ? part : [<Text tone="muted">{word}</Text>, ...part]))
  const requirements = operation.security.map((names) =>
    joined(
      names.map((name) => [<Code value={name} />]),
      t('spec.auth.and'),
    ),
  )
  return <Inline gap="tight" wrap blockAlign="baseline" items={joined(requirements, t('spec.auth.or'))} />
}

const extensionValue = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value))

const localObject = (document: JsonObject, value: unknown): JsonObject | null => {
  const object = asObject(value)
  const ref = object?.['$ref']
  return typeof ref === 'string' ? asObject(resolvePointer(document, ref)) : object
}

const localObjectChain = (document: JsonObject, value: unknown): JsonObject | null => {
  const seen = new Set<JsonObject>()
  let object = asObject(value)
  while (object && typeof object['$ref'] === 'string') {
    if (seen.has(object)) return null
    seen.add(object)
    try {
      object = localObject(document, object)
    } catch (error) {
      if (error instanceof URIError) return null
      throw error
    }
  }
  return object
}

const rawMedia = (source: JsonObject | null, mediaType: string): unknown =>
  asObject(source?.['content'])?.[mediaType]

const mediaExample = (
  document: JsonObject,
  media: JsonObject | null,
  resolveExample = localObject,
): unknown => {
  if (media?.['example'] !== undefined) return media['example']
  for (const item of Object.values(asObject(media?.['examples']) ?? {})) {
    const example = resolveExample(document, item)
    if (example?.['value'] !== undefined) return example['value']
  }
  return undefined
}

const presentExample = (mediaType: string, value: unknown) => {
  if (value === undefined) return null
  if (JSON_MEDIA.test(mediaType)) return { value: JSON.stringify(value, null, 2), language: 'json' }
  if (typeof value === 'string' && value.trim() !== '') return { value, language: null }
  return null
}

const rawOperation = (model: SpecModel, operation: SpecOperation, resolvePath = localObject) =>
  asObject(
    resolvePath(model.document, asObject(model.document['paths'])?.[operation.path])?.[operation.method],
  )

const requestExample = (
  model: SpecModel,
  operation: SpecOperation,
  body: NonNullable<SpecOperation['requestBody']>,
) => {
  const source = localObject(model.document, rawOperation(model, operation)?.['requestBody'])
  const explicit = mediaExample(model.document, asObject(rawMedia(source, body.mediaType)))
  if (explicit !== undefined) return presentExample(body.mediaType, explicit)
  if (!body.schema || !(JSON_MEDIA.test(body.mediaType) || /^text\/plain(?:;|$)/i.test(body.mediaType)))
    return null
  return presentExample(body.mediaType, exampleOf(model.document, body.schema))
}

const responseExample = (model: SpecModel, operation: SpecOperation, response: SpecResponse) => {
  const { document } = model
  const type = response.mediaType
  if (!type) return null
  const raw = asObject(rawOperation(model, operation, localObjectChain)?.['responses'])?.[response.status]
  const source = localObjectChain(document, raw)
  const media = localObjectChain(document, rawMedia(source, type))
  const explicit = mediaExample(document, media, localObjectChain)
  const schema = asObject(media?.['schema']) ?? response.schema
  return presentExample(type, explicit === undefined ? schemaExample(document, schema) : explicit)
}

const ExampleView = (props: {
  example: NonNullable<ReturnType<typeof presentExample>>
  label: string
  t: Translate
}) => (
  <Disclosure
    summary={referenceMessage(props.t.locale, 'spec.reference.example')}
    body={
      <CodeBlock label={props.label} language={props.example.language} wrap value={props.example.value} />
    }
  />
)

const OperationDetails = (props: ReferenceProps & { model: SpecModel; operation: SpecOperation }) => {
  const { operation, t } = props
  return (
    <Stack
      gap="loose"
      divided
      items={[
        ...(operation.description ? [<Paragraphs text={operation.description} />] : []),
        <DescriptionList
          label={t('spec.operation.facts')}
          columns={3}
          items={[
            ...(operation.operationId
              ? [
                  {
                    id: 'operation-id',
                    label: t('spec.operation.id'),
                    value: <Code value={operation.operationId} />,
                  },
                ]
              : []),
            { id: 'auth', label: t('spec.operation.auth'), value: authSummary(operation, t) },
            {
              id: 'idempotency',
              label: t('spec.operation.idempotency'),
              value: operation.idempotent
                ? t('spec.operation.idempotent')
                : t('spec.operation.notIdempotent'),
            },
            ...(operation.capability
              ? [
                  {
                    id: 'capability',
                    label: t('spec.operation.capability'),
                    value: (
                      <>
                        <Code value={operation.capability.key} />
                        {operation.capability.action ? ` · ${operation.capability.action}` : null}
                      </>
                    ),
                  },
                ]
              : []),
            ...operation.extensions.map((extension) => ({
              id: `extension-${extension.name}`,
              label: extension.name,
              value: <Code value={extensionValue(extension.value)} />,
            })),
          ]}
        />,
        <RequestSection {...props} />,
        <ResponsesSection {...props} />,
        <TrySurface {...props} />,
      ]}
    />
  )
}

const LOCATION_ORDER: readonly ParameterLocation[] = ['path', 'query', 'header', 'cookie']

const ParameterTable = (props: {
  parameters: readonly SpecParameter[]
  document: JsonObject
  t: Translate
  label: string
}) => (
  <DataTable
    label={props.label}
    gutter="compact"
    responsive="stack"
    rows={props.parameters}
    id={(parameter) => `${parameter.in}:${parameter.name}`}
    columns={[
      {
        key: 'name',
        label: props.t('spec.parameter.name'),
        priority: 'primary',
        kind: 'identifier',
        cell: (parameter) => (
          <Inline
            gap="tight"
            wrap
            items={[
              <Code value={parameter.name} />,
              ...(parameter.required
                ? [<Badge label={props.t('spec.parameter.required')} size="small" />]
                : []),
              ...(parameter.deprecated
                ? [<Badge label={props.t('spec.schema.deprecated')} tone="warning" size="small" />]
                : []),
            ]}
          />
        ),
      },
      {
        key: 'type',
        label: props.t('spec.parameter.type'),
        cell: (parameter) => <Code value={typeLabel(props.document, parameter.schema ?? undefined)} />,
      },
      {
        key: 'details',
        label: props.t('spec.parameter.details'),
        cell: (parameter) => {
          const { rows } = schemaRowsForView(props.document, parameter.schema, props.t.locale)
          const constraints = rows[0]?.constraints ?? []
          return (
            <Stack
              gap="tight"
              items={[
                ...(parameter.description ? [<Text breakWord>{parameter.description}</Text>] : []),
                ...(constraints.length
                  ? [
                      <Text tone="muted" breakWord>
                        {constraints.join(' · ')}
                      </Text>,
                    ]
                  : []),
              ]}
            />
          )
        },
      },
    ]}
  />
)

/** Decorates the visible, depth-first rows without changing traversal or relying on field paths. */
const schemaTreeRows = (rows: readonly SchemaRow[]) => {
  const laterSibling = new Set<number>()
  const lineage: number[] = []
  const paths = rows.map((row, index) => {
    const sibling = lineage[row.level - 1]
    if (sibling !== undefined) laterSibling.add(sibling)
    lineage.length = row.level - 1
    const ancestors = [...lineage]
    lineage.push(index)
    return ancestors
  })
  const nested = paths.some((ancestors) => ancestors.length > 0)
  return rows.map((row, index) => {
    const ancestors = paths[index] ?? []
    const parent = ancestors.at(-1)
    return {
      row,
      parent: parent === undefined ? undefined : rows[parent]?.name,
      branch: nested
        ? ancestors.map((ancestor) => (laterSibling.has(ancestor) ? '│   ' : '    ')).join('') +
          (laterSibling.has(index) ? '├──' : '└──')
        : '',
    }
  })
}

const rowNote = (row: SchemaRow, t: Translate): string | null => {
  if (row.unresolved === 'circular') return t('spec.schema.circular')
  if (row.unresolved === 'external') return t('spec.schema.external')
  if (row.unresolved === 'depth') return t('spec.schema.depth')
  return null
}

export const SchemaView = (props: {
  document: JsonObject
  schema: JsonObject | null
  t: Translate
  label: string
}) => {
  const { t } = props
  const { rows, truncated } = schemaRowsForView(props.document, props.schema, t.locale, {
    item: t('spec.schema.item'),
    value: t('spec.schema.value'),
    additional: t('spec.schema.additional'),
    variant: (index) => t('spec.schema.variant', { index }),
  })
  if (rows.length === 0) return <Text tone="muted">{t('spec.schema.empty')}</Text>
  return (
    <Stack
      gap="compact"
      items={[
        ...(truncated
          ? [
              <Notice
                tone="info"
                announcement="off"
                title={props.label}
                message={t('spec.schema.truncated', { count: MAX_SCHEMA_ROWS })}
              />,
            ]
          : []),
        <DataTable
          label={t('spec.schema.label', { name: props.label })}
          gutter="compact"
          rows={schemaTreeRows(rows)}
          id={({ row }) => row.id}
          columns={[
            {
              key: 'field',
              label: t('spec.schema.field'),
              cell: ({ row, branch, parent }) =>
                branch ? (
                  <span style="display: inline-flex; align-items: baseline; gap: var(--faifo-space-1)">
                    <span
                      aria-hidden="true"
                      data-spec-schema-branch
                      style="font-family: var(--faifo-font-mono); white-space: pre"
                    >
                      {branch}
                    </span>
                    <Code value={row.name} />
                    {parent !== undefined && (
                      <Text visuallyHidden>{referenceMessage(t.locale, 'spec.schema.parent', parent)}</Text>
                    )}
                  </span>
                ) : (
                  <Code value={row.name} />
                ),
            },
            {
              key: 'type',
              label: t('spec.schema.type'),
              cell: ({ row }) => (
                <Inline
                  gap="tight"
                  wrap
                  items={[
                    <Text>{row.type}</Text>,
                    ...(row.required ? [<Badge label={t('spec.schema.required')} size="small" />] : []),
                    ...(row.nullable ? [<Badge label={t('spec.schema.nullable')} size="small" />] : []),
                    ...(row.readOnly
                      ? [<Badge label={t('spec.schema.readOnly')} size="small" tone="info" />]
                      : []),
                    ...(row.writeOnly
                      ? [<Badge label={t('spec.schema.writeOnly')} size="small" tone="info" />]
                      : []),
                    ...(row.deprecated
                      ? [<Badge label={t('spec.schema.deprecated')} size="small" tone="warning" />]
                      : []),
                  ]}
                />
              ),
            },
            {
              key: 'details',
              label: t('spec.schema.details'),
              cell: ({ row }) => {
                const note = rowNote(row, t)
                return (
                  <Stack
                    gap="tight"
                    items={[
                      ...(row.description ? [<Text breakWord>{row.description}</Text>] : []),
                      ...(row.constraints.length
                        ? [
                            <Text tone="muted" breakWord>
                              {row.constraints.join(' · ')}
                            </Text>,
                          ]
                        : []),
                      ...(note ? [<Text tone="muted">{note}</Text>] : []),
                    ]}
                  />
                )
              },
            },
          ]}
        />,
      ]}
    />
  )
}

const RequestSection = (props: SpecViewProps & { model: SpecModel; operation: SpecOperation }) => {
  const { operation, t, model } = props
  const sections = LOCATION_ORDER.flatMap((location) => {
    const parameters = operation.parameters.filter((parameter) => parameter.in === location)
    if (parameters.length === 0) return []
    const title = t(`spec.request.${location}` as MessageKey)
    return [
      <Section
        title={title}
        body={<ParameterTable parameters={parameters} document={model.document} t={t} label={title} />}
      />,
    ]
  })
  const body = operation.requestBody
  const example = body ? requestExample(model, operation, body) : null
  return (
    <>
      <Section
        title={referenceMessage(t.locale, 'spec.reference.parameters')}
        body={
          sections.length > 0 ? (
            <Stack divided items={sections} />
          ) : (
            <Text tone="muted">{referenceMessage(t.locale, 'spec.reference.noParameters')}</Text>
          )
        }
      />
      {body && (
        <Section
          title={referenceMessage(
            t.locale,
            body.required ? 'spec.reference.requiredBody' : 'spec.reference.requestBody',
          )}
          actions={<Code value={body.mediaType} />}
          body={
            <Stack
              gap="compact"
              items={[
                ...(example && example.value.length <= MAX_BODY_CHARS
                  ? [<ExampleView example={example} t={t} label={t('spec.request.example')} />]
                  : []),
                <Text fontWeight="semibold">{referenceMessage(t.locale, 'spec.reference.schema')}</Text>,
                <SchemaView
                  document={model.document}
                  schema={body.schema}
                  t={t}
                  label={t('spec.request.body')}
                />,
              ]}
            />
          }
        />
      )}
    </>
  )
}

const ResponseBody = (props: {
  response: SpecResponse
  model: SpecModel
  operation: SpecOperation
  t: Translate
}) => {
  const { response, model, operation, t } = props
  const example = responseExample(model, operation, response)
  return (
    <Stack
      gap="compact"
      items={[
        ...(response.mediaType ? [<Code value={response.mediaType} />] : []),
        ...(example && example.value.length <= MAX_BODY_CHARS
          ? [
              <ExampleView
                example={example}
                t={t}
                label={`${response.status} ${referenceMessage(t.locale, 'spec.reference.example')}`}
              />,
            ]
          : []),
        ...(response.mediaType
          ? [<Text fontWeight="semibold">{referenceMessage(t.locale, 'spec.reference.schema')}</Text>]
          : []),
        response.mediaType ? (
          <SchemaView
            document={props.model.document}
            schema={response.schema}
            t={t}
            label={response.status}
          />
        ) : (
          <Text tone="muted">{t('spec.responses.noBody')}</Text>
        ),
        ...(response.headers.length
          ? [
              <DataTable
                caption={t('spec.responses.headers')}
                gutter="compact"
                rows={response.headers}
                id={(header) => header.name}
                columns={[
                  {
                    key: 'name',
                    label: t('spec.parameter.name'),
                    kind: 'identifier',
                    cell: (h) => <Code value={h.name} />,
                  },
                  {
                    key: 'type',
                    label: t('spec.parameter.type'),
                    cell: (h) => <Code value={typeLabel(props.model.document, h.schema ?? undefined)} />,
                  },
                  { key: 'details', label: t('spec.parameter.details'), cell: (h) => h.description ?? '' },
                ]}
              />,
            ]
          : []),
      ]}
    />
  )
}

const ResponsesSection = (props: SpecViewProps & { model: SpecModel; operation: SpecOperation }) => {
  const { operation, t } = props
  const firstSuccess = operation.responses.find((response) => response.status.startsWith('2'))?.status
  return (
    <Section
      title={t('spec.responses.title')}
      body={
        operation.responses.length === 0 ? (
          <Text tone="muted">{t('spec.responses.none')}</Text>
        ) : (
          <Stack
            divided
            items={operation.responses.map((response) => (
              <Disclosure
                summary={response.description || response.status}
                meta={<Badge label={response.status} tone={statusTone(response.status)} size="small" />}
                open={response.status === firstSuccess}
                body={<ResponseBody response={response} model={props.model} operation={operation} t={t} />}
              />
            ))}
          />
        )
      }
    />
  )
}

// ---------------------------------------------------------------------------
// Try it

const problemText = (problem: FieldProblem | undefined, t: Translate): string | null =>
  problem ? t(`spec.try.problem.${problem}` as MessageKey) : null

export const fieldId = (operation: SpecOperation, name: string): string =>
  `try-${domId(operation.id)}-${domId(name)}`

const TryFields = (
  props: Omit<SpecViewProps, 'state'> & { model: SpecModel; operation: SpecOperation; state: TryState },
) => {
  const { operation, t, model } = props
  const values = props.state.values
  const problems = props.state.problems
  const value = (name: string) => values[name] ?? ''
  const fields: JSXChild[] = []

  if (model.servers.length > 1)
    fields.push(
      <Select
        id={fieldId(operation, fieldName.server)}
        name={fieldName.server}
        label={t('spec.try.server')}
        value={value(fieldName.server) || model.servers[0]?.url}
        options={model.servers.map((server) => ({
          value: server.url,
          label: server.description ?? server.url,
        }))}
        error={problemText(problems[fieldName.server], t)}
      />,
    )
  else
    fields.push(
      <TextField
        id={fieldId(operation, fieldName.server)}
        name={fieldName.server}
        label={t('spec.try.server')}
        type="url"
        value={value(fieldName.server) || model.servers[0]?.url || ''}
        placeholder={model.servers[0]?.url ?? '/'}
        error={problemText(problems[fieldName.server], t)}
      />,
    )

  const options = credentialOptions(model, operation)
  if (isPublic(operation)) fields.push(<Text tone="muted">{t('spec.try.credentialPublic')}</Text>)
  else if (options.length > 0) {
    const chosen = options.find((option) => option.id === value(fieldName.credential)) ?? options[0]
    if (options.length > 1)
      fields.push(
        <Select
          id={fieldId(operation, fieldName.credential)}
          name={fieldName.credential}
          label={t('spec.try.credential')}
          value={chosen?.id ?? ''}
          options={options.map((option) => ({ value: option.id, label: option.id.replaceAll('+', ' + ') }))}
        />,
      )
    for (const scheme of chosen?.schemes ?? []) {
      if (!schemeTakesValue(scheme)) {
        if (scheme.type === 'apiKey' && scheme.in === 'cookie')
          fields.push(
            <Text tone="muted">{t('spec.try.cookie', { scheme: scheme.id, name: scheme.name ?? '' })}</Text>,
          )
        continue
      }
      const name = schemeField(scheme)
      const key: MessageKey =
        scheme.type === 'http'
          ? scheme.scheme === 'basic'
            ? 'spec.try.basic'
            : 'spec.try.bearer'
          : 'spec.try.apiKey'
      // Credentials are entered once, under Sign in; the form shows which one it will send.
      fields.push(
        <TextField
          id={fieldId(operation, name)}
          name={name}
          label={t(key, { scheme: scheme.id })}
          type="password"
          autocomplete="off"
          required
          readOnly
          value={value(name)}
          help={value(name) ? t('spec.try.signedInHelp') : null}
          error={problems[name] ? t('spec.try.signInRequired') : null}
        />,
      )
    }
  }

  for (const location of LOCATION_ORDER) {
    if (location === 'cookie') continue
    for (const parameter of tryParameters(operation).filter((candidate) => candidate.in === location)) {
      const name = fieldName.parameter(parameter)
      const id = fieldId(operation, name)
      if (isIdempotencyHeader(parameter)) {
        // Its "Generate key" command sits with the form's other commands, under the controls.
        fields.push(
          <TextField
            id={id}
            name={name}
            label={t('spec.try.idempotency')}
            required={parameter.required}
            value={value(name)}
            maxLength={255}
            help={t('spec.try.idempotencyHelp')}
            error={problemText(problems[name], t)}
          />,
        )
        continue
      }
      const { rows } = schemaRowsForView(model.document, parameter.schema, t.locale)
      const hint = [
        typeLabel(model.document, parameter.schema ?? undefined),
        ...(rows[0]?.constraints ?? []),
      ].join(' · ')
      fields.push(
        <TextField
          id={id}
          name={name}
          label={`${parameter.name} (${location})`}
          required={parameter.required}
          value={value(name)}
          help={parameter.description ? `${parameter.description} — ${hint}` : hint}
          error={problemText(problems[name], t)}
        />,
      )
    }
  }

  if (operation.requestBody) {
    const { mediaType, required } = operation.requestBody
    const id = fieldId(operation, fieldName.body)
    const body = value(fieldName.body)
    const json = JSON_MEDIA.test(mediaType)
    const error = problemText(problems[fieldName.body], t)
    fields.push(
      <Field
        type="textarea"
        id={id}
        name={fieldName.body}
        label={t('spec.try.body', { mediaType })}
        required={required}
        help={t('spec.try.bodyHelp')}
        error={error}
        control={
          <div data-spec-payload-frame>
            {json && <pre data-spec-payload-overlay aria-hidden="true" />}
            <textarea
              id={id}
              name={fieldName.body}
              class="spec-payload-editor"
              data-spec-payload-json={json ? true : undefined}
              aria-invalid={error ? 'true' : undefined}
              aria-describedby={error ? `${id}-help ${id}-error` : `${id}-help`}
              rows={8}
              required={required}
              autocapitalize="off"
              spellcheck="false"
              wrap="off"
            >
              {body}
            </textarea>
          </div>
        }
      />,
    )
  }
  return fields
}

const PayloadText = (value: string, json: boolean) =>
  json
    ? jsonTokens(value).map((token) =>
        token.kind ? <span data-spec-payload-token={token.kind}>{token.text}</span> : token.text,
      )
    : value

const ResponseView = (props: { response: ReadResponse; t: Translate }) => {
  const { response, t } = props
  const envelope = response.envelope
  return (
    <Section
      title={t('spec.try.response')}
      actions={
        <Inline
          gap="tight"
          blockAlign="center"
          items={[
            <Badge
              label={`${response.status} ${response.statusText}`.trim()}
              tone={statusTone(response.status)}
            />,
            <Text tone="muted" numeric>
              {t('spec.try.duration', { ms: response.durationMs })}
            </Text>,
            <Text tone="muted" numeric>
              {bytes(response.bytes, t.locale)}
            </Text>,
          ]}
        />
      }
      body={
        <Stack
          items={[
            ...(envelope
              ? [
                  <Notice
                    tone="danger"
                    announcement="off"
                    title={envelope.code ?? String(response.status)}
                    message={envelope.message ?? response.statusText}
                  />,
                  ...(envelope.fields.length
                    ? [
                        <DataTable
                          caption={t('spec.try.errorFields')}
                          gutter="compact"
                          rows={envelope.fields}
                          id={(field) => field.field || '(request)'}
                          columns={[
                            {
                              key: 'field',
                              label: t('spec.try.errorField'),
                              kind: 'identifier',
                              cell: (field) => <Code value={field.field || t('spec.try.requestField')} />,
                            },
                            {
                              key: 'issue',
                              label: t('spec.try.errorIssue'),
                              cell: (field) => field.codes.join(', '),
                            },
                          ]}
                        />,
                      ]
                    : []),
                ]
              : []),
            <DescriptionList
              columns={2}
              items={[
                {
                  id: 'request-id',
                  label: t('spec.try.requestId'),
                  value: response.requestId ? <Code value={response.requestId} /> : '—',
                },
                { id: 'content-type', label: t('spec.try.contentType'), value: response.contentType ?? '—' },
              ]}
            />,
            response.body === '' ? (
              <Text tone="muted">{t('spec.try.emptyBody')}</Text>
            ) : (
              <Stack
                gap="tight"
                items={[
                  // Like CodeBlock, this named scroll region is keyboard reachable.
                  <pre
                    data-spec-payload-response
                    aria-label={t('spec.try.responseBody')}
                    role="region"
                    tabindex="0"
                  >
                    <code>{PayloadText(response.body, response.json)}</code>
                  </pre>,
                  ...(response.truncated
                    ? [<Text tone="muted">{t('spec.try.truncated', { count: MAX_BODY_CHARS })}</Text>]
                    : []),
                ]}
              />
            ),
            <Disclosure
              summary={t('spec.try.responseHeaders')}
              meta={
                <Text tone="muted" numeric>
                  {String(response.headers.length)}
                </Text>
              }
              body={
                <DataTable
                  label={t('spec.try.responseHeaders')}
                  gutter="compact"
                  rows={response.headers}
                  id={([name]) => name}
                  columns={[
                    {
                      key: 'name',
                      label: t('spec.try.header'),
                      kind: 'identifier',
                      cell: ([name]) => <Code value={name} />,
                    },
                    {
                      key: 'value',
                      label: t('spec.try.value'),
                      cell: ([, value]) => <Text breakWord>{value}</Text>,
                    },
                  ]}
                />
              }
            />,
          ]}
        />
      }
    />
  )
}

const TryOutcome = (props: { state: TryState; t: Translate; timeoutSeconds: number }) => {
  const { state, t } = props
  switch (state.phase) {
    case 'invalid':
      return <Notice tone="danger" title={t('spec.try.title')} message={t('spec.try.invalid')} />
    case 'sending':
      return <LoadingState label={t('spec.try.sending')} lines={3} />
    case 'offline':
      return <Notice tone="warning" title={t('spec.try.offlineTitle')} message={t('spec.try.offline')} />
    case 'network':
      return <Notice tone="danger" title={t('spec.try.networkTitle')} message={t('spec.try.network')} />
    case 'timeout':
      return (
        <Notice
          tone="danger"
          title={t('spec.try.timeoutTitle')}
          message={t('spec.try.timeout', { seconds: props.timeoutSeconds })}
        />
      )
    case 'cancelled':
      return <Notice tone="warning" title={t('spec.try.cancelledTitle')} message={t('spec.try.cancelled')} />
    case 'done':
      return state.response ? <ResponseView response={state.response} t={t} /> : null
    default:
      return null
  }
}

const TrySurface = (props: ReferenceProps & { model: SpecModel; operation: SpecOperation }) => {
  const { operation, t } = props
  if (props.tryOperation !== operation.id)
    return (
      <Surface
        title={t('spec.try.title')}
        actions={
          <Button
            id={TRY_ENABLE_ID}
            label={referenceMessage(t.locale, 'spec.reference.tryEnable')}
            variant="primary"
            disabled={!props.interactive}
          />
        }
        body={<Text tone="muted">{referenceMessage(t.locale, 'spec.reference.tryHint')}</Text>}
      />
    )
  const state = props.tryState(operation)
  const sending = state.phase === 'sending'
  const keyParameter = tryParameters(operation).find(isIdempotencyHeader)
  const options = credentialOptions(props.model, operation)
  const chosen = options.find((option) => option.id === state.values[fieldName.credential]) ?? options[0]
  const typed = isPublic(operation) ? [] : (chosen?.schemes.filter(schemeTakesValue) ?? [])
  const entered = typed.length > 0 && typed.every((scheme) => !!state.values[schemeField(scheme)])
  return (
    <Surface
      title={t('spec.try.title')}
      actions={
        <Button
          id={TRY_EXIT_ID}
          label={referenceMessage(t.locale, 'spec.reference.tryExit')}
          disabled={sending}
        />
      }
      body={
        <form
          id={TRY_FORM_ID}
          data-spec-try={operation.id}
          method="get"
          action="#"
          novalidate
          tabIndex={-1}
          aria-busy={sending ? 'true' : null}
        >
          <Stack
            items={[
              ...(isMutating(operation.method)
                ? [
                    <Notice
                      tone="warning"
                      announcement="off"
                      title={t('spec.try.mutatingTitle')}
                      message={t('spec.try.mutating')}
                    />,
                  ]
                : []),
              <Stack items={TryFields({ ...props, state }) as JSXChild[]} />,
              <ActionGroup
                actions={[
                  <Button label={t('spec.try.send')} variant="primary" type="submit" loading={sending} />,
                  ...(sending ? [<Button id={TRY_CANCEL_ID} label={t('spec.try.cancel')} />] : []),
                  ...(typed.length > 0
                    ? [
                        <Button
                          id={TRY_SIGN_IN_ID}
                          label={entered ? t('spec.try.changeCredentials') : t('spec.try.signIn')}
                          controls={SIGN_IN_DIALOG_ID}
                          disabled={sending}
                        />,
                      ]
                    : []),
                  ...(operation.requestBody
                    ? [<Button id={TRY_RESET_ID} label={t('spec.try.resetBody')} disabled={sending} />]
                    : []),
                  ...(keyParameter
                    ? [
                        <Button
                          id={`${fieldId(operation, fieldName.parameter(keyParameter))}${GENERATE_SUFFIX}`}
                          label={t('spec.try.generate')}
                          disabled={sending}
                        />,
                      ]
                    : []),
                ]}
              />,
              ...(state.preview
                ? [
                    <Disclosure
                      summary={t('spec.try.curl')}
                      body={
                        <CodeBlock
                          label={t('spec.try.curlLabel')}
                          language="shell"
                          wrap
                          value={state.preview}
                        />
                      }
                    />,
                  ]
                : []),
              <div data-spec-outcome aria-live="polite">
                {TryOutcome({ state, t, timeoutSeconds: props.timeoutSeconds })}
              </div>,
            ]}
          />
        </form>
      }
    />
  )
}
