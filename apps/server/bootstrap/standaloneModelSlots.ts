import { maxModelProviders, maxModelWeight } from './standaloneModelPool.js'

export const webSearchModes = ['auto', 'on', 'off'] as const
type WebSearchMode = typeof webSearchModes[number]
type SlotSetting =
  | { key: 'webSearch'; path: string[]; initial: WebSearchMode; options: typeof webSearchModes }
  | { key: 'enabled'; path: string[]; initial: boolean }

type SlotOptions = {
  fallbackConfigKey?: 'model'
  showEmpty?: boolean
  removable?: boolean
  strictFields?: boolean
  setting?: SlotSetting
  endpoint?: { suffix: string; maxLength: number }
  disabledBy?: 'semanticMemory.embedding'
  note?: string
}
const pool = (title: string, options?: SlotOptions) => ({ title, protocol: 'openai' as const, kind: 'pool' as const, ...options })
const semantic = (title: string, protocol: 'embedding' | 'rerank', suffix: string, options: SlotOptions) =>
  ({ title, protocol, kind: 'semantic' as const, showEmpty: true, endpoint: { suffix, maxLength: 2048 }, ...options })
const compatibilityNote = '此配置用于兼容流程。v2 的记忆整理和滚动摘要由主对话模型一起生成。'

export const modelSlots = {
  model: pool('主对话', { showEmpty: true }),
  developmentModel: pool('开发', { fallbackConfigKey: 'model', strictFields: true }),
  'tools.search': { title: '联网搜索', protocol: 'openai', kind: 'search', showEmpty: true, removable: true,
    setting: { key: 'webSearch', path: ['tools', 'search', 'webSearch'], initial: 'auto', options: webSearchModes } },
  'semanticMemory.embedding': semantic('向量检索', 'embedding', '/embeddings', {
    setting: { key: 'enabled', path: ['semanticMemory', 'enabled'], initial: false },
  }),
  'semanticMemory.rerank': semantic('检索重排', 'rerank', '/rerank', { removable: true, disabledBy: 'semanticMemory.embedding' }),
  textTriggerModel: pool('群聊预判', { fallbackConfigKey: 'model', strictFields: true }),
  vision: pool('图片理解', { note: '此配置用于兼容流程的图片描述。v2 对话中的图片直接交给主对话模型。' }),
  personMemoryExtraction: pool('个人记忆提取', { strictFields: true, note: compatibilityNote }),
  midtermSummary: pool('对话摘要', { strictFields: true, note: compatibilityNote }),
  groupMemoryExtraction: pool('群记忆提取', { strictFields: true, note: compatibilityNote }),
} satisfies Record<string, SlotOptions & { title: string; kind: 'pool' | 'semantic' | 'search'; protocol: string }>

export type ConsoleModelSlot = keyof typeof modelSlots
export type PoolSlot = { [K in ConsoleModelSlot]: typeof modelSlots[K]['kind'] extends 'pool' ? K : never }[ConsoleModelSlot]
export type LiveConfigSection = ConsoleModelSlot | 'featureSwitches' | 'groupAdmin' | 'reasoning'
export interface ConsoleModelView {
  readonly baseUrl: string; readonly name: string; readonly apiKeyEnv: string; readonly apiKeyConfigured: boolean
  readonly weight?: number; readonly keyStored?: boolean; readonly alternates?: readonly ConsoleModelView[]
  readonly webSearch?: WebSearchMode
  readonly enabled?: boolean
}
export const consoleModelSlots = Object.keys(modelSlots) as ConsoleModelSlot[]
export const isConsoleModelSlot = (key: string): key is ConsoleModelSlot => Object.hasOwn(modelSlots, key)
export const isPoolSlot = (key: ConsoleModelSlot): key is PoolSlot => modelSlots[key].kind === 'pool'
export function describeModelSlot(slot: ConsoleModelSlot) {
  const { kind, showEmpty, strictFields, setting, ...definition }: typeof modelSlots[ConsoleModelSlot] & SlotOptions = modelSlots[slot]
  return { ...definition, titleKey:slot, showEmpty: !!(showEmpty || definition.fallbackConfigKey), strictFields, setting, path: slot.split('.'),
    maxProviders: kind === 'pool' ? maxModelProviders : 1, maxWeight: maxModelWeight }
}
