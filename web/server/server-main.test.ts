import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { formatDraftFromAnnotation, startChef } from './server-main'

it('formats structured annotations into readable draft text', () => {
  expect(formatDraftFromAnnotation({
    comment: '加大内边距',
    pageUrl: 'http://127.0.0.1:5173/orders?tab=all#top',
    element: '<button> "提交"',
    elementPath: 'body > button',
    selectedText: '提交',
  })).toBe([
    '页面批注：<button> "提交"',
    '加大内边距',
    '元素：body > button',
    '选中文本：提交',
    '页面：http://127.0.0.1:5173/orders?tab=all#top',
  ].join('\n'))

  expect(formatDraftFromAnnotation({
    comment: 'ignored',
    prompt: 'legacy prompt',
    pageUrl: 'http://127.0.0.1:5173/',
  })).toBe('legacy prompt')
})

it('dispatches /api/send asynchronously (202) and returns JSON errors for 403, 400, and 409', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'chef-api-test-'))
  const dataRoot = `${root}-data`
  const app = createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<body>ok</body>')
  })
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve))
  const targetPort = (app.address() as AddressInfo).port

  const gate = Promise.withResolvers<void>()
  const chef = await startChef(root, targetPort, 0, dataRoot, {
    async run({ onOutput }) {
      await gate.promise
      onOutput('assistant', 'done')
    },
    async release() {},
    async close() { gate.resolve() },
  })
  onTestFinished(async () => {
    gate.resolve()
    await chef.close()
    app.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataRoot, { recursive: true, force: true })
  })

  const badOrigin = await fetch(`${chef.url}/api/reset`, {
    method: 'POST',
    headers: { origin: 'https://evil.example' },
  })
  expect(badOrigin.status).toBe(403)
  expect(await badOrigin.json()).toHaveProperty('message')

  const badPerm = await fetch(`${chef.url}/api/permission`, {
    method: 'POST',
    headers: { origin: chef.url, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  expect(badPerm.status).toBe(400)
  expect(await badPerm.json()).toHaveProperty('message')

  const accepted = await fetch(`${chef.url}/api/send`, {
    method: 'POST',
    headers: { origin: chef.url, 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'codex', text: 'Update header' }),
  })
  expect(accepted.status).toBe(202)
  const acceptedState = await accepted.json() as { running: boolean }
  expect(acceptedState.running).toBe(true)

  const busy = await fetch(`${chef.url}/api/reset`, {
    method: 'POST',
    headers: { origin: chef.url },
  })
  expect(busy.status).toBe(409)
  expect(await busy.json()).toHaveProperty('message')

  gate.resolve()
})
