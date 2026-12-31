// Shared by the static checker, browser scans and untrusted plugin metadata.
// Underscores, punctuation and Chinese text delimit codes. ASCII words and longer numbers do not.
export const jargonPattern = String.raw`(?:L0_READ|L1_SAFE_WRITE|L2_CONFIRM_REQUIRED|(?<![a-zA-Z0-9])(?:L[0-2]|D(?:[1-9]|1\d|2[0-2])|E[1-9]\d*|P3\.5(?:[-_][A-Za-z]?\d+)?|R[0-9]|Phase[\s_-]*\d+[a-z]?|Verify[- _]Repair|ReviewAnchor|WorkDispatcher))(?![a-zA-Z0-9])|自愈|短板桶`

const jargonCheckRegex = new RegExp(jargonPattern, 'iu')

/**
 * Plain-language display replacements for known internal codes and jargon.
 * Display-only: never use humanized labels as IDs or request payloads.
 */
export const publicTermReplacements: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bL0_READ\b/gi, '仅读取'],
  [/\bL1_SAFE_WRITE\b/gi, '受限修改'],
  [/\bL2_CONFIRM_REQUIRED\b/gi, '需要确认'],
  [/\bVerify[- _]Repair\b/gi, '校验与修正'],
  [/\bReviewAnchor\b/gi, '审阅锚点'],
  [/\bWorkDispatcher\b/gi, '任务调度器'],
  [/自动自愈/g, '自动修复'],
  [/自愈/g, '自动修复'],
  [/短板桶/g, '待改进项']
]

export function hasInternalJargon(text: string): boolean {
  return jargonCheckRegex.test(text)
}

export function humanizePublicText(text: string): string {
  let result = text
  for (const [pattern, replacement] of publicTermReplacements) {
    result = result.replace(pattern, replacement)
  }
  return result
}
