import { matchSpecLocale, specLocale } from './messages.ts'

export const LOCALE_QUERY = 'lanternLang'
export const THEME_QUERY = 'lanternTheme'
export type ReferenceTheme = 'system' | 'light' | 'dark'

export const matchTheme = (value: string | null | undefined): ReferenceTheme | undefined =>
  value === 'light' || value === 'dark' || value === 'system' ? value : undefined

export const readAppearance = (
  search: URLSearchParams,
  defaults: { locale?: string | null; theme?: ReferenceTheme },
) => ({
  locale: matchSpecLocale(search.get(LOCALE_QUERY)) ?? specLocale(defaults.locale),
  theme: matchTheme(search.get(THEME_QUERY)) ?? defaults.theme ?? 'system',
})

export const languageHref = (path: string, url: URL, locale: string): string => {
  const search = new URLSearchParams(url.searchParams)
  search.set(LOCALE_QUERY, locale)
  return `${path}?${search}${url.hash}`
}
