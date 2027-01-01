import { describe, expect, it } from 'vitest'
import { jargonPattern } from './publicJargon'
import { visibleNavigationSections } from './shellNavigation'
import {
  navigation,
  workspaceFeatureEntries,
  workspaceFeaturePath,
  workspaceFeatures,
  workspaceNavigation,
  type WorkspaceFeature
} from './navigation'

describe('standalone workspace navigation', () => {
  it('shows optional shell links only for advertised operations', () => {
    const paths = (operations: readonly string[]) => visibleNavigationSections(operation => operations.includes(operation))
      .flatMap(section => section.links.flatMap(link => [link.to, ...link.children?.map(child => child.to) ?? []]))
    expect(paths([])).toContain('/models')
    for (const absent of ['/tokens', '/observe', '/projects']) expect(paths([])).not.toContain(absent)
    expect(paths(['tokens.summary'])).toContain('/tokens')
    expect(paths(['observe.read'])).toContain('/observe')
    expect(paths(['projects.read'])).toContain('/projects')
    expect(paths(['observe.host', 'tokens.read', 'projects.change'])).toEqual(paths([]))
  })

  it('keeps phase and contract codes out of both languages without matching ordinary words', () => {
    const internal = new RegExp(jargonPattern, 'iu')
    for (const value of ['P3.5-7', 'P3.5-E14', '设计 D4', 'E501', 'L2_CONFIRM_REQUIRED', 'foo_E9']) {
      expect(internal.test(value)).toBe(true)
    }
    for (const value of ['E2E', 'EXAMPLE501', '工作流编排', 'Project workspaces']) {
      expect(internal.test(value)).toBe(false)
    }
  })

  it('orders the direct workspace pages', () => {
    expect(workspaceNavigation.map((item) => item.path)).toEqual([
      '/', '/workspace/chat', '/personas', '/devices', '/tasks', '/memory',
      '/channels', '/models', '/plugins', '/runtime', '/system'
    ])
    expect(workspaceNavigation.map((item) => item.label)).toEqual([
      '总览',
      '对话工作台',
      '人设与绑定',
      '设备管理',
      '任务与会话',
      '长期记忆',
      '渠道与群聊',
      '模型与号池',
      '插件与 Pack',
      '运行观测',
      '系统设置'
    ])
  })

  it('assigns active features to their domains', () => {
    const groups = Object.fromEntries(
      ['/channels', '/personas', '/models', '/runtime', '/system'].map((group) => [
        group,
        workspaceFeatureEntries(group)
          .map(([key]) => key)
          .sort()
      ])
    )
    expect(groups).toEqual({
      '/channels': ['commands', 'conversation', 'games', 'group-admin', 'groups', 'pipeline'],
      '/personas': ['persona'],
      '/models': ['ai', 'draw'],
      '/runtime': ['invocations', 'observe', 'tokens'],
      '/system': ['feature-switches', 'risk']
    })
  })

  it('preserves the URL of every feature', () => {
    for (const feature of Object.keys(workspaceFeatures) as WorkspaceFeature[]) {
      expect(workspaceFeaturePath(feature)).toBe(
        feature === 'groups' ? '/connections' : '/' + feature
      )
    }
  })

  it('retains the plugin-mode sections and links', () => {
    expect(navigation.map((section) => section.label)).toEqual([
      '日常运营',
      '机器人能力',
      '消息与运行',
      '创作工具'
    ])
    expect(navigation.flatMap((section) => section.items.map((item) => item.path))).toEqual([
      '/',
      '/groups',
      '/group-admin',
      '/conversation',
      '/persona',
      '/ai',
      '/commands',
      '/games',
      '/pipeline',
      '/risk',
      '/observe',
      '/tokens',
      '/draw'
    ])
  })
})
