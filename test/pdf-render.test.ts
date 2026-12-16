// What a reader sees and copies out of a PDF: which heading stands on which page, the text behind
// the glyphs, and the colours an image is declared with.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { interFontUrl, parseImage, parseReportMarkup, renderPdf } from '@faifoapp/ketjs/pdf'

const fontBytes = await readFile(interFontUrl())
// Every weight falls back to the one font, so one glyph map reads the whole document.
const render = (markup: string, images: Record<string, Uint8Array> = {}) => {
  const source = Buffer.from(renderPdf(parseReportMarkup(markup), { font: fontBytes, images })).toString(
    'latin1',
  )
  const maps = [...source.matchAll(/beginbfchar\n([\s\S]*?)\nendbfchar/g)].map((m) => m[1] as string)
  const unicode = new Map<string, string>()
  for (const [, glyph, text] of maps.join('\n').matchAll(/<([0-9A-F]{4})> <([0-9A-F]*)>/g))
    unicode.set(
      glyph as string,
      String.fromCharCode(
        ...((text as string).match(/.{4}/g) ?? []).map((unit) => Number.parseInt(unit, 16)),
      ),
    )
  const pages = [...source.matchAll(/stream\n([\s\S]*?)\nendstream/g)]
    .map((m) => m[1] as string)
    .filter((content) => content.includes(' Tf '))
    .map((content) =>
      [...content.matchAll(/<([0-9A-F]*)> Tj/g)].map((run) =>
        ((run[1] as string).match(/.{4}/g) ?? []).map((glyph) => unicode.get(glyph) ?? '').join(''),
      ),
    )
  return { source, pages, maps }
}
const table = (heads: string[], row: string, count: number) =>
  `<table><thead>${heads.map((head) => `<tr><th>${head}</th></tr>`).join('')}</thead><tbody>${Array.from(
    { length: count },
    (_, i) => `<tr><td>${row}${i}</td></tr>`,
  ).join('')}</tbody></table>`
const count = (page: string[], text: string) => page.filter((run) => run === text).length

test('pdf tables: only the table that continues repeats its heading', () => {
  const { pages } = render(`<report>${table(['ITEMS'], 'i', 90)}${table(['PAYMENTS'], 'p', 90)}</report>`)
  assert.ok(pages.length > 3)
  for (const page of pages) {
    const continues = page.some((run) => /^i\d/.test(run)) ? 'ITEMS' : 'PAYMENTS'
    assert.equal(page[0], continues, 'a page starts with the heading of the rows under it')
    for (const [heading, row] of [
      ['ITEMS', /^i\d/],
      ['PAYMENTS', /^p\d/],
    ] as const)
      assert.ok(count(page, heading) <= 1 && count(page, heading) >= (page.some((r) => row.test(r)) ? 1 : 0))
  }
  const rows = pages.flat().filter((run) => /^[ip]\d/.test(run))
  assert.equal(new Set(rows).size, 180)
  assert.equal(rows.length, 180)
})

test('pdf tables: text after a table does not continue its heading', () => {
  const { pages } = render(`<report>${table(['ITEMS'], 'i', 20)}${'<text>terms</text>'.repeat(120)}</report>`)
  assert.ok(pages.length > 2)
  assert.equal(count(pages.flat(), 'ITEMS'), 1)
})

test('pdf tables: a heading that moves to the next page is printed once and stays whole', () => {
  for (let lines = 30; lines < 60; lines++) {
    const { pages } = render(
      `<report>${'<text>x</text>'.repeat(lines)}${table(['ITEMS', 'SIZES'], 'i', 3)}</report>`,
    )
    const headed = pages.filter((page) => page.includes('ITEMS') || page.includes('SIZES'))
    for (const page of headed) {
      assert.equal(count(page, 'ITEMS'), 1, `${lines} lines before`)
      assert.equal(page[page.indexOf('ITEMS') + 1], 'SIZES', `${lines} lines before`)
    }
    assert.equal(pages.flat().filter((run) => /^i\d/.test(run)).length, 3)
  }
})

test('pdf text: decomposed letters use the composed glyphs and can be copied', () => {
  const name = 'Nguyễn Thế Tiếng Việt'
  const composed = render(`<report><text>${name.normalize('NFC')}</text></report>`)
  const decomposed = render(`<report><text>${name.normalize('NFD')}</text></report>`)
  assert.deepEqual(decomposed.pages, [[name.normalize('NFC')]])
  assert.equal(decomposed.source, composed.source)
})

test('pdf text: the Unicode map is well formed beyond the first plane and the first hundred', () => {
  const { maps } = render('<report><text>a \u{1F600}</text></report>')
  assert.match(maps.join('\n'), /<[0-9A-F]{4}> <D83DDE00>/)

  const letters = Array.from({ length: 90 }, (_, i) => String.fromCodePoint(0x1ea0 + i)).join('')
  const many = render(
    `<report><text>${letters}ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz</text></report>`,
  )
  assert.equal(many.pages[0]?.join(''), `${letters}ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz`)
  for (const map of many.maps) assert.ok(map.split('\n').length <= 100, 'a block holds at most 100 entries')
  for (const [, size, map] of many.source.matchAll(/(\d+) beginbfchar\n([\s\S]*?)\nendbfchar/g))
    assert.equal(Number(size), (map as string).split('\n').length)
})

test('pdf images: a JPEG is declared with the colours it holds', () => {
  const jpeg = (components: number, adobe = false) =>
    // biome-ignore format: one JPEG segment per line
    new Uint8Array([
      0xff, 0xd8,
      ...(adobe ? [0xff, 0xee, 0, 14, 0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 0] : []),
      0xff, 0xc0, 0, 8 + components * 3, 8, 0, 10, 0, 20, components,
      ...Array.from({ length: components }, (_, i) => [i + 1, 0x11, 0]).flat(),
      0xff, 0xd9,
    ])
  const declared = (bytes: Uint8Array) =>
    /\/Subtype \/Image.*? >>/.exec(render('<report><image src="k"/></report>', { k: bytes }).source)?.[0] ??
    ''
  assert.match(declared(jpeg(1)), /\/Width 20 \/Height 10 \/ColorSpace \/DeviceGray /)
  assert.match(declared(jpeg(3)), /\/ColorSpace \/DeviceRGB /)
  assert.match(declared(jpeg(4)), /\/ColorSpace \/DeviceCMYK /)
  assert.doesNotMatch(declared(jpeg(4)), /\/Decode/)
  assert.match(
    declared(jpeg(4, true)),
    /\/DeviceCMYK .*\/Decode \[1 0 1 0 1 0 1 0\]/,
    'Adobe stores it inverted',
  )
  assert.throws(() => parseImage(jpeg(2)), /JPEG/)
})
