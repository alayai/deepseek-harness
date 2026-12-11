/** Versioned dsh-server v1 transport. Never follows redirects with credentials. */
import { z } from 'zod'
import { WebSocket } from 'ws'
import { openDesktopRelay } from './desktop-relay.ts'
import type { CloudRequest, CloudValue } from './types.ts'

const value: z.ZodType<CloudValue> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number(), z.string(), z.array(value), z.record(z.string(), value),
]))

async function responseText(response: Response): Promise<string> {
  const reader = response.body?.getReader(), chunks: Uint8Array[] = []
  let size = 0
  try {
    if (reader !== undefined) for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > 8_388_608) throw new CloudApiError('RESPONSE_TOO_LARGE', 502)
      chunks.push(chunk.value)
    }
  } finally { await reader?.cancel() }
  return Buffer.concat(chunks).toString('utf8')
}

/** Stable upstream failure, containing no provider credentials or response body. */
export class CloudApiError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code) }
}

/** A verified /me response names the platform session and original authentication time it rejected. */
export class RevokedCloudLogin extends CloudApiError {
  constructor(readonly sessionId: string, readonly authenticatedAt: number) { super('SESSION_REVOKED', 401) }
}

/** Validate a configured origin before any credential-bearing fetch.
 * @param input - configured URL with no path, userinfo, query, or fragment.
 * @returns a normalized HTTPS or development-loopback origin.
 */
export function serverOrigin(input: string): string {
  const url = new URL(input)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) throw new CloudApiError('INVALID_SERVER_ORIGIN', 400)
  return url.origin
}

/** No arbitrary origin, authentication endpoint, path escape, or token forwarding from the Renderer.
 * @param input - relative server-v1 business path.
 * @returns the validated path, including permitted query fields.
 */
export function apiPath(input: string): string {
  if (input.length > 2048 || !/^\/(?:server-info|me(?:\/tenants)?|tenants(?:\/[a-zA-Z0-9/?=&_.-]+)?)$/.test(input)
    || input.includes('..') || input.includes('//')) throw new CloudApiError('INVALID_API_PATH', 400)
  return input
}

/** Host-owned token transport; callers receive only bounded JSON business results. */
export class ServerTransport {
  /** Normalized server origin for every credential-bearing request. */
  readonly origin: string
  constructor(origin: string, private readonly token: string, private readonly fetcher = globalThis.fetch) {
    this.origin = serverOrigin(origin)
  }

  /** Send one bounded business request without retries or credential-bearing redirects.
   * @param request - relative business path and JSON input.
   * @param signal - optional caller cancellation.
   * @returns bounded server data; upstream failures contain only a safe code and status.
   */
  async request(request: Omit<CloudRequest, 'epoch'>, signal?: AbortSignal): Promise<CloudValue> {
    const path = apiPath(request.path)
    const encoded = request.body === null ? undefined : JSON.stringify(request.body)
    if (encoded !== undefined && Buffer.byteLength(encoded) > 1_048_576) throw new CloudApiError('REQUEST_TOO_LARGE', 413)
    const response = await this.fetcher(`${this.origin}/api/v1${path}`, {
      method: request.method, redirect: 'error',
      headers: { Accept: 'application/json', Authorization: `Bearer ${this.token}`,
        ...encoded === undefined ? {} : { 'Content-Type': 'application/json' },
        ...request.idempotencyKey === null ? {} : { 'Idempotency-Key': request.idempotencyKey } },
      ...encoded === undefined ? {} : { body: encoded },
      signal: signal === undefined ? AbortSignal.timeout(15_000) : AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    })
    const raw = await responseText(response)
    if (!response.ok) {
      const body: unknown = JSON.parse(raw)
      const error = z.object({ error: z.object({ code: z.string().max(100) }) }).safeParse(body)
      if (path === '/me' && request.method === 'GET' && response.status === 401 && error.data?.error.code === 'SESSION_REVOKED') {
        const proof = z.object({
          meta: z.object({
            revokedLogin: z.object({ sessionId: z.uuid(), authenticatedAt: z.int().nonnegative() }),
          }),
        }).safeParse(body)
        if (proof.success) throw new RevokedCloudLogin(proof.data.meta.revokedLogin.sessionId, proof.data.meta.revokedLogin.authenticatedAt)
      }
      throw new CloudApiError(error.success ? error.data.error.code : 'UPSTREAM_FAILURE', response.status)
    }
    return z.object({ data: value }).parse(JSON.parse(raw)).data
  }

  /** Issue a single-use, loopback viewer for one authorized cloud desktop. */
  async desktopViewer(path: string, signal: AbortSignal, closed: () => void): Promise<CloudValue> {
    if (!/^\/tenants\/[a-f0-9-]+\/workspaces\/[a-f0-9-]+\/desktops\/[a-f0-9-]+$/.test(path)) throw new CloudApiError('INVALID_DESKTOP_PATH', 400)
    const result = await this.request({ path: path + '/tickets', method: 'POST', body: null, idempotencyKey: null }, signal)
    const ticket = z.object({ ticket: z.string().min(20).max(128), websocketPath: z.literal('/api/v1' + path + '/connect') }).parse(result)
    const url = new URL(ticket.websocketPath, this.origin); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'; url.searchParams.set('ticket', ticket.ticket)
    const viewerUrl = await openDesktopRelay({ signal, closed,
      connect: () => new WebSocket(url, { headers: { Authorization: `Bearer ${this.token}`, Origin: this.origin }, maxPayload: 4 * 1024 * 1024, followRedirects: false, handshakeTimeout: 15_000 }),
      asset: async (path) => {
        const response = await this.fetcher(this.origin + path, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
        if (!response.ok) throw new CloudApiError('DESKTOP_ASSET_FAILED', response.status)
        return responseText(response)
      },
    })
    return { viewerUrl }
  }

  /** Revoke the server login before local execution is re-enabled. */
  async logout(): Promise<void> {
    const response = await this.fetcher(`${this.origin}/api/v1/auth/logout`, {
      method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(15_000),
    })
    if (response.status === 401) {
      const rejected = z.object({ error: z.object({ code: z.literal('SESSION_REVOKED') }) }).safeParse(JSON.parse(await responseText(response)))
      if (rejected.success) return
    }
    if (!response.ok) throw new CloudApiError('LOGOUT_FAILED', response.status)
  }
}
