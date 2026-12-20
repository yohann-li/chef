import { execFileSync } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)

await rm('dist', { recursive: true, force: true })

execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json'], {
  stdio: 'inherit',
})

await build({
  entryPoints: ['./src/overlay-source.ts'],
  outfile: 'dist/workbench-overlay.js',
  bundle: true,
  minify: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome100',
  logLevel: 'info',
})
