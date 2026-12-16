// Character references in static template text. Only an HTML parser decodes them, and the
// client renderer creates text nodes without one, so the template parser does it here: the
// tree holds characters, and the server escapes them again when it writes markup.
//
// The names are HTML 4's, the set JSX knows too, plus the punctuation and symbols of HTML 5
// that pages write by name. The whole HTML 5 list is larger than the renderer itself, and a
// name outside this table is refused rather than shown differently by the two renderers.

/** Latin-1, in code point order from U+00A0. These and BASIC are also references without `;`. */
const LATIN1 =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute ' +
  'micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring ' +
  'AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml ' +
  'times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil ' +
  'egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ' +
  'ugrave uacute ucirc uuml yacute thorn yuml'
const BASIC = 'amp & lt < gt > quot " AMP & LT < GT > QUOT " COPY \xa9 REG \xae'
const NAMED =
  "apos ' excl ! num # dollar $ percnt % lpar ( rpar ) ast * plus + comma , period . sol / colon : semi ; " +
  'equals = quest ? commat @ lsqb [ lbrack [ bsol \\ rsqb ] rbrack ] Hat ^ lowbar _ grave ` lcub { lbrace { ' +
  'verbar | vert | rcub } rbrace } Tab \t NewLine \n ' +
  'OElig Œ oelig œ Scaron Š scaron š Yuml Ÿ fnof ƒ circ ˆ tilde ˜ ' +
  'Alpha Α Beta Β Gamma Γ Delta Δ Epsilon Ε Zeta Ζ Eta Η Theta Θ Iota Ι Kappa Κ Lambda Λ Mu Μ Nu Ν Xi Ξ ' +
  'Omicron Ο Pi Π Rho Ρ Sigma Σ Tau Τ Upsilon Υ Phi Φ Chi Χ Psi Ψ Omega Ω alpha α beta β gamma γ delta δ ' +
  'epsilon ε zeta ζ eta η theta θ iota ι kappa κ lambda λ mu μ nu ν xi ξ omicron ο pi π rho ρ sigmaf ς ' +
  'sigma σ tau τ upsilon υ phi φ chi χ psi ψ omega ω thetasym ϑ upsih ϒ piv ϖ ' +
  'ensp   emsp   numsp   puncsp   thinsp   hairsp   zwnj ‌ zwj ‍ lrm ‎ ' +
  'rlm ‏ NoBreak ⁠ hyphen ‐ ndash – mdash — horbar ― lsquo ‘ rsquo ’ sbquo ‚ ldquo “ rdquo ” bdquo „ ' +
  'dagger † Dagger ‡ bull • hellip … permil ‰ prime ′ Prime ″ lsaquo ‹ rsaquo › oline ‾ frasl ⁄ euro € ' +
  'image ℑ numero № weierp ℘ real ℜ trade ™ alefsym ℵ frac13 ⅓ frac23 ⅔ frac18 ⅛ frac38 ⅜ frac58 ⅝ frac78 ⅞ ' +
  'larr ← uarr ↑ rarr → darr ↓ harr ↔ varr ↕ crarr ↵ lArr ⇐ uArr ⇑ rArr ⇒ dArr ⇓ hArr ⇔ ' +
  'forall ∀ part ∂ exist ∃ empty ∅ nabla ∇ isin ∈ notin ∉ ni ∋ prod ∏ sum ∑ minus − lowast ∗ radic √ prop ∝ ' +
  'infin ∞ ang ∠ and ∧ or ∨ cap ∩ cup ∪ int ∫ there4 ∴ sim ∼ cong ≅ asymp ≈ ne ≠ equiv ≡ le ≤ ge ≥ sub ⊂ ' +
  'sup ⊃ nsub ⊄ sube ⊆ supe ⊇ oplus ⊕ otimes ⊗ perp ⊥ sdot ⋅ lceil ⌈ rceil ⌉ lfloor ⌊ rfloor ⌋ lang ⟨ rang ⟩ ' +
  'loz ◊ spades ♠ clubs ♣ hearts ♥ diams ♦ starf ★ star ☆ phone ☎ female ♀ male ♂ check ✓ cross ✗ ' +
  'squ □ squf ▪ utri ▵ rtri ▹ dtri ▿ ltri ◃ utrif ▴ rtrif ▸ dtrif ▾ ltrif ◂ cir ○'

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

/**
 * The characters `source` stands for. A bare `&`, as in `R&D` or `?a=1&b=2`, is itself.
 * `unknown` reports a well-formed name that is not in the table.
 */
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
