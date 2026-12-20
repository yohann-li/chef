import assert from 'node:assert/strict'
import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { createWorkbench } from 'chef-core'
import { startChef } from '../dist-server/server-main.js'

test('built-in shadow DOM annotator, permission approval, reset, and viewport toggle work end to end', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chef-test-'))
  const app = createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'X-Frame-Options': 'SAMEORIGIN' })
    res.end('<html><body><main><button id="cta">Example</button></main></body></html>')
  })
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
  const calls = []
  const chef = await startChef(root, app.address().port, 0, root + '-data', {
    async run({ cwd, prompt, onPermission, onOutput }) {
      calls.push({ cwd, prompt })
      const choice = await onPermission?.({
        id: 'perm-1',
        title: 'Edit Example button',
        options: [{ id: 'allow', label: 'Allow once' }, { id: 'deny', label: 'Deny' }],
      }, new AbortController().signal)
      onOutput('assistant', choice === 'allow' ? 'Updated' : 'Denied')
    },
    async release() {},
    async close() {},
  })
  t.after(async () => {
    await chef.close()
    app.close()
    for (const path of [root, root + '-data']) await rm(path, { recursive: true, force: true })
  })

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  await page.goto(chef.url)

  const frameEl = page.locator('iframe')
  await frameEl.evaluate(el => { el.src = el.src + '?tab=orders#section' })
  const frame = page.frameLocator('iframe')
  await frame.getByText('Example').waitFor()
  await frame.locator('#chef-workbench-overlay-root').waitFor({ state: 'attached' })

  // Click the real built-in Shadow DOM overlay toggle and annotate the button.
  await frame.locator('[data-chef-toggle]').click()
  await frame.getByText('Example').click()
  await frame.getByLabel('Annotation comment').fill('Change button color')
  await frame.getByRole('button', { name: 'Submit' }).click()

  await page.waitForFunction(() => {
    const val = document.querySelector('textarea')?.value ?? ''
    return val.includes('Change button color') && val.includes('?tab=orders#section') && val.includes('Example')
  })
  assert.equal(calls.length, 0)

  await page.getByText('发送 ↑').click()
  await page.getByText('Edit Example button').waitFor()
  await page.getByRole('button', { name: 'Allow once' }).click()
  await page.getByText('Updated').waitFor()

  assert.equal(calls.length, 1)
  assert.equal(calls[0].cwd, root)
  assert.match(calls[0].prompt, /Change button color/)
  assert.match(calls[0].prompt, /\?tab=orders#section/)
  assert.deepEqual(await readdir(root), [])

  const badOrigin = await fetch(chef.url + '/api/reset', { method: 'POST', headers: { origin: 'https://example.org' } })
  assert.equal(badOrigin.status, 403)
  assert.ok((await badOrigin.json()).message)

  page.once('dialog', dialog => dialog.accept())
  await page.getByRole('button', { name: '清空对话' }).click()
  await page.getByText('想调整哪里？').waitFor()

  await page.getByText('手机宽度').click()
  assert.equal(await page.locator('iframe').evaluate(el => el.offsetWidth), 390)
})

test('non-invasive page region highlights update live over SSE without reloading', async t => {
  const app = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(
      '<html><body style="margin:40px">'
      + `<div id="route">${req.url}</div>`
      + '<button id="filter" style="margin-right:16px">Filter</button>'
      + '<button id="cta">Refund</button>'
      + '</body></html>',
    )
  })
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
  const workbench = await createWorkbench({
    targetPort: app.address().port,
    highlights: [{ id: 'req-2', selector: '#cta', label: 'REQ-002', color: '#e11d48' }],
  })
  t.after(async () => {
    await workbench.close()
    app.close()
  })

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  await page.goto(workbench.previewUrl)

  await page.locator('#chef-workbench-overlay-root').waitFor({ state: 'attached' })
  // Highlights-only mode keeps the Annotate button hidden.
  assert.equal(await page.locator('[data-chef-toggle]').isVisible(), false)

  const req2 = page.locator('[data-chef-highlight-id="req-2"]')
  await req2.waitFor({ state: 'visible' })
  assert.equal(await page.locator('[data-chef-highlight-label="REQ-002"]').textContent(), 'REQ-002')
  const ctaBox = await page.locator('#cta').boundingBox()
  const highlightBox = await req2.boundingBox()
  assert.ok(ctaBox && highlightBox)
  assert.ok(Math.abs(ctaBox.x - highlightBox.x) <= 2)
  assert.ok(Math.abs(ctaBox.y - highlightBox.y) <= 2)

  // Live update with pageUrl filter — no page reload required.
  workbench.setHighlights([{ id: 'req-1', selector: '#filter', label: 'REQ-001', pageUrl: '/other' }])
  await req2.waitFor({ state: 'detached' })
  assert.equal(await page.locator('[data-chef-highlight-id="req-1"]').count(), 0)

  await page.goto(workbench.previewUrl + '/other')
  await page.locator('[data-chef-highlight-id="req-1"]').waitFor({ state: 'visible' })
  assert.equal(await page.locator('[data-chef-highlight-label="REQ-001"]').textContent(), 'REQ-001')

  workbench.clearHighlights()
  await page.locator('[data-chef-highlight-id="req-1"]').waitFor({ state: 'detached' })
})
