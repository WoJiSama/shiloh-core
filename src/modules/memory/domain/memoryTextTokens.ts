export function tokenizeForBM25(text = "") {
  const normalized = String(text || "").toLowerCase()
  const tokens = []
  const cjkRuns = normalized.match(/[\u4e00-\u9fa5]+/g) || []
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2))
    if (run.length === 1) tokens.push(run)
  }
  const words = normalized.match(/[a-z0-9]{2,}/g) || []
  tokens.push(...words)
  return tokens
}
