import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { desktopStore } from '../src/cloud-vault.ts'

it('keeps grants out of the profile even when the system store is locked, and preserves a restart fence', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'dsh-test-cloud-vault-'))
  const secret = 'synthetic-refresh-secret'
  try {
    const store = desktopStore(profile, () => { throw Error('store locked') })
    const journal = { state: 'blocked' as const, origin: 'https://cloud.example', revocationPending: true as const }
    store.mark(journal)
    expect(() => store.replace(secret)).toThrow('store locked')
    const restart = desktopStore(profile, () => { throw Error('must not read vault') })
    expect(restart.journal()).toEqual(journal)
    expect(await readdir(profile)).toEqual(['cloud-session-state.json'])
    const bytes = await readFile(join(profile, 'cloud-session-state.json'), 'utf8')
    expect(JSON.parse(bytes)).toEqual(journal); expect(bytes).not.toContain(secret)
    restart.mark(null)
    expect(await readdir(profile)).toEqual([])
  } finally { await rm(profile, { recursive: true, force: true }) }
})
