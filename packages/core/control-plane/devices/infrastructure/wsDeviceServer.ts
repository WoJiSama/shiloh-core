import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket as WsSocket } from 'ws'
import type { DeviceNodeGateway } from '../../../../plugin-sdk/contracts/deviceGateway.js'
import { attachWsSocketToGateway } from './wsDeviceTransport.js'

export interface WsDeviceServerOptions {
  readonly gateway: DeviceNodeGateway
  readonly path?: string
  readonly maxPayloadBytes?: number
  readonly maxConnections?: number
  readonly now?: () => number
}

export interface WsDeviceServer {
  attachToHttpServer(server: Server): () => void
  getConnectedCount(): number
  close(): Promise<void>
}

function rejectUpgrade(socket: Duplex, status: '404 Not Found' | '503 Service Unavailable'): void {
  if (!socket.writable) return
  socket.on('error', () => socket.destroy())
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`, () => socket.destroy())
}

function adaptSocket(ws: WsSocket): Parameters<typeof attachWsSocketToGateway>[0]['socket'] {
  return {
    addEventListener(type, listener) {
      if (type === 'message') {
        ws.on('message', (raw, isBinary) => {
          if (ws.readyState !== ws.OPEN) return
          if (isBinary) {
            ws.close(4002, 'binary_frames_unsupported')
            return
          }
          const data = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8')
            : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw)]).toString('utf8')
          listener({ data })
        })
      } else if (type === 'close') {
        ws.on('close', listener)
      } else if (type === 'error') {
        ws.on('error', listener)
      }
    },
    send(data) {
      if (ws.readyState !== ws.OPEN) throw new Error('WebSocket transport is closed')
      ws.send(data)
    },
    close(code, reason) { ws.close(code, reason) },
  }
}

export function createWsDeviceServer(options: WsDeviceServerOptions): WsDeviceServer {
  const { gateway, path = '/ws/devices', maxPayloadBytes = 8 * 1024 * 1024, maxConnections = 64, now = Date.now } = options
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxPayloadBytes })
  const attachments = new Map<Server, () => void>()
  let closing: Promise<void> | undefined

  return {
    attachToHttpServer(server) {
      const existing = attachments.get(server)
      if (existing) return existing

      function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
        let pathname: string | undefined
        try { pathname = new URL(req.url || '/', 'http://localhost').pathname } catch { /* Treat malformed targets as unmatched. */ }
        if (pathname !== path) {
          if (attachments.get(server) === detach && server.listenerCount('upgrade') === 1) rejectUpgrade(socket, '404 Not Found')
          return
        }
        if (closing || wss.clients.size >= maxConnections) {
          rejectUpgrade(socket, '503 Service Unavailable')
          return
        }
        wss.handleUpgrade(req, socket, head, ws => {
          attachWsSocketToGateway({ gateway, socket: adaptSocket(ws), now })
        })
      }

      const detach = () => {
        if (attachments.get(server) !== detach) return
        attachments.delete(server)
        server.off('upgrade', upgrade)
      }
      attachments.set(server, detach)
      server.on('upgrade', upgrade)
      return detach
    },
    getConnectedCount: () => wss.clients.size,
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        wss.close(error => { if (error) reject(error); else resolve() })
      })
      for (const detach of attachments.values()) detach()
      for (const ws of wss.clients) {
        try { ws.close(1001, 'server_shutdown') } catch { /* Ignore already-closing sockets. */ }
      }
      if (wss.clients.size > 0) {
        const forceTimer = setTimeout(() => {
          for (const ws of wss.clients) {
            try { ws.terminate() } catch { /* Best effort socket termination on shutdown. */ }
          }
        }, 500)
        forceTimer.unref?.()
      }
      return closing
    },
  }
}
