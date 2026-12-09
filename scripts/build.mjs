import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const cli = resolve(dirname(require.resolve('@rspack/cli/package.json')), 'bin/rspack.js')
const result = spawnSync(process.execPath, [cli, 'build', '-c', 'rspack.config.ts'], {
  stdio: 'inherit',
  env: { ...process.env, NODE_ENV: 'production' },
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
