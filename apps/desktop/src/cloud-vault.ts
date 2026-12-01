/** Main-process OS secret storage. The profile marker contains only origin and recovery permission. */
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { z } from 'zod'
import type { DesktopStore, Journal } from '@deepseek-ai/dsh-cloud-server/desktop-owner'

const marker = z.object({ origin: z.url(), state: z.enum(['ready', 'blocked']), revocationPending: z.literal(true).optional() }).strict()
type SecretEntry = Pick<import('@napi-rs/keyring').Entry, 'getSecret' | 'setSecret' | 'deleteCredential'>
function systemEntry(profileKey: string): SecretEntry {
  const { Entry } = createRequire(import.meta.url)('@napi-rs/keyring') as typeof import('@napi-rs/keyring')
  return new Entry('DSH.Desktop.Cloud.v1', profileKey, { linux: { store: 'secret-service' } })
}

export function desktopStore(profile: string, open: (key: string) => SecretEntry = systemEntry): DesktopStore {
  const path = join(profile, 'cloud-session-state.json')
  const profileKey = createHash('sha256').update(resolve(profile)).digest('hex')
  // Lazy loading also lets an installation with a missing native module start locally.
  const entry = () => open(profileKey)
  return {
    journal() {
      try { return marker.parse(JSON.parse(readFileSync(path, 'utf8'))) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw Error('DESKTOP_JOURNAL_UNAVAILABLE') }
    },
    mark(value: Journal | null) {
      if (!value) { rmSync(path, { force: true }); return }
      const tmp = path + '.' + randomUUID()
      try {
        writeFileSync(tmp, JSON.stringify(marker.parse(value)), { flag: 'wx', mode: 0o600, flush: true })
        renameSync(tmp, path)
      } finally { rmSync(tmp, { force: true }) }
    },
    load() { const secret = entry().getSecret(); return secret === null ? null : Buffer.from(secret).toString('utf8') },
    replace(value) { entry().setSecret(Buffer.from(value)) },
    remove() { entry().deleteCredential() },
  }
}
