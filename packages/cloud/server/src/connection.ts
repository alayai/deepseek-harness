/** Host execution target and all asynchronous login/request ownership. */
import { requireCloudProtocol, displayCapabilities } from './compatibility.ts'
import { nativeLogin, type WebLogin } from './login.ts'
import { type CloudTransport, type DesktopBridge } from './desktop-bridge.ts'
import { CloudApiError, serverOrigin } from './transport.ts'
import type { CloudRequest, CloudSnapshot, CloudValue } from './types.ts'

/** One Host instance owns cloud authority; local is never a network-error recovery state. */
export class CloudConnection {
  private state: CloudSnapshot
  private transport: CloudTransport | undefined
  private expiresAt = 0
  private login: { controller: AbortController; done: Promise<void> } | undefined
  private lifetime = new AbortController()
  private expiry: ReturnType<typeof setTimeout> | undefined
  private webDeadline = 0
  private renewWeb: WebLogin['renew']
  private webIdentity: { id: string; sessionId: string } | undefined
  private closed = false
  private leaving: Promise<CloudSnapshot> | undefined
  private viewers = 0
  private readonly pending = new Set<Promise<CloudValue>>()

  // Service-level failures must not invalidate an otherwise healthy login.
  // Unknown 5xx responses still suspend the session below.
  private static readonly nonSessionFailures = new Set([
    'WORKER_UNAVAILABLE', 'DESKTOP_UNAVAILABLE', 'SERVICE_NOT_ENABLED',
    'AGENT_UNAVAILABLE', 'WORKER_FILE_PROTOCOL_UNAVAILABLE',
    'SANDBOX_POOL_FULL',
    'MODEL_CONFIG_UNAVAILABLE', 'MODEL_KEY_UNAVAILABLE', 'STORAGE_UNAVAILABLE', 'STORAGE_SCAN_BUSY', 'STORAGE_SCAN_UNAVAILABLE',
    'UPLOAD_FINALIZE_FAILED', 'ASYNC_SCAN_DISABLED',
  ])
  // These deny a particular action. Membership revocation, CSRF and unrecognized
  // access failures still invalidate the current authority.
  private static readonly operationDenied = new Set(['FORBIDDEN', 'OWNER_REQUIRED', 'UPLOAD_OWNER_REQUIRED', 'INVITATION_IDENTITY_MISMATCH',
    'MODEL_ADMIN_REQUIRED', 'WORKSPACE_WRITE_REQUIRED'])

  constructor(private readonly drain: (signal: AbortSignal) => Promise<void>, private readonly authenticate = nativeLogin,
    private readonly desktop?: DesktopBridge, origin = 'http://localhost:17800') {
    this.state = { mode: 'local', epoch: 0, serverUrl: serverOrigin(origin), authorizationUrl: null, error: null }
    if (desktop) {
      // Keep local execution closed until the parent has checked its non-secret recovery marker.
      this.state = { ...this.state, mode: 'authenticating' }
      const controller = new AbortController(), epoch = this.state.epoch
      const done = (async () => {
        try {
          const target = await desktop.startup()
          if (!this.current(epoch) || controller.signal.aborted) return
          if (!target) { this.state = { ...this.snapshot(), mode: 'local' }; return }
          this.state = { ...this.snapshot(), serverUrl: serverOrigin(target.origin) }
          if (target.state === 'blocked') { this.suspend('DESKTOP_AUTH_PAUSED'); return }
          await this.performLogin(controller, epoch, true)
        } catch { if (this.current(epoch)) this.suspend('DESKTOP_AUTH_PAUSED') }
      })().finally(() => { if (this.login?.controller === controller) this.login = undefined })
      this.login = { controller, done }
    }
  }

  /** Return a stable display snapshot with no secrets.
   * @returns display-safe target state.
   */
  snapshot(): CloudSnapshot { return this.state }

  /** Reserve the cloud target synchronously, before draining or opening the authorization page.
   * @param input - configured server origin.
   * @returns the reserved authentication state.
   */
  beginLogin(input: string): CloudSnapshot {
    if (this.closed || this.leaving !== undefined || this.login !== undefined || this.state.mode === 'cloud') throw new CloudApiError('CLOUD_BUSY', 409)
    const serverUrl = serverOrigin(input)
    const retryRestore = !!this.desktop && this.state.error === 'DESKTOP_DISCOVERY_UNAVAILABLE' && this.state.serverUrl === serverUrl
    if (this.expiry !== undefined) clearTimeout(this.expiry)
    this.lifetime.abort(); this.viewers = 0
    this.lifetime = new AbortController()
    const controller = new AbortController(), epoch = this.state.epoch + 1
    this.state = { mode: 'authenticating', epoch, serverUrl, authorizationUrl: null, error: null }
    const done = this.performLogin(controller, epoch, retryRestore).finally(() => {
      if (this.login?.controller === controller) this.login = undefined
    })
    this.login = { controller, done }
    return this.state
  }

  private async performLogin(controller: AbortController, epoch: number, restore = false): Promise<void> {
    try {
      await this.drain(AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]))
      controller.signal.throwIfAborted()
      await Promise.allSettled([...this.pending])
      if (!restore && this.transport !== undefined) {
        if (Date.now() < this.expiresAt) await this.transport.logout()
        this.transport = undefined
      }
      controller.signal.throwIfAborted()
      const authorize = (url: string) => {
        if (this.current(epoch)) this.state = { ...this.state, authorizationUrl: url }
      }
      const desktop = this.desktop
      let web: WebLogin | undefined = undefined
      let result: { transport: CloudTransport; expiresAt: number }
      if (desktop) {
        result = await desktop.open(this.state.serverUrl, authorize, controller.signal, restore)
      } else {
        web = await this.authenticate(this.state.serverUrl, authorize, controller.signal)
        result = web
      }
      const webDeadline = web ? Date.now() + 3_600_000 : 0
      // Retain issued authority even if cancellation or policy verification fails.
      this.transport = result.transport
      this.expiresAt = result.expiresAt
      const me = await result.transport.request({ path: '/me', method: 'GET', body: null, idempotencyKey: null }, controller.signal)
      const info = await result.transport.request({ path: '/server-info', method: 'GET', body: null, idempotencyKey: null }, controller.signal)
      const execution = info !== null && typeof info === 'object' && !Array.isArray(info) ? info.execution : null
      if (execution === null || typeof execution !== 'object' || Array.isArray(execution)
        || execution.authenticatedMode !== 'cloud' || execution.localFallback !== false) throw new CloudApiError('UNSAFE_SERVER_POLICY', 409)
      requireCloudProtocol(info)
      if (!this.current(epoch) || controller.signal.aborted) return
      if (web) {
        this.webDeadline = webDeadline
        if (web.renew && me && typeof me === 'object' && !Array.isArray(me) && typeof me.id === 'string' && typeof me.sessionId === 'string') {
          this.renewWeb = web.renew
          this.webIdentity = { id: me.id, sessionId: me.sessionId }
        }
      }
      this.transport = result.transport
      this.state = { ...this.state, mode: 'cloud', authorizationUrl: null, ...displayCapabilities(info) }
      if (this.expiry !== undefined) clearTimeout(this.expiry)
      this.armExpiry(epoch)
    } catch (error) {
      if (this.current(epoch)) this.suspend(error instanceof CloudApiError ? error.code : 'LOGIN_FAILED')
    }
  }

  private armExpiry(epoch: number): void {
    if (!this.desktop) {
      const untilExpiry = this.expiresAt - Date.now()
      const shouldRenew = !!this.renewWeb && this.expiresAt < this.webDeadline
      const wait = shouldRenew ? untilExpiry - Math.min(30_000, untilExpiry / 2) : Math.min(this.webDeadline, this.expiresAt) - Date.now()
      this.expiry = setTimeout(() => {
        if (!this.current(epoch)) return
        if (shouldRenew && Date.now() < this.webDeadline) void this.refreshWeb(epoch)
        else this.suspend('SESSION_EXPIRED')
      }, Math.max(0, wait))
      this.expiry.unref()
      return
    }
    this.expiry = setTimeout(() => {
      if (!this.current(epoch)) return
      if (!this.desktop) { this.suspend('SESSION_EXPIRED'); return }
      void this.desktop.fresh().then((expiresAt) => {
        if (this.current(epoch)) { this.expiresAt = expiresAt; this.armExpiry(epoch) }
      }, (error: unknown) => { if (this.current(epoch)) this.suspend(error instanceof CloudApiError ? error.code : 'DESKTOP_AUTH_PAUSED') })
    }, Math.max(0, Math.min(2_147_483_647, this.expiresAt - Date.now())))
    this.expiry.unref()
  }

  private async refreshWeb(epoch: number): Promise<void> {
    const renew = this.renewWeb
    if (!renew) return
    // The hour also ends while an issuer request is in flight or the computer is asleep.
    this.expiry = setTimeout(() => { if (this.current(epoch)) this.suspend('SESSION_EXPIRED') }, Math.max(0, this.webDeadline - Date.now()))
    this.expiry.unref()
    try {
      const next = await renew()
      if (!this.current(epoch)) return
      const me = await next.transport.request({ path: '/me', method: 'GET', body: null, idempotencyKey: null }, this.lifetime.signal)
      if (!this.current(epoch)) return
      if (Date.now() >= this.webDeadline || next.expiresAt <= Date.now() || !me || typeof me !== 'object' || Array.isArray(me)
        || !this.webIdentity || me.id !== this.webIdentity.id || me.sessionId !== this.webIdentity.sessionId) {
        this.suspend('SESSION_EXPIRED')
        return
      }
      this.transport = next.transport
      this.expiresAt = next.expiresAt
      clearTimeout(this.expiry)
      this.armExpiry(epoch)
    } catch (error) {
      if (this.current(epoch)) this.suspend(error instanceof CloudApiError ? error.code : 'SESSION_EXPIRED')
    }
  }

  private current(epoch: number): boolean { return !this.closed && this.state.epoch === epoch }

  /** Permanently invalidate in-flight results for this connection generation.
   * @param code - safe diagnostic code shown to the target owner.
   */
  suspend(code: string): void {
    if (this.state.mode === 'local') return
    clearTimeout(this.expiry)
    this.renewWeb = undefined
    this.webIdentity = undefined
    this.webDeadline = 0
    this.lifetime.abort(); this.viewers = 0
    this.state = { ...this.state, mode: 'cloud-suspended', epoch: this.state.epoch + 1, authorizationUrl: null, error: code }
  }

  /** Never retries a write. A lost response retains the caller's idempotency key for reconciliation.
   * @param request - server business request with the displayed login epoch.
   * @returns bounded upstream data for the same epoch.
   */
  async request(request: CloudRequest): Promise<CloudValue> {
    if (this.state.mode === 'cloud' && this.webDeadline && Date.now() >= this.webDeadline) this.suspend('SESSION_EXPIRED')
    if (!this.current(request.epoch) || this.state.mode !== 'cloud' || this.transport === undefined) throw new CloudApiError('CLOUD_TARGET_BLOCKED', 409)
    const viewer = request.method === 'POST' && request.path.endsWith('/viewer')
    if (viewer && this.viewers >= 4) throw new CloudApiError('DESKTOP_VIEWER_LIMIT', 409)
    if (viewer) this.viewers++
    const lifetime = this.lifetime
    let released = false
    const releaseViewer = () => {
      if (!released && lifetime === this.lifetime) { this.viewers = Math.max(0, this.viewers - 1); released = true }
    }
    const pending = viewer ? this.transport.desktopViewer(request.path.slice(0, -7), this.lifetime.signal, releaseViewer)
      .catch((error: unknown) => { releaseViewer(); throw error })
      : this.transport.request(request, this.lifetime.signal)
    this.pending.add(pending)
    try {
      const value = await pending
      if (!this.current(request.epoch) || this.snapshot().mode !== 'cloud') throw new CloudApiError('STALE_CLOUD_RESULT', 409)
      if (request.method === 'GET' && request.path === '/server-info') this.state = { ...this.state, ...displayCapabilities(value) }
      return value
    } catch (error) {
      const operationFailure = error instanceof CloudApiError && (
        (error.status === 503 && CloudConnection.nonSessionFailures.has(error.code)) ||
        (error.status === 403 && CloudConnection.operationDenied.has(error.code)))
      if (this.current(request.epoch) && !operationFailure
        && (!(error instanceof CloudApiError) || error.status === 401 || error.status === 403 || error.status >= 500)) {
        this.suspend(error instanceof CloudApiError ? error.code : 'CONNECTION_LOST')
      }
      throw error
    } finally { this.pending.delete(pending) }
  }

  /** Explicit logout cancels client work, settles it, and revokes authority before returning local.
   * @returns local state after cleanup; only a Web Host without a refresh grant may rely on token expiry.
   */
  logout(): Promise<CloudSnapshot> {
    if (this.closed) return Promise.reject(new CloudApiError('CLOUD_CLOSED', 409))
    if (this.leaving !== undefined) return this.leaving
    const done = this.performLogout().finally(() => { if (this.leaving === done) this.leaving = undefined })
    this.leaving = done
    return done
  }

  private async performLogout(): Promise<CloudSnapshot> {
    this.suspend('LOGGING_OUT')
    this.login?.controller.abort()
    // Fence late refresh results in Electron immediately, before waiting for pending work.
    const revoke = this.desktop?.logout()
    void revoke?.catch(() => {})
    await this.login?.done
    await Promise.allSettled([...this.pending])
    try { await this.drain(AbortSignal.timeout(30_000)) }
    catch (error) { this.suspend('LOCAL_DRAIN_FAILED'); throw error }
    if (revoke) {
      try { await revoke } catch (error) {
        this.suspend(error instanceof CloudApiError ? error.code : 'LOGOUT_FAILED')
        throw error
      }
    } else if (this.transport !== undefined) {
      // No refresh token is held; a known-expired access token grants no remaining authority.
      try { if (Date.now() < this.expiresAt) await this.transport.logout() }
      catch (error) { this.suspend('LOGOUT_FAILED'); throw error }
    }
    this.transport = undefined
    if (this.expiry !== undefined) clearTimeout(this.expiry)
    this.state = { ...this.state, mode: 'local', epoch: this.state.epoch + 1, error: null, authorizationUrl: null }
    return this.state
  }

  /** Withdraw listeners only after all owned continuations have settled. */
  async dispose(): Promise<void> {
    this.closed = true
    this.renewWeb = undefined
    this.webIdentity = undefined
    this.desktop?.dispose()
    this.lifetime.abort(); this.viewers = 0
    this.login?.controller.abort()
    if (this.expiry !== undefined) clearTimeout(this.expiry)
    await this.login?.done
    await this.leaving?.catch((_error: unknown) => { /* Disposal drops the remaining authority after a failed remote revocation. */ })
    await Promise.allSettled([...this.pending])
    this.transport = undefined
  }
}
