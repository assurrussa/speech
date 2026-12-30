import { rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
rmSync(new URL('../dist/', import.meta.url), { force: true, recursive: true })
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.build.json'], {
  cwd: new URL('../', import.meta.url),
  stdio: 'inherit'
})
