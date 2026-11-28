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
for (const entry of ['exec', 'notebook', 'zk']) {
  fs.writeFileSync(path.join(dist, 'lib', `${entry}.js`), `export * from '../zk-kit-core/lib/${entry}.js';\n`)
}
