export const accountPoolPath = '/api/platform/accounts'
export const accountPoolTag = 'platform-accounts'

type ChannelBase = { channelId: string; provider: string; priority: number; weight: number; enabled: boolean }
export type AccountChannel = ChannelBase & (
  { track: 'api'; aliases: Record<string, string> } |
  { track: 'cli'; deviceId: string; profileId: string }
)
export type AccountKey = {
  channelId: string
  keyId: string
  state: 'active' | 'cooling' | 'disabled' | 'manual'
  reason: string
  changedMs: number
  cooldownUntil: number
  latencyMs: number
}
export type AccountUsage = { accountId: string; model: string; hourMs: number; usedUnits: number; callCount: number }
export type AccountPoolSnapshot = { channels: AccountChannel[]; keys: AccountKey[]; hourly: AccountUsage[]; endpointRefs?: string[] }
export type NewApiChannel = { channelId: string; provider: string; endpointRef: string; priority: number; weight: number;
  enabled: boolean; aliases: Record<string, string> }

export function aliasText(aliases: Record<string, string>): string {
  return Object.entries(aliases).map(([alias, model]) => alias + ' = ' + model).join('\n')
}
export function readAliases(text: string): Record<string, string> {
  const aliases = new Map<string, string>()
  const valid = (value: string) => !!value && [...value].length <= 128 && !/[\u0000-\u001f\ud800-\udfff]/u.test(value)
  for (const input of text.split('\n')) {
    const line = input.trim()
    if (!line) continue
    const boundary = line.indexOf('=')
    const alias = line.slice(0, boundary).trim()
    const model = line.slice(boundary + 1).trim()
    if (boundary < 1 || !valid(alias) || !valid(model) || aliases.has(alias) || aliases.size >= 128) {
      throw new Error('invalid_alias')
    }
    aliases.set(alias, model)
  }
  return Object.fromEntries(aliases)
}
