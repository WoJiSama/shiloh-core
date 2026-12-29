// Shared by the static checker, browser scans and untrusted plugin metadata.
// Underscores, punctuation and Chinese text delimit codes. ASCII words and longer numbers do not.
export const jargonPattern = String.raw`(?:L0_READ|L1_SAFE_WRITE|L2_CONFIRM_REQUIRED|(?<![a-zA-Z0-9])(?:L[0-2]|D(?:[1-9]|1\d|2[0-2])|E[1-9]\d*|P3\.5(?:[-_][A-Za-z]?\d+)?|R[0-9]|Phase[\s_-]*\d+[a-z]?|Verify[- _]Repair|ReviewAnchor|WorkDispatcher))(?![a-zA-Z0-9])|自愈|短板桶`
