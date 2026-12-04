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
      ['核心中枢', ['/', '/shiloh', '/personas', '/devices', '/memory']],
      ['渠道与运维', ['/channels', '/models', '/runtime', '/system']]
    ])
    expect(workspaceNavigation.map((item) => item.label)).toEqual([
      '总览',
      '对话工作台',
      '人设与绑定',
      '设备与任务',
      '记忆与知识',
      '渠道与群聊',
      '模型与工具',
      '运行观测',
      '系统设置'
    ])
  })

  it('assigns all features to their domain and keeps retired features under system', () => {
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
      '/system': [
        'feature-switches',
        'life',
        'person-profiles',
        'risk',
        'semantic',
        'simulation',
        'style',
        'trusteeship'
      ]
    })
    expect(
      Object.entries(workspaceFeatures)
        .filter(([, item]) => 'legacy' in item && item.legacy)
        .map(([key, item]) => [key, item.group])
    ).toEqual([
      ['simulation', '/system'],
      ['person-profiles', '/system'],
      ['trusteeship', '/system'],
      ['life', '/system'],
      ['style', '/system'],
      ['semantic', '/system']
    ])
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
      '/semantic',
      '/simulation',
      '/person-profiles',
      '/trusteeship',
      '/life',
      '/games',
      '/pipeline',
      '/risk',
      '/observe',
      '/tokens',
      '/style',
      '/draw'
    ])
  })
})
