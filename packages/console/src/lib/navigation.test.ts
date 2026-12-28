import { describe, expect, it } from 'vitest'
import {
  navigation,
  workspaceFeatureEntries,
  workspaceFeaturePath,
  workspaceFeatures,
  workspaceNavigation,
  workspaceNavigationGroups,
  workspaceSecondaryNavigation,
  type WorkspaceFeature
} from './navigation'

describe('standalone workspace navigation', () => {
  it('orders the direct pages under the two workspace groups', () => {
    expect(
      workspaceNavigationGroups.map(({ label, items }) => [label, items.map((item) => item.path)])
    ).toEqual([
      ['核心中枢', ['/', '/shiloh', '/personas', '/devices', '/tasks', '/memory']],
      ['渠道与运维', ['/channels', '/models', '/plugins', '/runtime', '/system']]
    ])
    expect(workspaceNavigation.map((item) => item.label)).toEqual([
      '总览',
      '对话工作台',
      '人设与绑定',
      '设备与任务',
      '任务与会话',
      '记忆与知识',
      '渠道与群聊',
      '模型与工具',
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

  it('preserves the URL of every feature and keeps compatibility pages discoverable', () => {
    for (const feature of Object.keys(workspaceFeatures) as WorkspaceFeature[]) {
      expect(workspaceFeaturePath(feature)).toBe(
        feature === 'groups' ? '/connections' : '/' + feature
      )
    }
    expect(workspaceSecondaryNavigation.map((item) => item.path)).toEqual([
      '/robots',
      '/connections',
      '/features',
      '/resources',
      '/project-knowledge'
    ])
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
