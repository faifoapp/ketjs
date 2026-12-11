type PayloadToken = { text: string; kind: 'key' | 'string' | 'number' | 'literal' | null }

/** Tokenize without rewriting the document, including while an edit is incomplete. */
export const jsonTokens = (value: string): PayloadToken[] => {
  // A very large body is still fully readable and editable without thousands of highlight nodes.
  if (value.length > 64_000) return [{ text: value, kind: null }]
  const tokens: PayloadToken[] = []
  const pattern = /"(?:[^"\\]|\\[\s\S])*(?:"|$)|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\b(?:true|false|null)\b/g
  const colon = /\s*:/y
  let cursor = 0
  for (const match of value.matchAll(pattern)) {
    const [text] = match
    if (match.index > cursor) tokens.push({ text: value.slice(cursor, match.index), kind: null })
    cursor = match.index + text.length
    colon.lastIndex = cursor
    const kind = text.startsWith('"')
      ? colon.test(value)
        ? 'key'
        : 'string'
      : /^[-\d]/.test(text)
        ? 'number'
        : 'literal'
    tokens.push({ text, kind })
  }
  if (cursor < value.length) tokens.push({ text: value.slice(cursor), kind: null })
  return tokens
}
