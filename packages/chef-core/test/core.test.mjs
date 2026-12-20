import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createWorkbench } from '../dist/index.js'

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')

function runTar(args) {
  return execFileSync('tar', args, { encoding: 'utf8' })
}

test('a host can attach two isolated previews without Web or AI', async t => {
  const app = createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "script-src 'self'" })
    res.end('<body>Example</body>')
  })
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
  t.after(() => app.close())
  const targetPort = app.address().port

  const plain = await createWorkbench({ targetPort })
  t.after(plain.close)
  assert.equal(typeof plain.port, 'number')
  assert.equal(plain.previewUrl, `http://127.0.0.1:${plain.port}`)

  const annotations = []
  const review = await createWorkbench({
    targetPort,
    async onAnnotation(note) {
      await new Promise(resolve => setImmediate(resolve))
      annotations.push(note)
    },
  })
  t.after(review.close)

  const original = await fetch(plain.previewUrl)
  assert.equal(await original.text(), '<body>Example</body>')
  assert.equal(original.headers.get('content-security-policy'), "script-src 'self'")
  assert.match(await (await fetch(review.previewUrl)).text(), /__chef\/overlay\.js/)

  const overlayRes = await fetch(review.previewUrl + '/__chef/overlay.js')
  assert.equal(overlayRes.status, 200)
  const overlayText = await overlayRes.text()
  assert.ok(overlayText.length < 20_000, `expected compact overlay, got ${overlayText.length} bytes`)
  assert.doesNotMatch(overlayText, /agentation|polyform/i)

  const note = {
    comment: 'Adjust padding',
    pageUrl: review.previewUrl + '/orders?tab=all#top',
    element: '<button> "Save"',
    elementPath: 'body > button',
  }
  const submit = (origin, data = note) => fetch(origin + '/__chef/annotate', {
    method: 'POST', headers: { origin, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  })
  assert.equal((await submit(plain.previewUrl)).status, 404)
  assert.equal((await fetch(plain.previewUrl + '/__chef/state')).status, 404)
  assert.equal((await submit(review.previewUrl, {})).status, 400)
  assert.equal((await submit(review.previewUrl)).status, 200)
  assert.deepEqual(annotations, [note])
  await Promise.all([review.close(), review.close()])
  assert.equal((await fetch(plain.previewUrl)).status, 200)
})

test('supports highlights-only review mode and validates highlight definitions', async t => {
  const app = createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<body><button id="cta">CTA</button></body>')
  })
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
  t.after(() => app.close())

  const workbench = await createWorkbench({
    targetPort: app.address().port,
    highlights: [{ id: 'req-2', selector: '#cta', label: 'REQ-002', color: '#e11d48', pageUrl: '/orders' }],
  })
  t.after(workbench.close)

  assert.match(await (await fetch(workbench.previewUrl)).text(), /__chef\/overlay\.js/)
  assert.deepEqual(workbench.getHighlights(), [
    { id: 'req-2', selector: '#cta', label: 'REQ-002', color: '#e11d48', pageUrl: '/orders' },
  ])
  const state = await (await fetch(workbench.previewUrl + '/__chef/state')).json()
  assert.equal(state.annotate, false)
  assert.equal(state.highlights.length, 1)

  workbench.setHighlights([{ id: 'req-1', selector: '#filter', label: 'REQ-001', color: 'rgb(20, 87, 70)' }])
  assert.deepEqual(workbench.getHighlights(), [
    { id: 'req-1', selector: '#filter', label: 'REQ-001', color: 'rgb(20, 87, 70)' },
  ])

  assert.throws(() => workbench.setHighlights([{ id: '  ', selector: '#cta' }]), RangeError)
  assert.throws(() => workbench.setHighlights([{ id: 'x', selector: '' }]), RangeError)
  assert.throws(() => workbench.setHighlights([{ id: 'x', selector: '#cta', color: 'red; background:url(x)' }]), RangeError)

  workbench.clearHighlights()
  assert.deepEqual(workbench.getHighlights(), [])
  await assert.rejects(createWorkbench({ targetPort: app.address().port, highlights: [{ id: 'x', selector: '#a', color: 'invalid(1)' }] }), RangeError)
})

test('hosts can replace the overlay, capture errors via onError, and validate options', async t => {
  const errors = []
  const preview = await createWorkbench({
    targetPort: 5173,
    overlayScript: '/* custom */',
    onError: (scope, error) => errors.push({ scope, error }),
    async onAnnotation() { throw new Error('host write failed') },
  })
  t.after(preview.close)
  assert.equal(await (await fetch(preview.previewUrl + '/__chef/overlay.js')).text(), '/* custom */')
  const result = await fetch(preview.previewUrl + '/__chef/annotate', {
    method: 'POST', body: JSON.stringify({ prompt: 'Legacy prompt review' }),
  })
  assert.equal(result.status, 500)
  assert.deepEqual(await result.json(), { accepted: false })
  assert.equal(errors.length, 1)
  assert.equal(errors[0].scope, 'annotation')
  await assert.rejects(createWorkbench({ targetPort: 0 }), RangeError)
  await assert.rejects(createWorkbench({ targetPort: 5173, targetHost: 'bad host' }), RangeError)
  await assert.rejects(createWorkbench({ targetPort: 5173, port: -1 }), RangeError)
  await assert.rejects(createWorkbench({ targetPort: 5173, overlayScript: '/* x */' }), Error)
})

test('packed chef-core tarball contains only MIT artifacts and runs in an external project', async t => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'chef-core-pack-'))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))

  const npmCli = process.env.npm_execpath
  const packOutput = npmCli
    ? execFileSync(process.execPath, [npmCli, 'pack', '--json', '--pack-destination', tempRoot], { cwd: packageDir, encoding: 'utf8' })
    : execFileSync('npm', ['pack', '--json', '--pack-destination', tempRoot], { cwd: packageDir, encoding: 'utf8', shell: true })
  const [{ filename }] = JSON.parse(packOutput)
  const tarballPath = join(tempRoot, filename)

  const contents = runTar(['-tzf', tarballPath]).split(/\r?\n/).filter(Boolean)
  assert.ok(contents.includes('package/LICENSE'))
  assert.ok(contents.includes('package/dist/index.js'))
  assert.ok(contents.includes('package/dist/index.d.ts'))
  assert.ok(contents.includes('package/dist/workbench-overlay.js'))
  assert.ok(!contents.some(entry => /agentation/i.test(entry)))

  const externalApp = join(tempRoot, 'host')
  const externalPkg = join(externalApp, 'node_modules', 'chef-core')
  execFileSync(process.execPath, ['-e', `require('node:fs').mkdirSync(${JSON.stringify(join(externalApp, 'node_modules'))}, { recursive: true })`])
  runTar(['-xzf', tarballPath, '-C', join(externalApp, 'node_modules')])
  execFileSync(process.execPath, ['-e', `require('node:fs').renameSync(${JSON.stringify(join(externalApp, 'node_modules', 'package'))}, ${JSON.stringify(externalPkg)})`])

  const hoistedHttpxy = join(packageDir, '..', '..', 'node_modules', 'httpxy')
  const localHttpxy = join(packageDir, 'node_modules', 'httpxy')
  const httpxyEntry = existsSync(localHttpxy) ? localHttpxy : hoistedHttpxy
  await symlink(httpxyEntry, join(externalApp, 'node_modules', 'httpxy'), 'junction')

  const license = await readFile(join(externalPkg, 'LICENSE'), 'utf8')
  assert.match(license, /MIT License/)
  const overlay = await readFile(join(externalPkg, 'dist', 'workbench-overlay.js'), 'utf8')
  assert.doesNotMatch(overlay, /agentation|polyform/i)

  const externalCore = await import(pathToFileURL(join(externalPkg, 'dist', 'index.js')).href)
  const app = createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<body>External</body>')
  })
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
  t.after(() => app.close())

  const received = []
  const workbench = await externalCore.createWorkbench({
    targetPort: app.address().port,
    onAnnotation: note => { received.push(note) },
  })
  t.after(workbench.close)
  assert.match(await (await fetch(workbench.previewUrl)).text(), /__chef\/overlay\.js/)
  const post = await fetch(workbench.previewUrl + '/__chef/annotate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ comment: 'Hello external', pageUrl: workbench.previewUrl + '/' }),
  })
  assert.equal(post.status, 200)
  assert.equal(received[0].comment, 'Hello external')
})
