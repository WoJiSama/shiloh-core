import { describe, expect, it, vi } from 'vitest'
import { createConsoleBindings } from './consoleBindings'

const binding = (accountId = '123456', revision = 'one', agentId = 'alice') => ({
  source: 'configured',
  id: 'binding',
  revision,
  agentId,
  personaId: 'default',
  connectionId: `qq-${accountId}`,
  target: {
    account: { platform: 'qq', namespace: 'global', id: accountId },
    kind: 'group',
    id: '999999'
  }
})
const entry = (accountId = '123456', revision = 'one', agentId = 'alice') => {
  const selected = binding(accountId, revision, agentId)
  return {
    scopeKey: JSON.stringify([agentId, 'qq', 'global', accountId, 'group', '999999']),
    bindingToken: `token-${accountId}-${revision}-${agentId}`,
    binding: selected
  }
}
const adminPath = (scope: string) => `/api/groups/${encodeURIComponent(scope)}/admin`
const write = (fields: Record<string, unknown> = {}) => ({
  method: 'PUT',
  body: JSON.stringify(fields)
})
const parsed = (request: { options: RequestInit }) => JSON.parse(String(request.options.body))

describe('complete group administration selectors', () => {
  it('uses only an exact complete scope and keeps equal platform group IDs distinct', async () => {
    const accounts = [entry(), entry('222222'), entry('123456', 'one', 'bob')]
    const client = createConsoleBindings(async () => ({ bindings: accounts }))
    await expect(client.prepare(adminPath('999999'), write())).rejects.toMatchObject({
      status: 409
    })
    for (const item of accounts) {
      const selected = await client.prepare(
        adminPath(item.scopeKey),
        write({ baseRevision: 'draft-1' })
      )
      expect(parsed(selected)).toEqual({
        baseRevision: 'draft-1',
        scopeKey: item.scopeKey,
        bindingToken: item.bindingToken
      })
    }
  })

  it('adds selectors to query reads and leaves unrelated requests alone', async () => {
    const item = entry()
    const client = createConsoleBindings(async () => ({ bindings: [item] }))
    const read = await client.prepare(adminPath(item.scopeKey))
    const query = new URL(read.path, 'http://localhost').searchParams
    expect(query.get('scopeKey')).toBe(item.scopeKey)
    expect(query.get('bindingToken')).toBe(item.bindingToken)

    const path = '/api/jarvis/memories/consolidate'
    const options = { method: 'POST' }
    expect(await client.prepare(path, options)).toEqual({ path, options })
  })

  it('preserves displayed tokens and rejects conflicting, duplicate or invalid selectors', async () => {
    const item = entry('123456', 'new')
    const client = createConsoleBindings(async () => ({ bindings: [item] }))
    const path = adminPath(item.scopeKey)
    const selected = await client.prepare(path + '?bindingToken=old-displayed-token', write())
    expect(selected.path).toBe(path)
    expect(parsed(selected).bindingToken).toBe('old-displayed-token')
    for (const [route, options] of [
      [path + '?bindingToken=old-displayed-token', write({ bindingToken: 'new-token' })],
      [path + '?scopeKey=a&scopeKey=b', {}],
      [path, write({ bindingToken: null })],
      [path, { method: 'PUT', body: '[]' }]
    ] as const)
      await expect(client.prepare(route, options)).rejects.toMatchObject({ status: 409 })
  })

  it('pins displayed details across list refreshes until a successful detail reread', async () => {
    let item = entry()
    const client = createConsoleBindings(async () => ({ bindings: [item] }))
    const path = adminPath(item.scopeKey)
    const oldRead = await client.prepare(path)
    client.observe(oldRead.path, oldRead.options, { groups: [] })
    const old = item.bindingToken
    item = entry('123456', 'new')
    await client.prepare('/api/groups')
    client.observe('/api/groups', {}, { groups: [item] })
    expect(parsed(await client.prepare(path, write())).bindingToken).toBe(old)
    const newRead = await client.prepare(path)
    client.observe(newRead.path, newRead.options, { groups: [] })
    expect(parsed(await client.prepare(path, write())).bindingToken).toBe(item.bindingToken)
  })

  it('captures the displayed version before background reads can change list pins', async () => {
    let item = entry()
    let block = false
    let resolve!: (payload: unknown) => void
    const client = createConsoleBindings(() =>
      block
        ? new Promise((done) => {
            resolve = done
          })
        : Promise.resolve({ bindings: [item] })
    )
    await client.prepare('/api/groups')
    client.observe('/api/groups', {}, { groups: [item] })
    const old = item.bindingToken
    block = true
    const pending = client.prepare(adminPath(item.scopeKey), write())
    item = entry('123456', 'new')
    client.observe('/api/groups', {}, { groups: [item] })
    resolve({ bindings: [item] })
    expect(parsed(await pending).bindingToken).toBe(old)
  })

  it('falls back only on an initial directory 404', async () => {
    const load = vi.fn(async () => {
      throw { status: 404 }
    })
    const legacy = createConsoleBindings(load)
    const path = adminPath('999999')
    const options = write()
    expect(await legacy.prepare(path, options)).toEqual({ path, options })
    await legacy.prepare(path, options)
    expect(load).toHaveBeenCalledOnce()

    const item = entry()
    const dynamic = vi
      .fn()
      .mockResolvedValueOnce({ bindings: [item] })
      .mockRejectedValueOnce({ status: 404 })
    const standalone = createConsoleBindings(dynamic)
    await standalone.prepare('/api/groups')
    await expect(standalone.prepare(adminPath(item.scopeKey), options)).rejects.toMatchObject({
      status: 404
    })
  })

  it('does not fallback on authorization, service, network or malformed directory failures', async () => {
    for (const error of [{ status: 401 }, { status: 503 }, new Error('offline')]) {
      const client = createConsoleBindings(async () => {
        throw error
      })
      await expect(client.prepare(adminPath('999999'), write())).rejects.toBe(error)
    }
    for (const payload of [
      {},
      { bindings: [entry(), entry()] },
      { bindings: [{ ...entry(), scopeKey: '999999' }] },
      { bindings: [{ ...entry(), binding: { ...binding(), revision: undefined } }] }
    ]) {
      const client = createConsoleBindings(async () => payload)
      await expect(client.prepare(adminPath('999999'), write())).rejects.toMatchObject({
        status: 503
      })
    }
  })

  it('rejects a removed scope without selecting a replacement account or agent', async () => {
    const old = entry()
    let items = [old]
    const client = createConsoleBindings(async () => ({ bindings: items }))
    await client.prepare('/api/groups')
    items = [entry('222222'), entry('123456', 'new', 'bob')]
    await expect(client.prepare(adminPath(old.scopeKey), write())).rejects.toMatchObject({
      status: 409
    })
  })
})
