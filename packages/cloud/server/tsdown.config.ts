import { clientBundle } from '../../client/tsdown.client.ts'
export default clientBundle(import.meta.dirname, ['lib/types/index.js'], { hostPhase: true, companions: [{
  entry: ['lib/types/desktop-owner.js'], outDir: 'lib', format: ['esm'], platform: 'node', target: 'es2024',
  clean: false, dts: false, fixedExtension: false,
}] })
