/** Exercise the same private child_process transport as the Desktop Host, with no real credentials. */
import { CloudConnection } from '../src/connection.ts'
import { desktopBridge } from '../src/desktop-bridge.ts'
Object.defineProperty(process, Symbol.for('dsh.desktop.cloud-owner/v1'), { value: true })
const cloud = new CloudConnection(async () => {}, undefined, desktopBridge())
process.on('message', (m: unknown) => {
  if (!m || typeof m !== 'object' || !('probe' in m)) return
  void (async () => {
    if (m.probe === 'login') cloud.beginLogin('https://cloud.example')
    if (m.probe === 'logout') await cloud.logout()
    if (m.probe === 'viewer') {
      try {
        const value = await cloud.request({ epoch: cloud.snapshot().epoch, method: 'POST', path: '/tenants/test/viewer', body: null, idempotencyKey: null })
        process.send?.({ viewer: 'opened', value })
      } catch { process.send?.({ viewer: 'rejected' }) }
    }
    if (m.probe === 'request') await cloud.request({ epoch: cloud.snapshot().epoch, method: 'GET', path: '/me/tenants', body: null, idempotencyKey: null })
    process.send?.({ snapshot: cloud.snapshot(), ...('probeId' in m ? { probeId: m.probeId } : {}) })
  })().catch(() => process.send?.({ snapshot: cloud.snapshot(), ...('probeId' in m ? { probeId: m.probeId } : {}) }))
})
