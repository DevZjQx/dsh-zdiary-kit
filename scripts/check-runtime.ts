import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-kit-runtime-'))
try {
  fs.copyFileSync(path.join(root, 'package.json'), path.join(dir, 'package.json'))
  fs.cpSync(path.join(root, 'dist'), path.join(dir, 'dist'), { recursive: true })
  const entry = pathToFileURL(path.join(dir, 'dist', 'app', 'plugin.js')).href
  execFileSync('node', ['--input-type=module', '-e', 'await import(process.argv[1])', entry], { stdio: 'inherit' })
  execFileSync('node', [path.join(dir, 'dist', 'cli.js'), '--help'], { stdio: 'pipe' })
  console.log('✓ 插件入口与 CLI 可在没有 node_modules 的目录运行')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
