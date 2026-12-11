/** Electron main process only. The vault, journal, and issuer are injected for isolated tests. */
import { randomUUID } from 'node:crypto'
import * as oidc from 'openid-client'
import { z } from 'zod'
import { discoverCloudIssuer, interactiveGrant } from './login.ts'
import { serverOrigin, ServerTransport, CloudApiError, RevokedCloudLogin } from './transport.ts'
import { requireCloudProtocol } from './compatibility.ts'
import type { CloudValue, CloudRequest } from './types.ts'

const binding = z.object({ origin: z.string(), issuer: z.string(), client: z.string(), endpoint: z.string(),
  user: z.string().min(1), session: z.string().min(1), sid: z.string().min(1),
  authenticatedAt: z.int().nonnegative().optional() })
const saved = binding.extend({ version: z.literal(1), refresh: z.string().min(1) })
type Record = z.infer<typeof saved>
/** Nonsecret recovery permission; a pending revocation also prevents replacing the session. */
export type Journal = { origin: string; state: 'ready' | 'blocked'; revocationPending?: true | undefined }
/** Profile-local marker and OS vault slot. A store failure must throw. */
export interface DesktopStore {
  journal(): Journal | null
  mark(value: Journal | null): void
  load(): string | null
  replace(value: string): void
  remove(): void
}
type Grant = { access_token: string; refresh_token?: string; expires_in?: number }
const providers = {
  discover: discoverCloudIssuer,
  login: interactiveGrant,
  rotate: (config: oidc.Configuration, refresh: string): Promise<Grant> => oidc.refreshTokenGrant(config, refresh),
  transport: (origin: string, access: string) => new ServerTransport(origin, access),
}
const denied = (code = 'DESKTOP_AUTH_PAUSED') => new CloudApiError(code, 401)
const get = (path: string) => ({ path, method: 'GET' as const, body: null, idempotencyKey: null })
const actor = z.object({ id: z.string().min(1), sessionId: z.string().min(1) })

/** One owner per Electron profile, protected by the shell's process-lifetime single-instance lock. */
export class DesktopCloudOwner {
  #epoch = 0
  #lease = ''
  #active: { transport: ServerTransport; expiresAt: number } | undefined
  #logoutAuthority: ServerTransport | undefined
  #confirmedLogoutOrigin: string | undefined
  #flight: Promise<void> | undefined
  #issuing: Promise<Grant> | undefined
  #control = new AbortController()
  constructor(private readonly store: DesktopStore, private readonly io = providers) {}
  /** @returns The marker for this profile, or null when there is no cloud session to reconcile. */
  startup() { return this.store.journal() }
  private current(epoch: number) { if (epoch !== this.#epoch) throw denied() }
  private invalidate() {
    this.#epoch++
    this.#control.abort()
    this.#control = new AbortController()
    this.#lease = ''
    this.#active = undefined
    this.#flight = undefined
    this.#issuing = undefined
  }
  /** Fence before any asynchronous cleanup or network call. A failed delete leaves a durable tombstone. */
  private block(origin: string, revocationPending: boolean) {
    this.invalidate()
    try { this.store.mark({ origin, state: 'blocked', ...(revocationPending ? { revocationPending: true } : {}) }) }
    catch { try { this.store.remove() } finally { throw denied('DESKTOP_CLEANUP_FAILED') } }
    try { this.store.remove() } catch { throw denied('DESKTOP_CLEANUP_FAILED') }
  }
  private async admit(origin: string, grant: Grant, signal: AbortSignal) {
    const lifetime = grant.expires_in
    if (!grant.access_token || typeof lifetime !== 'number' || !Number.isFinite(lifetime) || lifetime <= 0) throw denied()
    const expiresAt = Date.now() + lifetime * 1000
    const transport = this.io.transport(origin, grant.access_token)
    const identity = actor.parse(await transport.request(get('/me'), signal))
    const info = await transport.request(get('/server-info'), signal)
    z.object({ execution: z.object({ authenticatedMode: z.literal('cloud'), localFallback: z.literal(false) }) }).parse(info)
    requireCloudProtocol(info)
    // /me has already verified this access token. Do not persist providers that rely on
    // the server's jti/token-digest fallback, even if an issuer repeats a short-lived token.
    const payload = grant.access_token.split('.')[1]
    if (!payload) throw denied('DESKTOP_BINDING_UNPROVEN')
    let claims
    try { claims = z.object({ sid: z.string().min(1), auth_time: z.int().nonnegative().optional() }).parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))) }
    catch { throw denied('DESKTOP_BINDING_UNPROVEN') }
    return { identity, transport, expiresAt, sid: claims.sid, authenticatedAt: claims.auth_time }
  }
  private async rotated(prior: Record, config: oidc.Configuration, epoch: number, signal: AbortSignal, purpose: 'admit' | 'logout') {
    const grant = await this.io.rotate(config, prior.refresh)
    this.current(epoch)
    signal.throwIfAborted()
    if (!grant.refresh_token || grant.refresh_token === prior.refresh) throw denied('DESKTOP_ROTATION_UNPROVEN')
    const next = await this.admit(prior.origin, grant, signal)
    this.current(epoch)
    signal.throwIfAborted()
    if (next.identity.id !== prior.user || next.identity.sessionId !== prior.session || next.sid !== prior.sid ||
      (prior.authenticatedAt !== undefined && next.authenticatedAt !== prior.authenticatedAt)) throw denied('DESKTOP_SESSION_CHANGED')
    if (purpose === 'logout') {
      this.#logoutAuthority = next.transport
      return
    }
    // Synchronous OS operations in the singleton owner: no late logout or revoke can interleave with commit.
    this.store.replace(JSON.stringify({ ...prior, authenticatedAt: next.authenticatedAt, refresh: grant.refresh_token }))
    this.store.mark({ origin: prior.origin, state: 'ready' })
    this.#active = { transport: next.transport, expiresAt: next.expiresAt }
  }
  private async restoreGrant(origin: string, epoch: number, signal: AbortSignal, purpose: 'admit' | 'logout') {
    const journal = this.store.journal()
    if (journal?.state !== 'ready' || journal.origin !== origin || journal.revocationPending) throw denied()
    const prior = saved.parse(JSON.parse(this.store.load() ?? 'null'))
    if (prior.origin !== origin) throw denied()
    const provider = await this.io.discover(origin, signal).catch(() => { throw denied('DESKTOP_DISCOVERY_UNAVAILABLE') })
    this.current(epoch)
    signal.throwIfAborted()
    if (provider.issuer !== prior.issuer || provider.client !== prior.client || provider.endpoint !== prior.endpoint) throw denied()
    try {
      // From here on, a crash cannot establish whether the issuer consumed the refresh grant.
      this.store.mark({ origin, state: 'blocked', revocationPending: true })
      this.store.remove()
      await this.rotated(prior, provider.config, epoch, signal, purpose)
    } catch (error) {
      if (epoch === this.#epoch) {
        const confirmed = error instanceof RevokedCloudLogin && prior.session === error.sessionId &&
          prior.authenticatedAt === error.authenticatedAt
        this.block(origin, !confirmed)
        if (confirmed && purpose === 'logout') return
      }
      throw error instanceof CloudApiError ? error : denied()
    }
  }
  /** Admit a verified device session. An unconfirmed revocation prevents a replacement login.
   * @param origin - Server origin selected by the profile owner.
   * @param restore - Require a ready grant; reconnecting to the same saved session also uses that grant.
   * @param authorize - Deliver the interactive authorization URL to the Host.
   * @param cancel - Cancels admission without discarding credentials needed for explicit logout.
   * @returns A lease and access expiry after the rotated grant is committed.
   */
  async open(origin: string, restore: boolean, authorize: (url: string) => void, cancel?: AbortSignal) {
    origin = serverOrigin(origin)
    const previous = this.store.journal()
    if (this.#logoutAuthority) throw denied('LOGOUT_FAILED')
    if (previous?.state === 'ready' && previous.origin === origin && !this.#active) restore = true
    if (previous?.revocationPending || (!restore && previous?.state === 'ready')) throw denied('DESKTOP_REVOCATION_UNCONFIRMED')
    if (restore && this.#confirmedLogoutOrigin) throw denied()
    this.#confirmedLogoutOrigin = undefined
    if (restore && (previous?.origin !== origin || previous.state !== 'ready')) throw denied()
    this.invalidate()
    const epoch = this.#epoch, signal = cancel ? AbortSignal.any([cancel, this.#control.signal]) : this.#control.signal
    if (restore) {
      await this.restoreGrant(origin, epoch, signal, 'admit')
    } else {
      let mustRevoke = false
      try {
        this.store.mark({ origin, state: 'blocked' })
        this.store.remove()
        const provider = await this.io.discover(origin, signal)
        this.current(epoch)
        signal.throwIfAborted()
        const issuing = this.io.login(provider.config, (url) => { this.current(epoch); authorize(url) }, signal)
        this.#issuing = issuing
        let grant: Grant
        try { grant = await issuing } finally { if (this.#issuing === issuing) this.#issuing = undefined }
        this.current(epoch)
        mustRevoke = true
        this.#logoutAuthority = this.io.transport(origin, grant.access_token)
        this.store.mark({ origin, state: 'blocked', revocationPending: true })
        signal.throwIfAborted()
        const issued = await this.admit(origin, grant, signal)
        this.current(epoch)
        signal.throwIfAborted()
        if (!grant.refresh_token) throw denied('DESKTOP_ROTATION_UNPROVEN')
        // Prove binding on a real rotation before putting even the first grant into the vault.
        await this.rotated({ version: 1, origin, issuer: provider.issuer, client: provider.client,
          endpoint: provider.endpoint, sid: issued.sid, user: issued.identity.id, session: issued.identity.sessionId,
          authenticatedAt: issued.authenticatedAt, refresh: grant.refresh_token }, provider.config, epoch, signal, 'admit')
      } catch (error) {
        if (epoch === this.#epoch) this.block(origin, mustRevoke)
        throw error instanceof CloudApiError ? error : denied()
      }
    }
    this.current(epoch)
    this.#logoutAuthority = undefined
    this.#lease = randomUUID()
    const active = this.#active
    if (!active) throw denied()
    return { lease: this.#lease, expiresAt: active.expiresAt }
  }
  private check(lease: string) { if (!lease || lease !== this.#lease || !this.#active) throw denied(); return this.#active }
  /** @param lease - Lease for the active session.
   * @param signal - Cancellation for the pending renewal.
   * @returns Access expiry after any required renewal.
   */
  async fresh(lease: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    let active = this.check(lease)
    if (active.expiresAt <= Date.now() + 1000) {
      const epoch = this.#epoch, origin = active.transport.origin
      this.#flight ??= this.restoreGrant(origin, epoch, this.#control.signal, 'admit')
        .finally(() => { if (epoch === this.#epoch) this.#flight = undefined })
      const cancel = () => {
        if (lease === this.#lease && this.#flight) this.invalidate()
      }
      signal?.addEventListener('abort', cancel, { once: true })
      try { await this.#flight } finally { signal?.removeEventListener('abort', cancel) }
      active = this.check(lease)
    }
    return active.expiresAt
  }
  /** @param lease - Lease for the active device session.
   * @param input - Business request for the bound server.
   * @param signal - Cancels the request or viewer.
   * @param closed - Releases the viewer when its relay closes.
   * @returns The server result or a local viewer URL.
   */
  async request(lease: string, input: Omit<CloudRequest, 'epoch'>, signal: AbortSignal, closed: () => void): Promise<CloudValue> {
    await this.fresh(lease, signal)
    const { transport } = this.check(lease)
    const cancel = AbortSignal.any([signal, this.#control.signal])
    try {
      const value = input.method === 'POST' && input.path.endsWith('/viewer')
        ? await transport.desktopViewer(input.path.slice(0,-7), cancel, closed) : await transport.request(input, cancel)
      this.check(lease)
      return value
    } catch (error) {
      if (lease === this.#lease && error instanceof CloudApiError && error.status === 401) {
        if (error.code === 'INVALID_TOKEN' && transport !== this.#active?.transport) throw new CloudApiError('STALE_CLOUD_RESULT', 409)
        const mustRevoke = error.code !== 'SESSION_REVOKED'
        if (mustRevoke) this.#logoutAuthority = this.#active?.transport
        this.block(transport.origin, mustRevoke)
      }
      throw error
    }
  }
  /** @returns Resolves after local cleanup and, for an outstanding device session, confirmed revocation. */
  async logout() {
    if (this.#issuing) {
      this.#control.abort()
      // The token exchange may already have succeeded despite cancelling the browser callback.
      await this.#issuing.catch(() => undefined)
    }
    if (!this.#active && !this.#logoutAuthority && !this.#confirmedLogoutOrigin) {
      let ready: Journal | null = null
      try { ready = this.store.journal() } catch { /* Unreadable state is fenced below. */ }
      if (ready?.state === 'ready' && !ready.revocationPending) {
        this.invalidate()
        await this.restoreGrant(ready.origin, this.#epoch, this.#control.signal, 'logout')
      }
    }
    const active = this.#active?.transport ?? this.#logoutAuthority
    this.#logoutAuthority = active
    this.invalidate()
    const epoch = this.#epoch
    let previous: Journal | null = null, unreadable = false
    try { previous = this.store.journal() } catch { unreadable = true }
    const origin = active?.origin ?? this.#confirmedLogoutOrigin ?? previous?.origin
    if (!origin && !unreadable) return
    const mustRevoke = !!active || (!this.#confirmedLogoutOrigin &&
      (unreadable || previous?.revocationPending === true || previous?.state === 'ready'))

    // Try both local fences independently. Neither failure may suppress remote revocation.
    let marked = false, removed = false
    if (origin) {
      try { this.store.mark({ origin, state: 'blocked', ...(mustRevoke ? { revocationPending: true } : {}) }); marked = true } catch { /* continue */ }
    }
    try { this.store.remove(); removed = true } catch { /* continue */ }

    if (mustRevoke) {
      if (!active) throw denied('DESKTOP_REVOCATION_UNCONFIRMED')
      // Even an expired access token may identify an already revoked session; expiry alone proves nothing.
      try { await active.logout() } catch { throw denied('DESKTOP_REVOCATION_UNCONFIRMED') }
      this.current(epoch)
      this.#logoutAuthority = undefined
      this.#confirmedLogoutOrigin = active.origin
    }
    if (!removed || !marked) {
      // If possible, make a later cleanup-only attempt distinguishable from an unknown remote write.
      if (marked && origin && mustRevoke) {
        try { this.store.mark({ origin, state: 'blocked' }) } catch { /* keep the conservative marker */ }
      }
      throw denied('DESKTOP_CLEANUP_FAILED')
    }
    try { this.store.mark(null) } catch { throw denied('DESKTOP_CLEANUP_FAILED') }
    this.#confirmedLogoutOrigin = undefined
  }
  /** Normal Host/OS exit preserves only a committed record. In-flight grants already have a blocked journal. */
  detach() { this.invalidate(); this.#logoutAuthority = undefined }
}

const envelope = z.object({ type: z.literal('cloud-owner/v1'), id: z.uuid(), client: z.uuid(), op: z.string() })
const query = z.object({ path: z.string(), method: z.enum(['GET','POST','PATCH','PUT','DELETE']),
  body: z.json(), idempotencyKey: z.string().max(256).nullable() }).strict()
/** Private child_process IPC, never registered with ipcMain or in a preload.
 * @param owner - Credential owner in Electron main.
 * @param send - Reply channel to the Desktop Host.
 * @returns Message receiver and connection cleanup.
 */
export function serveDesktopCloud(owner: DesktopCloudOwner, send: (event: object) => void) {
  const pending = new Map<string, AbortController>()
  let attached: string | undefined
  let closed = false
  const reply = (id: string, fields: object) => { if (!closed) send({ type: 'cloud-answer/v1', id, ...fields }) }
  return {
    close() {
      closed = true; owner.detach()
      for (const control of pending.values()) control.abort()
      pending.clear()
    },
    receive(message: unknown) {
      if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'cloud-owner/v1') return false
      const parsed = envelope.safeParse(message)
      if (!parsed.success || closed) return true
      const { id, client, op } = parsed.data
      if (op === 'startup' && attached !== client) {
        // A reloaded plugin owns a new bridge. Its predecessor cannot dispose or log out the new owner.
        for (const control of pending.values()) control.abort()
        pending.clear()
        owner.detach()
        attached = client
      }
      if (client !== attached) { reply(id, { code: 'STALE_CLOUD_RESULT', status: 409 }); return true }
      if (op === 'cancel') { pending.get(id)?.abort(); return true }
      if (pending.has(id)) return true
      const controller = new AbortController()
      pending.set(id, controller)
      void (async () => {
        let keep = false
        try {
          let value: unknown
          if (op === 'startup') value = owner.startup()
          else if (op === 'open') {
            const args = z.object({ origin: z.string(), restore: z.boolean() }).parse(message)
            value = await owner.open(args.origin, args.restore, url => reply(id, { url }), controller.signal)
          } else if (op === 'logout') { await owner.logout(); value = null }
          else if (op === 'detach') { owner.detach(); value = null }
          else {
            const { lease } = z.object({ lease: z.uuid() }).parse(message)
            if (op === 'fresh') value = await owner.fresh(lease, controller.signal)
            else if (op === 'request') {
              const { input } = z.object({ input: query }).parse(message)
              keep = input.method === 'POST' && input.path.endsWith('/viewer')
              value = await owner.request(lease, input, controller.signal, () => {
                keep = false
                pending.delete(id)
                reply(id, { closed: true })
              })
            } else throw denied()
          }
          reply(id, { value })
        } catch (error) {
          keep = false
          // Do not serialize exceptions (OIDC responses, native errors and causes can contain secrets).
          const safe = error instanceof CloudApiError && /^[A-Z][A-Z0-9_]{1,80}$/.test(error.code)
          reply(id, { code: safe ? error.code : 'DESKTOP_AUTH_PAUSED', status: safe ? error.status : 401 })
        } finally { if (!keep) pending.delete(id) }
      })()
      return true
    },
  }
}
