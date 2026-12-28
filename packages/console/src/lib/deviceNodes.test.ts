import { webcrypto } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  actOnDeviceNode,
  availableOperations,
  canEraseSsh,
  fetchDeviceNodes,
  verifyPinnedHost,
  type DeviceNode
} from './deviceNodes'

vi.mock('./api', () => ({ api: vi.fn() }))

const node: DeviceNode = {
  deviceId: 'node-1',
  name: 'Test device',
  transport: 'ssh',
  online: true,
  platform: 'linux',
  status: 'online',
  capabilities: [{ id: 'exec', riskTier: 'L2' }]
}
const snapshot = { nodes: [node], sshReady: true, upgradeReady: true }

afterEach(() => vi.unstubAllGlobals())

describe('device node controls', () => {
  it('only offers advertised, ready SSH operations on eligible nodes', () => {
    expect(availableOperations(node, snapshot, 10).map(({ id }) => id)).toEqual(['exec', 'upgrade'])
    expect(
      availableOperations(node, { ...snapshot, upgradeReady: false }, 10).map(({ id }) => id)
    ).toEqual(['exec'])
    expect(availableOperations(node, { ...snapshot, sshReady: false }, 10)).toEqual([])
    expect(availableOperations({ ...node, transport: 'desktop-tauri' }, snapshot, 10)).toEqual([])
  })

  it('waits for pending approvals, upgrades and unknown outcomes', () => {
    const pending = { taskId: 'task-1', approvalId: 'approval-1', operation: 'exec', expiresAt: 20 }
    expect(availableOperations({ ...node, pending }, snapshot, 10)).toEqual([])
    expect(availableOperations({ ...node, pending }, snapshot, 20)).toHaveLength(2)
    expect(availableOperations({ ...node, upgrade: 'pending' }, snapshot, 10)).toEqual([])
    expect(
      availableOperations(
        {
          ...node,
          unknown: { taskId: 'task-1', executionId: 'exec-1', operation: 'exec' }
        },
        snapshot,
        10
      )
    ).toEqual([])
  })

  it('allows both SSH retirement and final handover while protecting active upgrades', () => {
    expect(canEraseSsh({ ...node, upgrade: 'idle' }, 10)).toBe(true)
    expect(canEraseSsh({ ...node, upgrade: 'expired' }, 10)).toBe(true)
    expect(canEraseSsh({ ...node, upgrade: 'pending' }, 10)).toBe(false)
    expect(canEraseSsh({ ...node, upgrade: 'online' }, 10)).toBe(true)
    expect(
      canEraseSsh(
        {
          ...node,
          upgrade: 'online',
          unknown: { taskId: 'task-1', executionId: 'exec-1', operation: 'exec' }
        },
        10
      )
    ).toBe(false)
  })

  it('verifies a pin against the exact Ed25519 public key bytes', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const blob = Buffer.concat([
      Buffer.from('0000000b7373682d6564323535313900000020', 'hex'),
      Buffer.alloc(32, 1)
    ])
    const digest = Buffer.from(await webcrypto.subtle.digest('SHA-256', blob))
      .toString('base64')
      .replace(/=+$/, '')
    const host = {
      host: 'host.test',
      port: 22,
      user: 'owner',
      hostKey: 'ssh-ed25519 ' + blob.toString('base64'),
      fingerprint: 'SHA256:' + digest
    }
    await expect(verifyPinnedHost(host)).resolves.toBe(true)
    await expect(verifyPinnedHost({ ...host, fingerprint: host.fingerprint + '=' })).resolves.toBe(
      false
    )
    await expect(
      verifyPinnedHost({ ...host, hostKey: host.hostKey.slice(0, -4) + 'AAAA' })
    ).resolves.toBe(false)
    await expect(verifyPinnedHost({ ...host, port: 65536 })).resolves.toBe(false)
  })

  it('blocks device API requests without a secure browser context', () => {
    vi.stubGlobal('isSecureContext', false)
    const signal = new AbortController().signal
    expect(() => fetchDeviceNodes(signal)).toThrow('insecure_context')
    expect(() => actOnDeviceNode({ action: 'status', deviceId: node.deviceId }, signal)).toThrow(
      'insecure_context'
    )
  })
})
