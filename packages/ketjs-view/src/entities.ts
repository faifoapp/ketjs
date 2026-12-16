// Character references in static template text. The client creates text nodes without an HTML
// parser, so the template parser decodes them: the tree holds characters, and SSR escapes them.
//
// The names are HTML 4's, as in JSX, plus common ones of HTML 5, whose whole list is larger than
// the renderer. A name outside this table is refused, never shown differently by the two renderers.

// Latin-1, in code point order from U+00A0. These and BASIC are also references without `;`.
const LATIN1 =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute ' +
  'micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring ' +
  'AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml ' +
  'times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil ' +
  'egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ' +
  'ugrave uacute ucirc uuml yacute thorn yuml'
const BASIC = 'amp & lt < gt > quot " AMP & LT < GT > QUOT " COPY \xa9 REG \xae'
// In code point order from U+0391, and in small letters from U+03B1. The gap is the final sigma's.
const GREEK =
  'Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho  Sigma Tau Upsilon ' +
  'Phi Chi Psi Omega'
const NAMED =
  "apos ' excl ! num # dollar $ percnt % lpar ( rpar ) ast * plus + comma , period . sol / colon : semi ; " +
  'equals = quest ? commat @ lsqb [ lbrack [ bsol \\ rsqb ] rbrack ] Hat ^ lowbar _ grave ` lcub { lbrace { ' +
  'verbar | vert | rcub } rbrace } Tab \t NewLine \n ' +
  'OElig Œ oelig œ Scaron Š scaron š Yuml Ÿ fnof ƒ circ ˆ tilde ˜ ' +
  'sigmaf ς thetasym ϑ upsih ϒ piv ϖ ' +
  'ensp   emsp   numsp   puncsp   thinsp   hairsp   zwnj ‌ zwj ‍ lrm ‎ ' +
  'rlm ‏ NoBreak ⁠ hyphen ‐ ndash – mdash — horbar ― lsquo ‘ rsquo ’ sbquo ‚ ldquo “ rdquo ” bdquo „ ' +
  'dagger † Dagger ‡ bull • hellip … permil ‰ prime ′ Prime ″ lsaquo ‹ rsaquo › oline ‾ frasl ⁄ euro € ' +
  'image ℑ numero № weierp ℘ real ℜ trade ™ alefsym ℵ frac13 ⅓ frac23 ⅔ frac18 ⅛ frac38 ⅜ frac58 ⅝ frac78 ⅞ ' +
  'larr ← uarr ↑ rarr → darr ↓ harr ↔ varr ↕ crarr ↵ lArr ⇐ uArr ⇑ rArr ⇒ dArr ⇓ hArr ⇔ ' +
  'forall ∀ part ∂ exist ∃ empty ∅ nabla ∇ isin ∈ notin ∉ ni ∋ prod ∏ sum ∑ minus − lowast ∗ radic √ prop ∝ ' +
  'infin ∞ ang ∠ and ∧ or ∨ cap ∩ cup ∪ int ∫ there4 ∴ sim ∼ cong ≅ asymp ≈ ne ≠ equiv ≡ le ≤ ge ≥ sub ⊂ ' +
  'sup ⊃ nsub ⊄ sube ⊆ supe ⊇ oplus ⊕ otimes ⊗ perp ⊥ sdot ⋅ lceil ⌈ rceil ⌉ lfloor ⌊ rfloor ⌋ lang ⟨ rang ⟩ ' +
  'loz ◊ spades ♠ clubs ♣ hearts ♥ diams ♦ starf ★ star ☆ phone ☎ check ✓ cross ✗'

// Numbers 128 to 159 name the Windows-1252 character, as every browser reads them.
const WINDOWS = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ'

let named: Map<string, string> | null = null
let legacy: Set<string> | null = null

const load = (): Map<string, string> => {
  const table = new Map<string, string>()
  for (const [i, name] of LATIN1.split(' ').entries()) table.set(name, String.fromCharCode(0xa0 + i))
  const pairs = (list: string) => {
    const parts = list.split(' ')
    for (let i = 0; i < parts.length; i += 2) table.set(parts[i] as string, parts[i + 1] as string)
  }
  pairs(BASIC)
  legacy = new Set(table.keys())
  for (const [i, name] of GREEK.split(' ').entries())
    if (name)
      table.set(name, String.fromCharCode(0x391 + i)).set(name.toLowerCase(), String.fromCharCode(0x3b1 + i))
  pairs(NAMED)
  return (named = table)
}

const numbered = (code: number): string => {
  if (code >= 0x80 && code <= 0x9f) return WINDOWS[code - 0x80] as string
  return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
    ? '�'
    : String.fromCodePoint(code)
}

const REFERENCE = /&(?:#(\d+)|#[xX]([\da-fA-F]+)|([A-Za-z][A-Za-z\d]*))(;?)/g

// The characters `source` stands for. A bare `&`, as in `R&D` or `?a=1&b=2`, is itself.
// `unknown` reports a well-formed name that is not in the table.
export function decodeEntities(source: string, unknown: (reference: string) => Error): string {
  if (!source.includes('&')) return source
  const table = named ?? load()
  return source.replace(REFERENCE, (whole, decimal, hex, name, semicolon, at: number) => {
    if (decimal) return numbered(Number(decimal))
    if (hex) return numbered(Number.parseInt(hex, 16))
    if (semicolon) {
      const held = table.get(name)
      if (held === undefined) throw unknown(whole)
      return held
    }
    // `&copy 2026` is a reference; `?a=1&copy=2` is a query string.
    return legacy?.has(name) && source[at + whole.length] !== '=' ? (table.get(name) as string) : whole
  })
}
