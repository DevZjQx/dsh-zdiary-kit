import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const coreDist = path.dirname(fileURLToPath(import.meta.resolve('zk-kit-core')))
const embedded = path.join(dist, 'zk-kit-core')

fs.rmSync(embedded, { recursive: true, force: true })
for (const dir of ['config', 'lib']) {
  fs.cpSync(path.join(coreDist, dir), path.join(embedded, dir), {
    recursive: true,
    filter: source => !source.endsWith('.d.ts'),
  })
}
fs.copyFileSync(path.join(coreDist, '..', 'LICENSE'), path.join(embedded, 'LICENSE'))
// The public core exports cover exec/notebook/zk; additional internal modules are
// deliberately tied to the pinned commit. Rewrite their development imports for the shipped bundle.
for (const entry of fs.readdirSync(path.join(dist, 'lib'))) {
  if (!entry.endsWith('.js')) continue
  const file = path.join(dist, 'lib', entry)
  const source = fs.readFileSync(file, 'utf8')
  const embeddedSource = source
    .replace(/(['"])zk-kit-core\/(exec|notebook|zk)\1/g, "'../zk-kit-core/lib/$2.js'")
    .replaceAll('../../node_modules/zk-kit-core/dist/lib/', '../zk-kit-core/lib/')
  if (source !== embeddedSource) fs.writeFileSync(file, embeddedSource)
}
