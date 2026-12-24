import assert from 'node:assert/strict'
import test from 'node:test'
import { readPersonalFollowFeed } from '../dist/backend/modules/simulation/infrastructure/agentPersonalFollow.js'

const repo = 'https://github.com/example/game'
const steam = 'https://store.steampowered.com/app/1086940/'
const steamNews = 'https://store.steampowered.com/news/app/1086940/view/'

test('official Steam and GitHub feeds use only the locked project endpoint and same-project source links', async () => {
  const lookedUp = [], requests = []
  const lookup = async hostname => { lookedUp.push(hostname); return [{ address: '8.8.8.8', family: 4 }] }
  const dependencies = { lookup, async request(url) {
    requests.push(url.href)
    if (url.hostname === 'api.github.com') return { status: 200, body: JSON.stringify([
      { id: 1, name: '当前发布', html_url: `${repo}/releases/tag/v1` },
      { id: 2, name: '另一个仓库', html_url: 'https://github.com/example/other/releases/tag/v1' },
    ]) }
    return { status: 200, body: `<rss version="2.0"><channel><item><guid>1</guid><title>更新公告</title><link>${steamNews}192</link></item>` +
      `<item><guid>2</guid><title>另一个游戏</title><link>https://store.steampowered.com/news/app/999/view/193</link></item></channel></rss>` }
  } }
  assert.deepEqual((await readPersonalFollowFeed('https://github.com/Example/Game/releases', () => true, dependencies))
    .map(item => item.url), [`${repo}/releases/tag/v1`])
  assert.deepEqual((await readPersonalFollowFeed(steam + 'Baldurs_Gate_3/', () => true, dependencies))
    .map(item => item.url), [`${steamNews}192`])
  assert.deepEqual(requests, ['https://api.github.com/repos/example/game/releases?per_page=16',
    'https://store.steampowered.com/feeds/news/app/1086940/'])
  assert.deepEqual(lookedUp, ['api.github.com', 'store.steampowered.com'])
  for (const url of [repo + '?x=private', repo + '/issues', 'https://user@github.com/example/game',
    steam + '?source=chat', 'https://store.steampowered.com.evil.example/app/1086940/', 'https://example.org/feed.xml']) {
    await assert.rejects(readPersonalFollowFeed(url, () => true, dependencies), /仅支持/)
  }
  lookedUp.length = 0
  await assert.rejects(readPersonalFollowFeed(steam, () => true, { lookup, async request() {
    return { status: 302, body: '', location: 'https://example.org/feed.xml' }
  } }), /地址与公开来源不符/)
  assert.deepEqual(lookedUp, ['store.steampowered.com'])
  await assert.rejects(readPersonalFollowFeed(repo, () => false, dependencies), /已停止/)
  assert.deepEqual(lookedUp, ['store.steampowered.com'])
})
