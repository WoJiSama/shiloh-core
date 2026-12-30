/** The restricted grammar permits a flat sequence and at most one bounded repetition. */
export function compileGovernanceAdRegex(pattern: string): RegExp | undefined {
  if (!pattern || pattern.length > 96) return undefined
  const token = /(?:\\[dDsSwW.^$*+?()[\]{}|\\-]|\[(?:\\[dDsSwW\]\\-]|[^\]\\\r\n])+\]|[^\\()[\]{}*+?|\r\n])(?:\{(\d{1,2})(?:,(\d{1,2}))?\})?/uy
  let repetitions = 0
  while (token.lastIndex < pattern.length) {
    const match = token.exec(pattern)
    if (!match) return undefined
    const [, low, high] = match
    if (low !== undefined && (++repetitions > 1 || Number(high ?? low) > 32 || Number(low) > Number(high ?? low))) return undefined
  }
  try {
    return new RegExp(pattern, 'iu')
  } catch {
    return undefined
  }
}

export function isValidGovernanceAdKeyword(keyword: string): boolean {
  if (keyword.startsWith('regex:')) return Boolean(compileGovernanceAdRegex(keyword.slice(6).trim()))
  return Boolean((keyword.startsWith('exact:') ? keyword.slice(6) : keyword).trim())
}
