import { KetError } from '../kernel/errors.ts'
import { isDateText } from '../kernel/types.ts'
import type { Adapter, FieldBase } from '../types.ts'
import { parseDecimal } from './changeset.ts'
import { parseDateTime } from './time.ts'

const charLimit = 191
const decimalPrecision = 65
const decimalScale = 30

export const mysqlCollation = 'utf8mb4_0900_bin'
const keyType = `VARCHAR(${charLimit}) CHARACTER SET utf8mb4 COLLATE ${mysqlCollation}`
const textType = `TEXT CHARACTER SET utf8mb4 COLLATE ${mysqlCollation}`
export const mysqlDecimalType = `DECIMAL(${decimalPrecision},${decimalScale})`
export const mysqlKeyChars = charLimit
// The manifest calls tenant scope keys text, but they are indexed identifiers. Any
// other text field that joins an index is stored the same way, because InnoDB cannot
// index TEXT without a prefix and a prefix index cannot enforce uniqueness.
export function mysqlColumnBase(column: { base: FieldBase; by?: string }, indexed = false): FieldBase {
  return column.base === 'text' && (indexed || column.by === '(scope)') ? 'ref' : column.base
}

/**
 * The storage base of every column of one table. The artifact writer, the catalog
 * reader and the write path all use this one rule, so status matches the artifact.
 */
export function mysqlColumnBases(table: {
  columns: Readonly<Record<string, { base: FieldBase; by?: string }>>
  indexes: Readonly<Record<string, { fields: readonly string[] }>>
}): Record<string, FieldBase> {
  const indexed = new Set(Object.values(table.indexes).flatMap((index) => index.fields))
  return Object.fromEntries(
    Object.entries(table.columns).map(([name, column]) => [name, mysqlColumnBase(column, indexed.has(name))]),
  )
}

const sql: Record<FieldBase, string> = {
  id: `${keyType} PRIMARY KEY`,
  ref: keyType,
  text: textType,
  int: 'BIGINT',
  float: 'DOUBLE',
  decimal: mysqlDecimalType,
  bool: 'TINYINT(1)',
  json: 'JSON',
  date: 'DATE',
  datetime: 'DATETIME(3)',
}

/** Pure MySQL 8.4 identifier and column rendering. Does not load the driver. */
export const mysqlDialect: Readonly<Pick<Adapter, 'quoteIdent' | 'columnSql'>> = Object.freeze({
  quoteIdent(name) {
    if (
      !name ||
      [...name].length > 64 ||
      name.includes('\0') ||
      /[\u{10000}-\u{10ffff}]/u.test(name) ||
      !name.isWellFormed() ||
      name.endsWith(' ')
    )
      throw new KetError({
        code: 'E_MYSQL_IDENTIFIER',
        message: `invalid MySQL identifier ${JSON.stringify(name)}`,
      })
    return '`' + name.replaceAll('`', '``') + '`'
  },
  columnSql({ base }) {
    if (!Object.hasOwn(sql, base))
      throw new KetError({ code: 'E_MYSQL_FIELD', message: `unsupported MySQL field type "${base}"` })
    return sql[base]
  },
})

function invalid(field: string, requirement: string): never {
  throw new KetError({ code: 'E_MYSQL_FIELD', message: `${field} ${requirement} on MySQL 8.4` })
}

/** Validate before the server can round DECIMAL, replace UTF-8 or coerce a value. */
export function mysqlStoreValue(base: FieldBase, value: unknown, field: string): unknown {
  if (value == null) return value
  switch (base) {
    case 'id':
    case 'ref':
    case 'text': {
      if (typeof value !== 'string' || !value.isWellFormed())
        invalid(field, 'requires well-formed UTF-8 text')
      if (base === 'text' && Buffer.byteLength(value) > 65_535) invalid(field, 'exceeds 65,535 UTF-8 bytes')
      if (base !== 'text' && [...value].length > charLimit) invalid(field, `exceeds ${charLimit} characters`)
      return value
    }
    case 'int':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(field, 'requires a safe integer')
      return value
    case 'float':
      if (typeof value !== 'number' || !Number.isFinite(value)) invalid(field, 'requires a finite number')
      return value
    case 'decimal': {
      const parsed = parseDecimal(value)
      if (!parsed.ok) invalid(field, 'requires a plain decimal')
      const [whole = '', fraction = ''] = parsed.value.replace(/^-/, '').split('.')
      if (
        whole.replace(/^0+/, '').length > decimalPrecision - decimalScale ||
        fraction.replace(/0+$/, '').length > decimalScale
      )
        invalid(field, `exceeds ${mysqlDecimalType} without rounding`)
      return parsed.value
    }
    case 'bool':
      if (typeof value !== 'boolean') invalid(field, 'requires a boolean')
      return value
    case 'json':
      return JSON.stringify(value, (_key, item) => {
        if (
          item === undefined ||
          typeof item === 'bigint' ||
          typeof item === 'function' ||
          typeof item === 'symbol' ||
          (typeof item === 'number' &&
            (!Number.isFinite(item) || (Number.isInteger(item) && !Number.isSafeInteger(item)))) ||
          (typeof item === 'string' && !item.isWellFormed())
        )
          invalid(field, 'requires losslessly representable JSON')
        return item
      })
    case 'date':
      if (!isDateText(value) || value < '1000-01-01')
        invalid(field, 'requires a date between 1000-01-01 and 9999-12-31')
      return value
    case 'datetime': {
      const instant = parseDateTime(value)
      if (!instant || !/^[1-9]\d{3}-/.test(instant))
        invalid(field, 'requires a UTC instant in years 1000 through 9999')
      return instant.slice(0, -1).replace('T', ' ')
    }
  }
}

export function mysqlCompareValue(base: FieldBase | undefined, value: unknown, field: string): unknown {
  if (value == null || !base) return value
  if (base === 'json') invalid(field, 'does not support non-null JSON predicates')
  return mysqlStoreValue(base, value, field)
}
