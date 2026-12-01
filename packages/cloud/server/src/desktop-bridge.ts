/** Host side of the Electron parent's private credential broker. No bearer credentials in this protocol. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { CloudApiError, type ServerTransport } from './transport.ts'
import type { CloudValue } from './types.ts'

/** Operations available to the Host without exposing the underlying access token. */
export type CloudTransport = Pick<ServerTransport, 'request' | 'desktopViewer' | 'logout'>
/** Host-side connection to the credential owner for one plugin lifetime. */
export interface DesktopBridge {
  startup(): Promise<{ origin: string; state: 'blocked' | 'ready' } | null>
  open(origin: string, authorize: (url: string) => void, signal: AbortSignal, restore: boolean):
  Promise<{ transport: CloudTransport; expiresAt: number }>
  fresh(): Promise<number>
  logout(): Promise<void>
  dispose(): void
}
const paused = () => new CloudApiError('DESKTOP_AUTH_PAUSED', 401)
/** @returns A bridge in the Electron-launched Host, or undefined in a Web Host. */
export function desktopBridge(): DesktopBridge | undefined {
  if (!Reflect.get(process, Symbol.for('dsh.desktop.cloud-owner/v1'))) return undefined
  const client = randomUUID()
  const replies = new Map<string, (msg: { [key: string]: unknown }) => void>()
  const receive = (msg: unknown) => {
    if (msg && typeof msg === 'object' && 'type' in msg && msg.type === 'cloud-answer/v1' && 'id' in msg && typeof msg.id === 'string')
      replies.get(msg.id)?.(msg as { [key: string]: unknown })
  }
  const disconnect = () => { for (const notify of replies.values()) notify({ code: 'DESKTOP_AUTH_PAUSED', status: 401 }); replies.clear() }
  process.on('message', receive)
  process.once('disconnect', disconnect)
  function call(op: string, args: object, signal?: AbortSignal, authorize?: (url: string) => void, closed?: () => void) {
    const id = randomUUID()
    return new Promise<unknown>((resolve, reject) => {
      let opened = false
      const cleanup = () => { clearTimeout(timer); replies.delete(id); signal?.removeEventListener('abort', abort) }
      const abort = () => {
        if (!replies.has(id)) return
        cleanup()
        if (process.connected) process.send?.({ type: 'cloud-owner/v1', op: 'cancel', id, client }, () => {})
        closed?.(); reject(paused())
      }
      const timer = setTimeout(abort, op === 'open' ? 180_000 : 45_000)
      replies.set(id, (msg) => {
        if (typeof msg.url === 'string') { authorize?.(msg.url); return }
        if (msg.closed === true) {
          if (!closed) return
          cleanup()
          if (!opened) reject(new CloudApiError('VIEWER_CLOSED_BEFORE_OPEN', 409))
          closed?.()
          return
        }
        if (typeof msg.code === 'string') { cleanup(); closed?.(); reject(new CloudApiError(msg.code, Number(msg.status))); return }
        if (!closed) cleanup()
        else { opened = true; clearTimeout(timer) }
        resolve(msg.value)
      })
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted || !process.connected || !process.send) { abort(); return }
      process.send({ type: 'cloud-owner/v1', op, id, client, ...args }, (error) => { if (error) abort() })
    })
  }
  let active = ''
  const logout = async () => { active = ''; await call('logout', {}) }
  return {
    async startup() { return z.object({ origin: z.string(), state: z.enum(['ready','blocked']) }).nullable().parse(await call('startup', {})) },
    async open(origin, authorize, signal, restore) {
      const { lease, expiresAt } = z.object({ lease: z.uuid(), expiresAt: z.number() }).parse(await call('open', { origin, restore }, signal, authorize))
      active = lease
      return { expiresAt, transport: {
        request: async ({ path, method, body, idempotencyKey }, cancel) => await call('request', { lease,
          input: { path, method, body, idempotencyKey } }, cancel) as CloudValue,
        desktopViewer: async (path, cancel, closed) => await call('request', { lease,
          input: { path: path + '/viewer', method: 'POST', body: null, idempotencyKey: null } }, cancel, undefined, closed) as CloudValue,
        logout,
      } }
    },
    async fresh() { return z.number().parse(await call('fresh', { lease: active })) },
    logout,
    dispose() { void call('detach', {}).catch(() => {}).finally(() => {
      process.off('message', receive); process.off('disconnect', disconnect); disconnect()
    }) },
  }
}
