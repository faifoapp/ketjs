/**
 * Lantern: an API reference and try-it console for OpenAPI 3 documents, built on
 * Faifo Design. The server side renders a complete page; the
 * browser bundle (`@faifoapp/lantern/browser`) mounts the application on it.
 */
export {
  type MessageKey,
  SPEC_LOCALES,
  SPEC_MESSAGES,
  type SpecLocale,
  specLocale,
  specTranslator,
  type Translate,
} from './messages.ts'
export * from './model.ts'
export * from './page.ts'
export * from './request.ts'
export {
  exampleOf,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_ROWS,
  type SchemaRow,
  schemaRows,
  typeLabel,
} from './schema.ts'
export {
  emptyRoute,
  MethodBadge,
  routeFrom,
  routeSearch,
  SchemaView,
  SpecApp,
  type SpecBrand,
  type SpecRoute,
  type SpecState,
  type SpecViewProps,
  type TryPhase,
  type TryState,
} from './views.tsx'
export { type MountSpecOptions, mountSpec, type SpecController } from './client.ts'
