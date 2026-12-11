import { fork } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import type { CloudSnapshot } from '../src/types.ts'
import { describe, expect, it, vi } from 'vitest'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { Configuration } from 'openid-client'
import { DesktopCloudOwner, serveDesktopCloud, type DesktopStore, type Journal } from '../src/desktop-owner.ts'
import { CloudApiError, ServerTransport } from '../src/transport.ts'

const origin = 'https://cloud.example', key = (n: number) => 'synthetic-refresh-' + n
const access = (n: number) => 'test.' + Buffer.from(JSON.stringify({ sid: 'idp-device', jti: n })).toString('base64url') + '.synthetic-access-' + n
const info = { execution: { authenticatedMode: 'cloud', localFallback: false }, compatibility: { protocol: 1, client: { min: 1, max: 1 } } }
function fixture() {
  let record: string | null = null, marker: Journal | null = null
  const store: DesktopStore = { journal: () => marker, mark: (v) => { marker = v }, load: () => record,
    replace: (v) => { record = v }, remove: () => { record = null } }
  let generation = 0, revoked = false, rebind = false
  const config = {} as Configuration
  const io = {
    discover: vi.fn(async () => ({ config, client: 'desktop', issuer: 'https://id.example', endpoint: 'https://id.example/token' })),
    login: vi.fn(async () => ({ access_token: access(0), refresh_token: key(0), expires_in: 5 })),
    rotate: vi.fn(async (_c: Configuration, rt: string) => {
      if (rt !== key(generation)) throw Error('invalid_grant')
      generation++
      return { access_token: access(generation), refresh_token: key(generation), expires_in: 5 }
    }),
    transport: (url: string, at: string) => new ServerTransport(url, at, async (input) => {
      if (revoked) return Response.json({ error: { code: 'SESSION_REVOKED' } }, { status: 401 })
      return Response.json({ data: String(input).endsWith('/server-info') ? info : { id: 'user-1',
        sessionId: rebind && generation > 0 ? 'other' : 'device-1' } })
    }),
  }
  const owner = new DesktopCloudOwner(store, io)
  return { store, io, owner, config, restart: () => new DesktopCloudOwner(store, io), revoke: () => { revoked = true },
    rebind: () => { rebind = true }, open: () => owner.open(origin, false, () => {}) }
}
async function withHost(owner: DesktopCloudOwner, run: (probe: (action: string) => Promise<CloudSnapshot>) => Promise<void>) {
  const proc = fork(fileURLToPath(new URL('./desktop-child.fixture.ts', import.meta.url)), [], {
    execArgv: ['--import', import.meta.resolve('tsx')], silent: true,
  })
  const peer = serveDesktopCloud(owner, event => proc.send(event))
  const pending = new Map<string, (state: CloudSnapshot) => void>()
  proc.on('message', (m) => {
    if (typeof m === 'object' && m && 'snapshot' in m && 'probeId' in m && typeof m.probeId === 'string') {
      pending.get(m.probeId)?.(m.snapshot as CloudSnapshot)
      pending.delete(m.probeId)
    } else peer.receive(m)
  })
  try {
    await run((action) => {
      const id = randomUUID(), result = Promise.withResolvers<CloudSnapshot>()
      pending.set(id, result.resolve)
      proc.send({ probe: action, probeId: id })
      return result.promise
    })
  } finally { peer.close(); const exit = once(proc, 'exit'); proc.kill(); await exit }
}
describe('Electron-only refresh grants', () => {
  it('uses private process IPC for login, restart, request and logout without exposing grants to Host or renderer', async () => {
    const f = fixture(), transcript: unknown[] = [], logs: string[] = []
    async function child() {
      const proc = fork(fileURLToPath(new URL('./desktop-child.fixture.ts', import.meta.url)), [], {
        execArgv: ['--import', import.meta.resolve('tsx')], silent: true,
      })
      const peer = serveDesktopCloud(f.restart(), (event) => { transcript.push(event); proc.send(event) })
      proc.stdout!.on('data', b => logs.push(String(b)))
      proc.stderr!.on('data', b => logs.push(String(b)))
      let snapshot: CloudSnapshot | undefined
      proc.on('message', (m) => { transcript.push(m); if (typeof m === 'object' && m && 'snapshot' in m) snapshot = m.snapshot as CloudSnapshot; else peer.receive(m) })
      return {
        async mode(mode: string) {
          await vi.waitFor(() => { proc.send({ probe: 'state' }); expect(snapshot?.mode).toBe(mode) }, { timeout: 5000 })
        },
        probe(op: string) { snapshot = undefined; proc.send({ probe: op }) },
        async stop() { peer.close(); const exit = once(proc, 'exit'); proc.kill(); await exit },
      }
    }
    const real = await child()
    try { await real.mode('local'); real.probe('login'); await real.mode('cloud') } finally { await real.stop() }
    const second = await child()
    try {
      await second.mode('cloud'); second.probe('request'); await second.mode('cloud')
      second.probe('logout'); await second.mode('local')
    } finally { await second.stop() }
    expect(f.io.login).toHaveBeenCalledTimes(1); expect(f.io.rotate).toHaveBeenCalledTimes(2)
    expect(f.store.load()).toBeNull(); expect(f.store.journal()).toBeNull()
    expect(JSON.stringify([transcript, logs])).not.toMatch(/synthetic-(?:access|refresh)-/)
  }, 15000)
  it.each(['close first', 'open first'])('viewer IPC: %s settles the open request and logout', async (order) => {
    const f = fixture()
    await f.open(); f.owner.detach()
    const proc = fork(fileURLToPath(new URL('./desktop-child.fixture.ts', import.meta.url)), [], {
      execArgv: ['--import', import.meta.resolve('tsx')], silent: true,
    })
    const peer = serveDesktopCloud(f.restart(), e => proc.send(e))
    let latest: CloudSnapshot | undefined, viewer: string | undefined, viewerId = ''
    const answer = (fields: object) => proc.send({ type: 'cloud-answer/v1', id: viewerId, ...fields })
    proc.on('message', (m) => {
      if (!m || typeof m !== 'object') return
      if ('snapshot' in m) latest = m.snapshot as CloudSnapshot
      else if ('viewer' in m) viewer = String(m.viewer)
      else if ('input' in m && (m.input as { path: string }).path.endsWith('/viewer') && 'id' in m) {
        viewerId = String(m.id)
        if (order === 'close first') { answer({ closed: true }); answer({ code: 'VIEWER_FAILED', status: 409 }) }
        else answer({ value: { viewerUrl: 'http://localhost/view' } })
      } else peer.receive(m)
    })
    try {
      await vi.waitFor(() => { proc.send({ probe: 'state' }); expect(latest?.mode).toBe('cloud') }, { timeout: 5000 })
      proc.send({ probe: 'viewer' })
      await vi.waitFor(() => expect(viewer).toBe(order === 'close first' ? 'rejected' : 'opened'), { timeout: 1250 })
      if (order === 'open first') answer({ closed: true })
      proc.send({ probe: 'logout' })
      await vi.waitFor(() => expect(latest?.mode).toBe('local'), { timeout: 1500 })
    } finally { peer.close(); const exit = once(proc, 'exit'); proc.kill(); await exit }
  })
  it('reports an unconfirmed logout as suspended on the Host, with no automatic replay', async () => {
    const f = fixture(); await f.open(); f.owner.detach()
    const transport = f.io.transport, logout = vi.fn().mockRejectedValue(Error('response lost'))
    f.io.transport = (url, at) => Object.assign(transport(url, at), { logout })
    const proc = fork(fileURLToPath(new URL('./desktop-child.fixture.ts', import.meta.url)), [], {
      execArgv: ['--import', import.meta.resolve('tsx')], silent: true,
    })
    const peer = serveDesktopCloud(f.restart(), e => proc.send(e))
    let snapshot: CloudSnapshot | undefined
    proc.on('message', (m) => {
      if (m && typeof m === 'object' && 'snapshot' in m) snapshot = m.snapshot as CloudSnapshot
      else peer.receive(m)
    })
    try {
      await vi.waitFor(() => { proc.send({ probe: 'state' }); expect(snapshot?.mode).toBe('cloud') }, { timeout: 5000 })
      proc.send({ probe: 'logout' })
      await vi.waitFor(() => expect(snapshot).toMatchObject({ mode: 'cloud-suspended', error: 'DESKTOP_REVOCATION_UNCONFIRMED' }))
      expect(f.store.journal()).toMatchObject({ state: 'blocked', revocationPending: true })
      expect(logout).toHaveBeenCalledTimes(1)
    } finally { peer.close(); const exit = once(proc, 'exit'); proc.kill(); await exit }
  })
  it('proves a real rotation before persistence and recovers the same device with a fresh access grant', async () => {
    const f = fixture(); const first = await f.open()
    expect(f.store.load()).toContain(key(1))
    f.owner.detach()
    const next = await f.restart().open(origin, true, () => { throw Error('unexpected browser') })
    expect(next.lease).not.toBe(first.lease)
    expect(f.store.load()).toContain(key(2))
    expect(f.io.login).toHaveBeenCalledTimes(1)
    await expect(f.io.rotate(f.config, key(1))).rejects.toThrow('invalid_grant')
    expect(JSON.stringify([first, next, f.store.journal()])).not.toMatch(/synthetic-/)
  })
  it('two windows crossing expiry join one rotation', async () => {
    const f = fixture(); const { lease, expiresAt } = await f.open()
    vi.spyOn(Date, 'now').mockReturnValue(expiresAt)
    try {
      const expiry = await Promise.all([f.owner.fresh(lease), f.owner.fresh(lease)])
      expect(expiry[1]).toBe(expiry[0]); expect(f.io.rotate).toHaveBeenCalledTimes(2)
    } finally { vi.restoreAllMocks() }
  })
  it.each(['matching', 'older', 'absent'] as const)('checks %s revocation evidence on startup logout', async (proof) => {
    const f = fixture(), sessionId = randomUUID()
    await f.open()
    f.owner.detach()
    f.store.replace(JSON.stringify({ ...JSON.parse(f.store.load()!), session: sessionId, authenticatedAt: 120 }))
    f.io.transport = (url, token) => new ServerTransport(url, token, async () => Response.json({
      error: { code: 'SESSION_REVOKED' }, meta: proof === 'absent' ? {} : {
        revokedLogin: { sessionId, authenticatedAt: proof === 'matching' ? 120 : 119 },
      },
    }, { status: 401 }))
    const owner = f.restart()
    if (proof === 'matching') {
      await owner.logout()
      expect(f.store.journal()).toBeNull()
    } else {
      await expect(owner.logout()).rejects.toThrow('SESSION_REVOKED')
      await expect(owner.logout()).rejects.toThrow('DESKTOP_REVOCATION_UNCONFIRMED')
      expect(f.store.journal()?.revocationPending).toBe(true)
    }
    expect(f.store.load()).toBeNull()
  })
  it('keeps an interrupted startup rotation pending across restart and explicit logout', async () => {
    const f = fixture()
    await f.open(); f.owner.detach()
    const rotate = Promise.withResolvers<Awaited<ReturnType<typeof f.io.rotate>>>()
    const sent = Promise.withResolvers<undefined>()
    f.io.rotate.mockImplementationOnce(() => { sent.resolve(undefined); return rotate.promise })
    const restore = f.restart().open(origin, true, () => {})
    await sent.promise
    const pending = { origin, state: 'blocked', revocationPending: true }
    expect(f.store.journal()).toEqual(pending)
    expect(f.store.load()).toBeNull()
    rotate.reject(Error('response lost'))
    await expect(restore).rejects.toThrow('DESKTOP_AUTH_PAUSED')
    await expect(f.restart().logout()).rejects.toThrow('DESKTOP_REVOCATION_UNCONFIRMED')
    expect(f.store.journal()).toEqual(pending)
  })
  it.each(['login', 'logout'])('can %s on the same Host after startup discovery was offline', async (action) => {
    const f = fixture(); await f.open(); f.owner.detach()
    const vault = f.store.load(), original = f.io.transport
    const logout = vi.fn(async () => {
      expect(f.store.journal()).toEqual({ origin, state: 'blocked', revocationPending: true })
      expect(f.store.load()).toBeNull()
    })
    f.io.transport = (url, at) => Object.assign(original(url, at), { logout })
    f.io.discover.mockRejectedValueOnce(Error('offline'))
    await withHost(f.restart(), async (probe) => {
      await vi.waitFor(async () => expect(await probe('state')).toMatchObject({ mode: 'cloud-suspended', error: 'DESKTOP_DISCOVERY_UNAVAILABLE' }), { timeout: 5000 })
      expect(f.store.load()).toBe(vault)
      expect(f.store.journal()).toEqual({ origin, state: 'ready' })
      expect(f.io.rotate).toHaveBeenCalledTimes(1)
      if (action === 'logout') {
        f.io.discover.mockRejectedValueOnce(Error('still offline'))
        expect((await probe('logout')).mode).toBe('cloud-suspended')
        expect(f.store.load()).toBe(vault)
      }
      await probe(action)
      await vi.waitFor(async () => expect((await probe('state')).mode).toBe(action === 'login' ? 'cloud' : 'local'))
      expect(f.io.rotate).toHaveBeenCalledTimes(2)
      expect(f.io.login).toHaveBeenCalledTimes(1)
      expect(logout).toHaveBeenCalledTimes(action === 'logout' ? 1 : 0)
    })
  }, 10000)
  it('waits for an in-flight code exchange and revokes its late grant before returning local', async () => {
    const f = fixture(), original = f.io.transport, logout = vi.fn().mockResolvedValue(undefined)
    f.io.transport = (url, at) => Object.assign(original(url, at), { logout })
    const started = Promise.withResolvers<undefined>(), result = Promise.withResolvers<Awaited<ReturnType<typeof f.io.login>>>()
    f.io.login.mockImplementationOnce(() => { started.resolve(undefined); return result.promise })
    const cancel = new AbortController()
    const opening = expect(f.owner.open(origin, false, () => {}, cancel.signal)).rejects.toThrow()
    await started.promise
    cancel.abort()
    const leaving = f.owner.logout()
    result.resolve({ access_token: access(0), refresh_token: key(0), expires_in: 5 })
    await Promise.all([opening, leaving])
    expect(logout).toHaveBeenCalledOnce()
    expect(f.io.rotate).not.toHaveBeenCalled()
    expect(f.store.journal()).toBeNull()
  })
  it('hands the issued bearer to logout while the initial rotation is still pending', async () => {
    const f = fixture(), original = f.io.transport
    const logout = vi.fn().mockResolvedValue(undefined)
    f.io.transport = (url, at) => Object.assign(original(url, at), { logout })
    const sent = Promise.withResolvers<undefined>(), response = Promise.withResolvers<Awaited<ReturnType<typeof f.io.rotate>>>()
    f.io.rotate.mockImplementationOnce(() => { sent.resolve(undefined); return response.promise })
    await withHost(f.owner, async (probe) => {
      await vi.waitFor(async () => expect((await probe('state')).mode).toBe('local'), { timeout: 5000 })
      await probe('login'); await sent.promise
      expect((await probe('logout')).mode).toBe('local')
      expect(logout).toHaveBeenCalledOnce()
      response.resolve({ access_token: access(1), refresh_token: key(1), expires_in: 5 })
      await probe('state')
      expect(f.store.journal()).toBeNull(); expect(f.store.load()).toBeNull()
    })
  }, 10000)
  it.each(['INVALID_TOKEN', 'SESSION_REVOKED'])('classifies a late %s after a new bearer is committed', async (code) => {
    const f = fixture(), original = f.io.transport, open = vi.spyOn(f.owner, 'open')
    const sent = Promise.withResolvers<undefined>(), response = Promise.withResolvers<Response>()
    f.io.transport = (url, at) => {
      const t = original(url, at), request = t.request.bind(t)
      vi.spyOn(t, 'request').mockImplementation((req, signal) => {
        if (req.path !== '/me/tenants') return request(req, signal)
        sent.resolve(undefined)
        return new ServerTransport(url, at, () => response.promise).request(req, signal)
      })
      return t
    }
    await withHost(f.owner, async (probe) => {
      await vi.waitFor(async () => expect((await probe('state')).mode).toBe('local'), { timeout: 5000 })
      await probe('login')
      await vi.waitFor(async () => expect((await probe('state')).mode).toBe('cloud'))
      const grant = await open.mock.results[0]!.value
      const pending = probe('request'); await sent.promise
      const clock = vi.spyOn(Date, 'now').mockReturnValue(grant.expiresAt)
      try { await f.owner.fresh(grant.lease) } finally { clock.mockRestore() }
      response.resolve(Response.json({ error: { code } }, { status: 401 }))
      const mode = code === 'INVALID_TOKEN' ? 'cloud' : 'cloud-suspended'
      expect((await pending).mode).toBe(mode)
      expect(f.store.journal()?.state).toBe(code === 'INVALID_TOKEN' ? 'ready' : 'blocked')
      if (code === 'INVALID_TOKEN') expect(f.store.load()).toContain(key(2))
      expect(f.io.rotate).toHaveBeenCalledTimes(2)
    })
  }, 10000)
  it('can revoke an issued login when the first rotation loses its response', async () => {
    const f = fixture(), original = f.io.transport, logout = vi.fn().mockResolvedValue(undefined)
    f.io.transport = (url, at) => Object.assign(original(url, at), { logout })
    f.io.rotate.mockRejectedValueOnce(Error('response lost'))
    await expect(f.open()).rejects.toThrow('DESKTOP_AUTH_PAUSED')
    expect(f.store.journal()).toEqual({ origin, state: 'blocked', revocationPending: true })
    await expect(f.restart().open(origin, false, () => {})).rejects.toThrow('DESKTOP_REVOCATION_UNCONFIRMED')
    await f.owner.logout()
    expect(logout).toHaveBeenCalledOnce()
    expect(f.store.journal()).toBeNull()
    await expect(f.open()).resolves.toHaveProperty('lease')
  })
  it.each(['INVALID_TOKEN', 'SESSION_REVOKED'])('requires remote logout confirmation after a business request returns %s', async (code) => {
    const f = fixture(), original = f.io.transport
    const logout = vi.fn().mockRejectedValueOnce(Error('unconfirmed')).mockResolvedValue(undefined)
    f.io.transport = (url, at) => {
      const transport = original(url, at), request = transport.request.bind(transport)
      vi.spyOn(transport, 'request').mockImplementation((req, signal) =>
        req.path === '/me/tenants' ? Promise.reject(new CloudApiError(code, 401)) : request(req, signal))
      return Object.assign(transport, { logout })
    }
    const { lease } = await f.open()
    await expect(f.owner.request(lease, { method: 'GET', path: '/me/tenants', body: null, idempotencyKey: null },
      new AbortController().signal, () => {})).rejects.toThrow(code)
    expect(f.store.load()).toBeNull()
    if (code === 'INVALID_TOKEN') {
      await expect(f.restart().logout()).rejects.toThrow('DESKTOP_REVOCATION_UNCONFIRMED')
      await expect(f.owner.logout()).rejects.toThrow('DESKTOP_REVOCATION_UNCONFIRMED')
      expect(f.store.journal()).toEqual({ origin, state: 'blocked', revocationPending: true })
    }
    await f.owner.logout()
    expect(logout).toHaveBeenCalledTimes(code === 'INVALID_TOKEN' ? 2 : 0)
    expect(f.store.journal()).toBeNull()
  })
  it.each(['response lost','commit failed'])('leaves no restart or retry permission after %s', async (fault) => {
    const f = fixture(); const grant = await f.open()
    vi.spyOn(Date, 'now').mockReturnValue(grant.expiresAt)
    try {
      if (fault === 'response lost') f.io.rotate.mockRejectedValueOnce(Error(key(1)))
      else f.store.replace = () => { throw Error(access(2)) }
      await expect(f.owner.fresh(grant.lease)).rejects.toThrow('DESKTOP_AUTH_PAUSED')
      expect(f.store.journal()).toMatchObject({ state: 'blocked', revocationPending: true })
      await expect(f.owner.logout()).rejects.toThrow('DESKTOP_REVOCATION_UNCONFIRMED')
      expect(f.store.journal()).toMatchObject({ state: 'blocked', revocationPending: true })
      await expect(f.restart().open(origin, true, () => {})).rejects.toThrow()
      expect(f.io.rotate).toHaveBeenCalledTimes(2); expect(f.store.load()).toBeNull()
      expect(f.store.journal()?.state).toBe('blocked')
    } finally { vi.restoreAllMocks() }
  })
  it('revocation arriving on an admitted request fences a late refresh and blocks restart', async () => {
    const f = fixture()
    const original = f.io.transport
    const started = Promise.withResolvers<undefined>(), remote = Promise.withResolvers<Response>()
    f.io.transport = (url, at) => {
      const t = original(url, at), request = t.request.bind(t)
      vi.spyOn(t, 'request').mockImplementation((req, signal) => {
        if (req.path !== '/me/tenants') return request(req, signal)
        started.resolve(undefined)
        return new ServerTransport(url, at, () => remote.promise).request(req, signal)
      })
      return t
    }
    const grant = await f.open()
    const pending = f.owner.request(grant.lease, { method: 'GET', path: '/me/tenants', body: null, idempotencyKey: null }, new AbortController().signal, () => {})
    await started.promise
    const sent = Promise.withResolvers<undefined>(), response = Promise.withResolvers<Awaited<ReturnType<typeof f.io.rotate>>>()
    f.io.rotate.mockImplementationOnce(() => { sent.resolve(undefined); return response.promise })
    vi.spyOn(Date, 'now').mockReturnValue(grant.expiresAt)
    try {
      const refreshing = f.owner.fresh(grant.lease); await sent.promise
      expect(f.store.load()).toBeNull(); expect(f.store.journal()?.state).toBe('blocked')
      await expect(f.restart().open(origin, true, () => {})).rejects.toThrow()
      remote.resolve(Response.json({ error: { code: 'SESSION_REVOKED' } }, { status: 401 }))
      await expect(pending).rejects.toThrow('SESSION_REVOKED')
      response.resolve({ access_token: access(2), refresh_token: key(2), expires_in: 5 })
      await expect(refreshing).rejects.toThrow()
      expect(f.store.load()).toBeNull(); expect(f.store.journal()?.state).toBe('blocked')
    } finally { vi.restoreAllMocks() }
  })
  it('explicit logout erases recovery, and deletion failure keeps the surviving entry unusable', async () => {
    const f = fixture(); await f.open()
    const remove = f.store.remove
    f.store.remove = () => { throw Error('locked') }
    await expect(f.owner.logout()).rejects.toThrow('DESKTOP_CLEANUP_FAILED')
    expect(f.store.load()).toContain(key(1))
    await expect(f.restart().open(origin, true, () => {})).rejects.toThrow()
    f.store.remove = remove; await f.owner.logout()
    expect(f.store.load()).toBeNull(); expect(f.store.journal()).toBeNull()
  })
  it.each([true, false])('both local fences fail; server revocation confirmed=%s', async (confirmed) => {
    const f = fixture(), transport = f.io.transport, remove = f.store.remove, mark = f.store.mark
    const logout = vi.fn(async () => {
      if (!confirmed) throw Error('connection lost')
      f.revoke()
    })
    f.io.transport = (url, at) => Object.assign(transport(url, at), { logout })
    await f.open()
    f.store.mark = f.store.remove = () => { throw Error('storage unavailable') }
    const result = f.owner.logout()
    await expect(result).rejects.toMatchObject({ code: confirmed ? 'DESKTOP_CLEANUP_FAILED' : 'DESKTOP_REVOCATION_UNCONFIRMED' })
    expect(logout).toHaveBeenCalledTimes(1)
    expect(f.store.journal()?.state).toBe('ready')
    f.store.remove = remove; f.store.mark = mark
    if (confirmed) {
      await expect(f.restart().open(origin, true, () => {})).rejects.toThrow('SESSION_REVOKED')
      expect(f.store.load()).toBeNull()
      await f.owner.logout()
      expect(logout).toHaveBeenCalledTimes(1)
    } else {
      await expect(f.owner.fresh('stale-lease')).rejects.toThrow()
      expect(logout).toHaveBeenCalledTimes(1)
    }
  })
  it('a restart or expired bearer cannot turn an unconfirmed remote logout into success', async () => {
    const f = fixture(), transport = f.io.transport
    const logout = vi.fn().mockRejectedValue(Error('unconfirmed'))
    f.io.transport = (url, at) => Object.assign(transport(url, at), { logout })
    const grant = await f.open()
    vi.spyOn(Date, 'now').mockReturnValue(grant.expiresAt + 1)
    try {
      await expect(f.owner.logout()).rejects.toThrow('DESKTOP_REVOCATION_UNCONFIRMED')
      expect(logout).toHaveBeenCalledTimes(1)
      const restart = f.restart()
      await expect(restart.open(origin, true, () => {})).rejects.toThrow()
      for (const target of [origin, 'https://other.example']) {
        await expect(f.owner.open(target, false, () => {})).rejects.toThrow('LOGOUT_FAILED')
        await expect(restart.open(target, false, () => {})).rejects.toThrow('DESKTOP_REVOCATION_UNCONFIRMED')
      }
      expect(f.io.login).toHaveBeenCalledTimes(1)
      await expect(restart.logout()).rejects.toThrow('DESKTOP_REVOCATION_UNCONFIRMED')
      expect(f.store.journal()).toEqual({ origin, state: 'blocked', revocationPending: true })
      expect(f.store.load()).toBeNull()
    } finally { vi.restoreAllMocks() }
  })
  it('does not persist even an accepted bearer if the issuer provides no stable device sid', async () => {
    const f = fixture()
    f.io.login.mockResolvedValue({ access_token: 'test.e30.synthetic-access-0', refresh_token: key(0), expires_in: 5 })
    await expect(f.open()).rejects.toThrow('DESKTOP_BINDING_UNPROVEN')
    expect(f.store.load()).toBeNull()
    expect(f.io.rotate).not.toHaveBeenCalled()
  })
  it('requires explicit cleanup after a failed remote logout and never silently restores', async () => {
    const f = fixture(), transport = f.io.transport
    const logout = vi.fn().mockRejectedValueOnce(Error('network lost')).mockResolvedValueOnce(undefined)
    f.io.transport = (url, at) => Object.assign(transport(url, at), { logout })
    await f.open()
    await expect(f.owner.logout()).rejects.toThrow()
    expect(f.store.journal()?.state).toBe('blocked')
    await expect(f.open()).rejects.toThrow('LOGOUT_FAILED')
    expect(logout).toHaveBeenCalledTimes(1)
    await f.owner.logout()
    expect(logout).toHaveBeenCalledTimes(2)
    expect(f.store.journal()).toBeNull()
  })
  it('refuses persistence across device changes or changed issuer configuration', async () => {
    const changed = fixture(); changed.rebind()
    await expect(changed.open()).rejects.toThrow('DESKTOP_SESSION_CHANGED')
    expect(changed.store.load()).toBeNull()
    const f = fixture(); await f.open()
    f.io.discover.mockResolvedValue({ config: f.config, issuer: 'https://different.example', client: 'desktop', endpoint: 'https://different.example/token' })
    await expect(f.restart().open(origin, true, () => {})).rejects.toThrow()
    expect(f.io.rotate).toHaveBeenCalledTimes(1)
  })
  it('keeps native-store errors and provider secrets out of IPC, logging, and the recovery marker', async () => {
    const f = fixture(), wire: object[] = [], log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const peer = serveDesktopCloud(f.owner, event => wire.push(event))
    try {
      f.store.replace = () => { throw Error('vault refused ' + key(1) + access(1)) }
      const client = randomUUID()
      peer.receive({ type: 'cloud-owner/v1', client, id: randomUUID(), op: 'startup' })
      wire.length = 0
      peer.receive({ type: 'cloud-owner/v1', client, id: randomUUID(), op: 'open', origin, restore: false })
      await vi.waitFor(() => expect(wire).toHaveLength(1))
      expect(wire[0]).toMatchObject({ code: 'DESKTOP_AUTH_PAUSED' })
      expect(JSON.stringify([wire, f.store.journal(), log.mock.calls])).not.toMatch(/synthetic-/)
      expect(f.store.load()).toBeNull()
    } finally { log.mockRestore(); peer.close() }
  })
})
