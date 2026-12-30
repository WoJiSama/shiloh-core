import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeRepositoryCatalog } from '../dist/backend/modules/knowledge/infrastructure/repositoryCatalog.js'

const target = (platform, id) => ({ account: { platform, namespace: platform === 'qq' ? 'global' : 'ding-example', id: platform + '-bot' }, kind: 'group', id })
const qq = target('qq', 'web-group')
const ding = target('dingtalk', 'work-group')
const partial = target('qq', 'front-only')

const catalog = () => decodeRepositoryCatalog({
  repositories: [
    { id: 'backend', remote: 'git@codeup.aliyun.com:company/dept/backend.git', branch: 'master', paths: ['src'] },
    { id: 'frontend', remote: 'https://codeup.aliyun.com/company/dept/frontend.git', branch: 'master', paths: ['src'] },
  ],
  projects: [{ id: 'demo', name: '示例项目', repositories: ['backend', 'frontend'] }],
  grants: [qq, ding, partial].map(target => ({ target, projectId: 'demo', repositories: target === partial ? ['frontend'] : ['backend', 'frontend'] })),
})

test('repository catalog requires an authorized path and canonicalizes the Codeup repository identity', () => {
  const current = catalog()
  assert.throws(() => decodeRepositoryCatalog({ ...current, repositories: [...current.repositories, {
    id: 'duplicate', remote: 'https://codeup.aliyun.com/company/dept/backend.git', branch: 'master', paths: ['src'],
  }] }), /重复/)
  assert.throws(() => decodeRepositoryCatalog({ ...current, repositories: [{ ...current.repositories[0], paths: ['../private'] }] }), /路径/)
  assert.throws(() => decodeRepositoryCatalog({ ...current, repositories: [{ ...current.repositories[0], remote: 'https://example.com/company/dept/backend.git' }] }), /云效/)
})
