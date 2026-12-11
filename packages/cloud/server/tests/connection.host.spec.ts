import { afterEach, describe, expect, it, vi } from 'vitest'
import { CloudConnection } from '../src/connection.ts'
import { apiPath, CloudApiError, serverOrigin, ServerTransport } from '../src/transport.ts'

function inputUrl(input: Parameters<typeof fetch>[0]): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
}

const connections: CloudConnection[] = []
afterEach(async () => { await Promise.all(connections.splice(0).map(connection => connection.dispose())) })
const policy = { compatibility: { protocol: 1, client: { min: 1, max: 1 } }, execution: { authenticatedMode: 'cloud', localFallback: false } }
function fixture(options: { drain?: (signal: AbortSignal) => Promise<void>; fetcher?: typeof fetch } = {}) {
  const fetcher = options.fetcher ?? vi.fn<typeof fetch>(async input => new Response(JSON.stringify({ data: inputUrl(input).endsWith('/server-info') ? policy : { id: 'cloud-user' } })))
  const transport = new ServerTransport('http://localhost:17800', 'host-secret', fetcher)
  const authenticate = vi.fn(async (_origin: string, authorize: (url: string) => void, _signal: AbortSignal) => {
    authorize('https://identity.example/authorize?state=test')
    return { transport, expiresAt: Date.now() + 60_000 }
  })
  const cloud = new CloudConnection(options.drain ?? (async () => {}), authenticate)
  connections.push(cloud)
  return { cloud, authenticate, fetcher }
}
async function connected(cloud: CloudConnection) { cloud.beginLogin('http://localhost:17800'); await vi.waitFor(() =>{  expect(cloud.snapshot().mode).toBe('cloud') }) }
const request = (cloud: CloudConnection) => ({ epoch: cloud.snapshot().epoch, path: '/me/tenants', method: 'GET' as const, body: null, idempotencyKey: null })

describe('Host-owned cloud target', () => {
  it('renews the same Web session through short access tokens and requires login at the original hour', async () => {
    vi.useFakeTimers()
    try {
      const transport = new ServerTransport('http://localhost:17800', 'test', async input =>
        Response.json({ data: inputUrl(input).endsWith('/server-info') ? policy : { id: 'alice', sessionId: 'one' } }))
      const access = () => ({ transport, expiresAt: Date.now() + 300_000 })
      const renew = vi.fn(async () => access())
      const cloud = new CloudConnection(async () => {}, async () => ({ ...access(), renew }))
      connections.push(cloud)
      const start = Date.now()
      cloud.beginLogin('http://localhost:17800')
      await vi.advanceTimersByTimeAsync(0)
      expect(cloud.snapshot().mode).toBe('cloud')
      const epoch = cloud.snapshot().epoch
      await vi.advanceTimersByTimeAsync(start + 3_599_999 - Date.now())
      expect(renew.mock.calls.length).toBeGreaterThan(1)
      expect(cloud.snapshot()).toMatchObject({ mode: 'cloud', epoch })
      await vi.advanceTimersByTimeAsync(1)
      expect(cloud.snapshot()).toMatchObject({ mode: 'cloud-suspended', error: 'SESSION_EXPIRED' })
      await expect(cloud.request(request(cloud))).rejects.toThrow('CLOUD_TARGET_BLOCKED')
    } finally { vi.useRealTimers() }
  })

  it('does not reinstate a renewed Web token that arrives after sign-out', async () => {
    vi.useFakeTimers()
    try {
      const transport = new ServerTransport('http://localhost:17800', 'test', async input =>
        Response.json({ data: inputUrl(input).endsWith('/server-info') ? policy : { id: 'alice', sessionId: 'one' } }))
      const pending = Promise.withResolvers<{ transport: ServerTransport; expiresAt: number }>()
      const renew = vi.fn(() => pending.promise)
      const cloud = new CloudConnection(async () => {}, async () => ({ transport, expiresAt: Date.now() + 300_000, renew }))
      connections.push(cloud)
      await connected(cloud)
      await vi.advanceTimersByTimeAsync(270_000)
      expect(renew).toHaveBeenCalledOnce()
      await cloud.logout()
      pending.resolve({ transport, expiresAt: Date.now() + 300_000 })
      await vi.advanceTimersByTimeAsync(300_000)
      expect(cloud.snapshot().mode).toBe('local')
    } finally { vi.useRealTimers() }
  })

  it('blocks the local target before drain and authenticates only after drain settles', async () => {
    const drain = Promise.withResolvers<undefined>()
    const { cloud, authenticate } = fixture({ drain: () => drain.promise })
    expect(cloud.snapshot().mode).toBe('local')
    cloud.beginLogin('http://localhost:17800')
    expect(cloud.snapshot().mode).toBe('authenticating')
    expect(authenticate).not.toHaveBeenCalled()
    await expect(cloud.request(request(cloud))).rejects.toMatchObject({ code: 'CLOUD_TARGET_BLOCKED' })
    drain.resolve(undefined)
    await vi.waitFor(() =>{  expect(cloud.snapshot().mode).toBe('cloud') })
    expect(JSON.stringify(cloud.snapshot())).not.toContain('host-secret')
  })
  it('keeps local blocked when drain fails, and requires explicit logout', async () => {
    const drain = vi.fn<() => Promise<void>>(async () => { throw new Error('busy local process') })
    const { cloud, authenticate } = fixture({ drain })
    cloud.beginLogin('http://localhost:17800')
    await vi.waitFor(() =>{  expect(cloud.snapshot().mode).toBe('cloud-suspended') })
    expect(authenticate).not.toHaveBeenCalled()
    drain.mockImplementation(async () => {})
    await cloud.logout()
    expect(cloud.snapshot().mode).toBe('local')
  })
  it('suspends on 401 and never replays a write or selects local', async () => {
    const fetcher = vi.fn<typeof fetch>(async input => (inputUrl(input).endsWith('/server-info') || inputUrl(input).endsWith('/me'))
      ? new Response(JSON.stringify({ data: policy }))
      : new Response(JSON.stringify({ error: { code: 'SESSION_REVOKED' } }), { status: 401 }))
    const { cloud } = fixture({ fetcher })
    await connected(cloud)
    await expect(cloud.request({ ...request(cloud), method: 'POST', path: '/tenants', body: { name: 'test' }, idempotencyKey: 'retained-key' })).rejects.toMatchObject({ code: 'SESSION_REVOKED' })
    expect(cloud.snapshot().mode).toBe('cloud-suspended')
    expect(fetcher).toHaveBeenCalledTimes(3)
    await expect(cloud.request(request(cloud))).rejects.toMatchObject({ code: 'CLOUD_TARGET_BLOCKED' })
    expect(fetcher).toHaveBeenCalledTimes(3)
  })
  it('discards late replies from an invalidated login generation', async () => {
    const reply = Promise.withResolvers<Response>()
    const { cloud } = fixture({ fetcher: async input => (inputUrl(input).endsWith('/server-info') || inputUrl(input).endsWith('/me')) ? new Response(JSON.stringify({ data: policy })) : reply.promise })
    await connected(cloud)
    const pending = cloud.request(request(cloud))
    cloud.suspend('DISCONNECTED')
    reply.resolve(new Response(JSON.stringify({ data: { stale: true } })))
    await expect(pending).rejects.toMatchObject({ code: 'STALE_CLOUD_RESULT' })
    expect(cloud.snapshot().mode).toBe('cloud-suspended')
  })
  it('keeps tenant selection available when the desktop Worker is down, without replaying the allocation', async () => {
    const fetcher = vi.fn<typeof fetch>(async input => inputUrl(input).endsWith('/desktops')
      ? Response.json({ error: { code: 'WORKER_UNAVAILABLE' } }, { status: 503 })
      : Response.json({ data: inputUrl(input).endsWith('/me/tenants') ? [] : policy }))
    const { cloud } = fixture({ fetcher })
    await connected(cloud)
    await expect(cloud.request({ ...request(cloud), method: 'POST', path: '/tenants/t/workspaces/w/desktops', idempotencyKey: 'allocate-once' })).rejects.toMatchObject({ code: 'WORKER_UNAVAILABLE' })
    await expect(cloud.request(request(cloud))).resolves.toEqual([])
    expect(fetcher.mock.calls.filter(([input]) => inputUrl(input).endsWith('/desktops'))).toHaveLength(1)
  })
  it.each(['STORAGE_SCAN_UNAVAILABLE', 'STORAGE_SCAN_BUSY', 'STORAGE_UNAVAILABLE', 'UPLOAD_FINALIZE_FAILED',
    'AGENT_UNAVAILABLE', 'WORKER_FILE_PROTOCOL_UNAVAILABLE', 'SANDBOX_POOL_FULL'])(
    'keeps the cloud session active for retryable storage failure %s', async (code) => {
      const { cloud } = fixture({ fetcher: async input =>
        inputUrl(input).endsWith('/server-info') || inputUrl(input).endsWith('/me')
          ? new Response(JSON.stringify({ data: policy }))
          : new Response(JSON.stringify({ error: { code } }), { status: 503 }) })
      await connected(cloud)
      await expect(cloud.request({ ...request(cloud), method: 'POST', path: '/tenants/t/workspaces/w/uploads/id/complete' }))
        .rejects.toMatchObject({ code })
      expect(cloud.snapshot().mode).toBe('cloud')
    },
  )
  it('does not turn ordinary validation rejection into a login reset', async () => {
    const { cloud } = fixture({ fetcher: async input => (inputUrl(input).endsWith('/server-info') || inputUrl(input).endsWith('/me')) ? new Response(JSON.stringify({ data: policy })) : new Response(JSON.stringify({ error: { code: 'VERSION_CONFLICT' } }), { status: 409 }) })
    await connected(cloud)
    await expect(cloud.request(request(cloud))).rejects.toMatchObject({ status: 409 })
    expect(cloud.snapshot().mode).toBe('cloud')
  })
  it.each([
    [403, 'FORBIDDEN', 'cloud'], [403, 'UPLOAD_OWNER_REQUIRED', 'cloud'],
    [403, 'MODEL_ADMIN_REQUIRED', 'cloud'], [403, 'WORKSPACE_WRITE_REQUIRED', 'cloud'],
    [403, 'IDENTITY_DISABLED', 'cloud-suspended'], [401, 'MODEL_ADMIN_REQUIRED', 'cloud-suspended'],
    [403, 'MEMBER_DISABLED', 'cloud-suspended'], [403, 'CSRF_REJECTED', 'cloud-suspended'],
    [401, 'STORAGE_SCAN_BUSY', 'cloud-suspended'], [503, 'UPSTREAM_FAILURE', 'cloud-suspended'],
  ] as const)('handles %i %s as %s', async (status, code, mode) => {
    const { cloud } = fixture({ fetcher: async input => inputUrl(input).endsWith('/files')
      ? Response.json({ error: { code } }, { status }) : Response.json({ data: policy }) })
    await connected(cloud)
    const epoch = cloud.snapshot().epoch
    await expect(cloud.request({ ...request(cloud), path: '/tenants/t/workspaces/w/runtimes/r/files', method: 'POST' })).rejects.toMatchObject({ code })
    expect(cloud.snapshot().mode).toBe(mode)
    if (mode === 'cloud') await expect(cloud.request({ ...request(cloud), epoch })).resolves.toBeDefined()
  })
  it('keeps local blocked when logout revocation cannot be confirmed', async () => {
    const { cloud } = fixture({ fetcher: async input => inputUrl(input).endsWith('/auth/logout') ? new Response('', { status: 503 }) : new Response(JSON.stringify({ data: policy })) })
    await connected(cloud)
    await expect(cloud.logout()).rejects.toMatchObject({ code: 'LOGOUT_FAILED' })
    expect(cloud.snapshot().mode).toBe('cloud-suspended')
  })
  it('accepts server-confirmed prior revocation when explicitly returning local', async () => {
    const { cloud } = fixture({ fetcher: async input => inputUrl(input).endsWith('/auth/logout')
      ? new Response(JSON.stringify({ error: { code: 'SESSION_REVOKED' } }), { status: 401 })
      : new Response(JSON.stringify({ data: policy })) })
    await connected(cloud)
    await cloud.logout()
    expect(cloud.snapshot().mode).toBe('local')
  })
  it('allows explicit logout after known token expiry without needing a dead server', async () => {
    const { cloud } = fixture()
    await connected(cloud)
    vi.useFakeTimers()
    try {
      vi.setSystemTime(Date.now() + 65_000)
      await cloud.logout()
      expect(cloud.snapshot().mode).toBe('local')
    } finally { vi.useRealTimers() }
  })
  it('serializes concurrent logout and refuses login while revocation is pending', async () => {
    const revoke = Promise.withResolvers<Response>()
    const fetcher = vi.fn<typeof fetch>(async input => inputUrl(input).endsWith('/auth/logout') ? revoke.promise : new Response(JSON.stringify({ data: policy })))
    const { cloud } = fixture({ fetcher })
    await connected(cloud)
    const first = cloud.logout(), second = cloud.logout()
    expect(first).toBe(second)
    expect(() => cloud.beginLogin('http://localhost:17800')).toThrow('CLOUD_BUSY')
    revoke.resolve(new Response('{}'))
    await first
    expect(fetcher.mock.calls.filter(([input]) => inputUrl(input).endsWith('/auth/logout'))).toHaveLength(1)
    expect(cloud.snapshot().mode).toBe('local')
  })
  it('revokes the prior suspended login before issuing replacement authority', async () => {
    const { cloud, authenticate, fetcher } = fixture()
    await connected(cloud)
    cloud.suspend('DISCONNECTED')
    cloud.beginLogin('http://localhost:17800')
    await vi.waitFor(() =>{  expect(cloud.snapshot().mode).toBe('cloud') })
    expect(authenticate).toHaveBeenCalledTimes(2)
    expect(vi.mocked(fetcher).mock.calls.some(([input]) => inputUrl(input).endsWith('/auth/logout'))).toBe(true)
  })
  it.each([undefined, { protocol: 2, client: { min: 1, max: 1 } }, { protocol: 1, client: { min: 2, max: 2 } }])('keeps issued authority blocked on an unsupported contract: %j', async (compatibility) => {
    const { cloud } = fixture({ fetcher: async input => new Response(JSON.stringify({ data: inputUrl(input).endsWith('/server-info') ? { ...policy, compatibility } : {} })) })
    cloud.beginLogin('http://localhost:17800')
    await vi.waitFor(() => { expect(cloud.snapshot().error).toBe('CLOUD_PROTOCOL_UNSUPPORTED') })
    expect(cloud.snapshot()).toMatchInlineSnapshot(`
      {
        "authorizationUrl": null,
        "epoch": 2,
        "error": "CLOUD_PROTOCOL_UNSUPPORTED",
        "mode": "cloud-suspended",
        "serverUrl": "http://localhost:17800",
      }
    `)
    expect(cloud.snapshot().mode).toBe('cloud-suspended')
    await expect(cloud.request(request(cloud))).rejects.toMatchObject({ code: 'CLOUD_TARGET_BLOCKED' })
    await cloud.logout()
    expect(cloud.snapshot().mode).toBe('local')
  })
  it('refuses servers advertising local fallback', async () => {
    const { cloud } = fixture({ fetcher: async () => new Response(JSON.stringify({ data: { execution: { authenticatedMode: 'cloud', localFallback: true } } })) })
    cloud.beginLogin('http://localhost:17800')
    await vi.waitFor(() =>{  expect(cloud.snapshot().error).toBe('UNSAFE_SERVER_POLICY') })
    expect(cloud.snapshot().mode).toBe('cloud-suspended')
  })
})

describe('cloud request boundary', () => {
  it.each(['http://remote.example', 'https://user:secret@server.example', 'https://server.example/path', 'https://server.example/?secret=x'])('refuses unsafe origins: %s', (origin) => {
    expect(() => serverOrigin(origin)).toThrow(CloudApiError)
  })
  it.each(['//evil.example', '/auth/logout', '/tenants/../me', '/tenants/%2e%2e/me', '/tenants/x//workspaces'])('refuses path escapes or auth commands: %s', (path) => {
    expect(() => apiPath(path)).toThrow(CloudApiError)
  })
  it('sends bearer only from Host, refuses redirects, and preserves the write key', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: { id: 'operation' } })))
    const transport = new ServerTransport('https://server.example', 'host-secret', fetcher)
    await transport.request({ path: '/tenants', method: 'POST', body: { name: 'test' }, idempotencyKey: 'stable-key' })
    expect(fetcher).toHaveBeenCalledWith('https://server.example/api/v1/tenants', expect.objectContaining({ redirect: 'error', headers: { Authorization: 'Bearer host-secret', 'Idempotency-Key': 'stable-key', Accept: 'application/json', 'Content-Type': 'application/json' } }))
  })
})
