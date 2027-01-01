import * as deviceHost from './messages/deviceHost'
import * as members from './messages/members'
import * as privateModels from './messages/privateModels'
import * as common from './messages/common'
import * as domains from './messages/domains'
import * as models from './messages/models'
import * as businessTasks from './messages/businessTasks'
import * as tasks from './messages/tasks'
import * as devices from './messages/devices'
import * as settings from './messages/settings'
import * as plugins from './messages/plugins'
import * as packs from './messages/packs'
import * as workspace from './messages/workspace'
import * as desktop from './messages/desktop'
import * as workbench from './messages/workbench'
import * as publicMessages from './messages/public'

const zhCN = { ...deviceHost.zhCN, ...members.zhCN, ...privateModels.zhCN, ...common.zhCN, ...domains.zhCN, ...models.zhCN, ...tasks.zhCN, ...businessTasks.zhCN, ...devices.zhCN, ...settings.zhCN, ...plugins.zhCN, ...packs.zhCN, ...workspace.zhCN, ...desktop.zhCN, ...workbench.zhCN, ...publicMessages.zhCN }
const enUS = { ...deviceHost.enUS, ...members.enUS, ...privateModels.enUS, ...common.enUS, ...domains.enUS, ...models.enUS, ...tasks.enUS, ...businessTasks.enUS, ...devices.enUS, ...settings.enUS, ...plugins.enUS, ...packs.enUS, ...workspace.enUS, ...desktop.enUS, ...workbench.enUS, ...publicMessages.enUS }

export const locales = ['zh-CN', 'en-US'] as const
export type Locale = (typeof locales)[number]
export type MessageKey = keyof typeof zhCN
export type MessageParam = string | number
type Placeholders<Text extends string> =
  Text extends `${string}{${infer Key}}${infer Rest}` ? Key | Placeholders<Rest> : never
type Params<Key extends MessageKey> = Record<Placeholders<(typeof zhCN)[Key]>, MessageParam>
export type MessageArguments<Key extends MessageKey> =
  [Placeholders<(typeof zhCN)[Key]>] extends [never] ? [] : [params: Params<Key>]

export function translate<Key extends MessageKey>(locale: Locale, key: Key, ...args: MessageArguments<Key>): string {
  return interpolate(locale, key, args[0])
}

function interpolate(locale: Locale, key: MessageKey, params?: Readonly<Record<string, MessageParam>>): string {
  const messages = locale === 'zh-CN' ? zhCN : enUS
  return messages[key].replace(/\{(\w+)\}/g, (_, name: string) =>
    Object.hasOwn(params ?? {}, name) ? String(params?.[name]) : '—',
  )
}

export interface PublicMessage {
  code: string
  params?: Readonly<Record<string, MessageParam>>
  retryable?: boolean
}

export function translatePublicMessage(locale: Locale, message: PublicMessage): string {
  const key = `public.${message.code}`
  return interpolate(locale, Object.hasOwn(publicMessages.zhCN, key) ? key as MessageKey : 'public.unknown', message.params)
}
