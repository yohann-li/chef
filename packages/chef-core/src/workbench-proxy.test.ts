import { once } from 'node:events'
import { createServer, get as httpGet, request as httpRequest, type IncomingMessage, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { startWorkbenchProxy } from './workbench-proxy'

const overlayTag = '<script src="/__chef/overlay.js"></script>'
const overlayScript = '/* Chef overlay fixture */'
const requestDeadline = () => ({ signal: AbortSignal.timeout(2000) })

async function listen(listener: RequestListener) {
  const upstream = createServer(listener)
  await new Promise<void>((resolve) => { upstream.listen(0, '127.0.0.1', resolve) })
  const { port } = upstream.address() as AddressInfo
  const close = () => new Promise<void>((resolve) => {
    upstream.close(() => resolve())
    upstream.closeAllConnections()
  })
  return { upstream, port, close }
}

function startProxy(targetPort: number, overrides: Partial<Parameters<typeof startWorkbenchProxy>[0]> = {}) {
  return startWorkbenchProxy({
    publicPort: 0,
    targetPort,
    overlayScript,
    onAnnotate: () => {},
    logError: () => {},
    ...overrides,
  })
}

it('streams HTML and inserts overlay across chunk boundaries while stripping security headers', async ({ onTestFinished }) => {
  const finish = Promise.withResolvers<() => void>()
  const prefix = Buffer.from('<html><body>你好')
  const html = Buffer.concat([prefix, Buffer.from('</BoDY></html>')])
  const upstream = await listen((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.setHeader('content-security-policy', "script-src 'none'")
    response.setHeader('content-security-policy-report-only', "script-src 'none'")
    response.setHeader('x-frame-options', 'SAMEORIGIN')
    if (request.url === '/fragment') {
      response.end('<main>Fragment</main>')
      return
    }
    response.setHeader('content-length', html.length)
    response.setHeader('x-upstream-host', request.headers.host ?? '')
    response.setHeader('x-upstream-encoding', request.headers['accept-encoding'] ?? 'absent')
    if (request.method === 'HEAD') { response.end(); return }
    response.write(Buffer.concat([prefix, Buffer.from('</Bo')]))
    finish.resolve(() => response.end('DY></html>'))
  })
  onTestFinished(upstream.close)
  const proxy = await startProxy(upstream.port)
  onTestFinished(proxy.close)
  const url = `http://127.0.0.1:${proxy.port}`

  const response = await fetch(url, requestDeadline())
  expect(response.headers.get('content-security-policy')).toBeNull()
  expect(response.headers.get('content-security-policy-report-only')).toBeNull()
  expect(response.headers.get('x-frame-options')).toBeNull()
  expect(response.headers.get('content-length')).toBeNull()
  expect(response.headers.get('x-upstream-host')).toBe(`127.0.0.1:${upstream.port}`)
  expect(response.headers.get('x-upstream-encoding')).toBe('absent')
  const reader = response.body!.getReader()
  const first = await reader.read()
  expect(first.done).toBe(false)
  expect(Buffer.from(first.value!).toString()).toContain('<html><body>')
  const finishResponse = await finish.promise
  finishResponse()
  const chunks = [Buffer.from(first.value!)]
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) chunks.push(Buffer.from(chunk.value))
  expect(Buffer.concat(chunks).toString()).toBe(`${prefix}${overlayTag}</BoDY></html>`)

  const fragment = await fetch(`${url}/fragment`, requestDeadline())
  expect(await fragment.text()).toBe(`<main>Fragment</main>${overlayTag}`)
  const head = await fetch(url, { ...requestDeadline(), method: 'HEAD' })
  expect(head.headers.get('content-length')).toBe(String(html.length))
  expect(await head.text()).toBe('')

  const overlayRes = await fetch(`${url}/__chef/overlay.js`, requestDeadline())
  expect(overlayRes.status).toBe(200)
  expect(overlayRes.headers.get('x-content-type-options')).toBe('nosniff')
  const etag = overlayRes.headers.get('etag')
  expect(etag).toBeTruthy()
  expect(await overlayRes.text()).toBe(overlayScript)

  const cachedRes = await fetch(`${url}/__chef/overlay.js`, {
    ...requestDeadline(),
    headers: { 'if-none-match': etag! },
  })
  expect(cachedRes.status).toBe(304)
})

it('does not inject before </body> inside script, style, or comments, and skips partial HTML requests', async ({ onTestFinished }) => {
  const upstream = await listen((request, response) => {
    if (request.url === '/redirect') {
      const targetPort = (upstream.upstream.address() as AddressInfo).port
      response.writeHead(302, { location: `http://127.0.0.1:${targetPort}/login?next=1#top` })
      response.end()
      return
    }
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.setHeader('x-frame-options', 'DENY')
    if (request.url === '/partial') {
      response.end('<div>partial</div>')
      return
    }
    response.end(
      '<html><head>'
      + '<!-- </body> in comment -->'
      + '<style>/* </body> in style */</style>'
      + '<script data-x=">">window.x = "</body>";</script>'
      + '</head><body><main>Hi</main></body></html>',
    )
  })
  onTestFinished(upstream.close)
  const proxy = await startProxy(upstream.port)
  onTestFinished(proxy.close)
  const url = `http://127.0.0.1:${proxy.port}`

  const page = await (await fetch(url, requestDeadline())).text()
  expect(page).toBe(
    '<html><head>'
    + '<!-- </body> in comment -->'
    + '<style>/* </body> in style */</style>'
    + '<script data-x=">">window.x = "</body>";</script>'
    + `</head><body><main>Hi</main>${overlayTag}</body></html>`,
  )

  const hxRes = await fetch(`${url}/partial`, { ...requestDeadline(), headers: { 'hx-request': 'true' } })
  expect(hxRes.headers.get('x-frame-options')).toBeNull()
  expect(await hxRes.text()).toBe('<div>partial</div>')

  const fetchEmptyRes = await fetch(`${url}/partial`, { ...requestDeadline(), headers: { 'sec-fetch-dest': 'empty' } })
  expect(await fetchEmptyRes.text()).toBe('<div>partial</div>')

  const redirectRes = await fetch(`${url}/redirect`, { ...requestDeadline(), redirect: 'manual' })
  expect(redirectRes.status).toBe(302)
  expect(redirectRes.headers.get('location')).toBe(`${url}/login?next=1#top`)
})

it('decodes split UTF-8 JSON bodies safely and rejects payloads over 1MB with 413', async ({ onTestFinished }) => {
  const received: unknown[] = []
  const upstream = await listen((_req, res) => res.end('ok'))
  onTestFinished(upstream.close)
  const proxy = await startProxy(upstream.port, {
    onAnnotate: (note) => { received.push(note) },
  })
  onTestFinished(proxy.close)
  const url = `http://127.0.0.1:${proxy.port}`

  const bodyBytes = Buffer.from(JSON.stringify({
    comment: '调整按钮间距与字体大小',
    pageUrl: `${url}/orders?tab=all#top`,
    element: '<button> "提交"',
    elementPath: 'body > button',
    boundingBox: { x: 10, y: 20, width: 80, height: 32 },
  }), 'utf8')
  const splitAt = bodyBytes.indexOf(Buffer.from('按钮', 'utf8')) + 1

  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(`${url}/__chef/annotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': bodyBytes.length },
    }, (res) => {
      res.resume()
      res.once('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('error', reject)
    req.write(bodyBytes.subarray(0, splitAt))
    setTimeout(() => req.end(bodyBytes.subarray(splitAt)), 10)
  })
  expect(status).toBe(200)
  expect(received).toEqual([{
    comment: '调整按钮间距与字体大小',
    pageUrl: `${url}/orders?tab=all#top`,
    element: '<button> "提交"',
    elementPath: 'body > button',
    boundingBox: { x: 10, y: 20, width: 80, height: 32 },
  }])

  const huge = Buffer.alloc(1_000_050, 'a')
  const tooLarge = await fetch(`${url}/__chef/annotate`, {
    ...requestDeadline(),
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ comment: huge.toString() }),
  })
  expect(tooLarge.status).toBe(413)
})

it('supports custom allowedHosts and allowedOrigins', async ({ onTestFinished }) => {
  const upstream = await listen((_req, res) => {
    res.setHeader('content-type', 'text/html')
    res.end('<body>ok</body>')
  })
  onTestFinished(upstream.close)
  const proxy = await startProxy(upstream.port, {
    allowedHosts: ['preview.internal.test'],
    allowedOrigins: ['https://app.internal.test'],
  })
  onTestFinished(proxy.close)

  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(`http://127.0.0.1:${proxy.port}/__chef/annotate`, {
      method: 'POST',
      headers: {
        host: 'preview.internal.test',
        origin: 'https://app.internal.test',
        'content-type': 'application/json',
      },
    }, (res) => {
      res.resume()
      res.once('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('error', reject)
    req.end(JSON.stringify({ comment: 'Via gateway', pageUrl: 'https://preview.internal.test/' }))
  })
  expect(status).toBe(200)
})

it('passes non-HTML bytes through as they arrive and closes active HTTP and HMR connections', async ({ onTestFinished }) => {
  const first = Buffer.from([0x00, 0xff, 0x80])
  const second = Buffer.from([0x20, 0x9f, 0x00])
  const finish = Promise.withResolvers<() => void>()
  const upstreamStreamClosed = Promise.withResolvers<void>()
  const upstream = await listen((request, response) => {
    response.setHeader('content-type', 'application/octet-stream')
    if (request.url === '/active') {
      response.once('close', upstreamStreamClosed.resolve)
      response.write(first)
      return
    }
    response.setHeader('content-length', first.length + second.length)
    response.write(first)
    finish.resolve(() => response.end(second))
  })
  onTestFinished(upstream.close)
  const ws = new WebSocketServer({ server: upstream.upstream })
  const upstreamConnected = Promise.withResolvers<{ connection: WebSocket; host?: string; url?: string }>()
  ws.on('connection', (connection, request) => {
    connection.on('message', (message) => connection.send(message.toString()))
    upstreamConnected.resolve({ connection, host: request.headers.host, url: request.url })
  })
  onTestFinished(() => {
    for (const peer of ws.clients) peer.terminate()
    ws.close()
  })
  const proxy = await startProxy(upstream.port)
  onTestFinished(proxy.close)
  const url = `http://127.0.0.1:${proxy.port}`
  const get = (path: string, host = new URL(url).host) => new Promise<IncomingMessage>((resolve, reject) => {
    httpGet(`${url}${path}`, { ...requestDeadline(), headers: { host } }, resolve).on('error', reject)
  })

  expect((await get('/', 'other.example')).statusCode).toBe(403)
  const response = await get('/binary')
  expect(response.headers['content-length']).toBe(String(first.length + second.length))
  const reader = response[Symbol.asyncIterator]()
  expect(await reader.next()).toEqual({ done: false, value: first })
  const finishResponse = await finish.promise
  finishResponse()
  expect(await reader.next()).toEqual({ done: false, value: second })
  expect(await reader.next()).toEqual({ done: true, value: undefined })

  const connect = (origin: string) => {
    const client = new WebSocket(`ws://127.0.0.1:${proxy.port}/hmr?fixture=%2F`, 'vite-hmr', {
      origin, handshakeTimeout: 2000,
    })
    client.on('error', () => {})
    return client
  }
  await expect(once(connect('http://other.example'), 'open')).rejects.toThrow('403')
  const client = connect(url)
  await once(client, 'open')
  const peer = await upstreamConnected.promise
  expect(peer).toMatchObject({ host: `127.0.0.1:${upstream.port}`, url: '/hmr?fixture=%2F' })
  expect(client.protocol).toBe('vite-hmr')
  const message = once(client, 'message', requestDeadline())
  client.send('hmr payload')
  expect((await message)[0].toString()).toBe('hmr payload')

  const active = await get('/active')
  const activeReader = active[Symbol.asyncIterator]()
  expect(await activeReader.next()).toEqual({ done: false, value: first })
  await Promise.all([
    once(client, 'close', requestDeadline()),
    once(peer.connection, 'close', requestDeadline()),
    upstreamStreamClosed.promise,
    expect(activeReader.next()).rejects.toThrow(),
    proxy.close(),
  ])
})

it('streams initial and live highlight updates over /__chef/events and supports highlights-only mode', async ({ onTestFinished }) => {
  const upstream = await listen((_req, res) => {
    res.setHeader('content-type', 'text/html')
    res.end('<body><button id="cta">CTA</button></body>')
  })
  onTestFinished(upstream.close)

  const proxy = await startWorkbenchProxy({
    publicPort: 0,
    targetPort: upstream.port,
    overlayScript,
    highlights: [{ id: 'h1', selector: '#cta', label: 'REQ-001', color: '#e11d48' }],
    logError: () => {},
  })
  onTestFinished(proxy.close)
  const url = `http://127.0.0.1:${proxy.port}`

  expect(await (await fetch(url, requestDeadline())).text()).toContain(overlayTag)
  const stateRes = await fetch(`${url}/__chef/state`, requestDeadline())
  expect(stateRes.status).toBe(200)
  expect(await stateRes.json()).toEqual({
    annotate: false,
    highlights: [{ id: 'h1', selector: '#cta', label: 'REQ-001', color: '#e11d48' }],
  })
  expect((await fetch(`${url}/__chef/annotate`, {
    ...requestDeadline(),
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ comment: 'Should be disabled' }),
  })).status).toBe(404)

  const forbidden = await new Promise<number>((resolve, reject) => {
    httpGet(`${url}/__chef/events`, { ...requestDeadline(), headers: { origin: 'https://evil.example' } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    }).on('error', reject)
  })
  expect(forbidden).toBe(403)

  const controller = new AbortController()
  onTestFinished(() => controller.abort())
  const sseRes = await fetch(`${url}/__chef/events`, { signal: controller.signal })
  expect(sseRes.status).toBe(200)
  const reader = sseRes.body!.getReader()
  const decoder = new TextDecoder()

  const readUntil = async (needle: string) => {
    let buffer = ''
    while (!buffer.includes(needle)) {
      const { value, done } = await reader.read()
      if (done) throw new Error(`SSE ended before seeing ${needle}; got: ${buffer}`)
      buffer += decoder.decode(value, { stream: true })
    }
    return buffer
  }

  const initialChunk = await readUntil('"h1"')
  expect(initialChunk).toContain('event: state')
  expect(initialChunk).toContain('"annotate":false')

  proxy.setHighlights([{ id: 'h2', selector: '#filter', label: 'REQ-002' }])
  const updatedChunk = await readUntil('"h2"')
  expect(updatedChunk).toContain('event: state')
  expect(updatedChunk).toContain('REQ-002')
  expect(proxy.getHighlights()).toEqual([{ id: 'h2', selector: '#filter', label: 'REQ-002' }])

  await proxy.close()
  controller.abort()
})
