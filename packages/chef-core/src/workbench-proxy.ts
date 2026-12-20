import { createHash } from 'node:crypto'
import { createServer, ServerResponse, type IncomingMessage } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { pipeline, Transform } from 'node:stream'
import { createPreviewProxy } from './preview-proxy'
import type { AnnotationBoundingBox, WorkbenchAnnotation, WorkbenchHighlight } from './types'

export type WorkbenchProxyOptions = {
  host?: string
  publicPort: number
  targetHost?: string
  targetPort: number
  allowedHosts?: string[]
  allowedOrigins?: string[]
  overlayScript?: Buffer | string
  highlights?: WorkbenchHighlight[]
  onAnnotate?: (annotation: WorkbenchAnnotation) => void | Promise<void>
  logError: (scope: string, error: unknown) => void
}

const OVERLAY_PATH = '/__chef/overlay.js'
const ANNOTATE_PATH = '/__chef/annotate'
const STATE_PATH = '/__chef/state'
const EVENTS_PATH = '/__chef/events'
const OVERLAY_TAG = `<script src="${OVERLAY_PATH}"></script>`
const MAX_BODY_BYTES = 1_000_000
const SSE_KEEPALIVE_MS = 15_000

const NORMAL_TOKEN = /<!--|<\/body>|<(script|style)(?=[\s/>]|$)/gi
const CLOSING_SCRIPT = /<\/script(?=[\s>]|$)/i
const CLOSING_STYLE = /<\/style(?=[\s>]|$)/i

type LexState = 'normal' | 'comment' | 'script-open' | 'style-open' | 'script' | 'style'

export function formatHostForUrl(host: string): string {
  const trimmed = host.trim()
  if (trimmed.includes(':') && !trimmed.startsWith('[')) return `[${trimmed}]`
  return trimmed
}

function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase()
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '::1'
}

function createOverlayInjector() {
  let state: LexState = 'normal'
  let quote: '"' | "'" | null = null
  let tagEndedWithSlash = false
  let pendingCloseTag: 'script' | 'style' | null = null
  let tail = ''
  let injected = false

  function holdNormalTail(text: string): [emit: string, keep: string] {
    const start = Math.max(0, text.length - 8)
    const lt = text.indexOf('<', start)
    if (lt === -1) return [text, '']
    return [text.slice(0, lt), text.slice(lt)]
  }

  function holdCloseTail(text: string, maxLen: number): [emit: string, keep: string] {
    const split = Math.max(0, text.length - maxLen)
    return [text.slice(0, split), text.slice(split)]
  }

  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (injected) {
        done(null, chunk)
        return
      }
      // Preserve raw bytes via latin1 while scanning ASCII HTML tokens.
      let buf = tail + chunk.toString('latin1')
      tail = ''
      let out = ''

      while (buf.length > 0 && !injected) {
        if (pendingCloseTag) {
          const gt = buf.indexOf('>')
          if (gt === -1) {
            tail = buf
            buf = ''
            break
          }
          out += buf.slice(0, gt + 1)
          buf = buf.slice(gt + 1)
          pendingCloseTag = null
          state = 'normal'
          continue
        }

        if (state === 'comment') {
          const end = buf.indexOf('-->')
          if (end === -1) {
            const [emit, keep] = holdCloseTail(buf, 2)
            out += emit
            tail = keep
            buf = ''
          } else {
            out += buf.slice(0, end + 3)
            buf = buf.slice(end + 3)
            state = 'normal'
          }
          continue
        }

        if (state === 'script-open' || state === 'style-open') {
          let i = 0
          let closed = false
          while (i < buf.length) {
            const ch = buf[i]
            if (quote) {
              if (ch === quote) quote = null
            } else if (ch === '"' || ch === "'") {
              quote = ch
              tagEndedWithSlash = false
            } else if (ch === '>') {
              out += buf.slice(0, i + 1)
              buf = buf.slice(i + 1)
              state = tagEndedWithSlash ? 'normal' : state === 'script-open' ? 'script' : 'style'
              tagEndedWithSlash = false
              closed = true
              break
            } else if (ch === '/') {
              tagEndedWithSlash = true
            } else if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
              tagEndedWithSlash = false
            }
            i += 1
          }
          if (!closed) {
            out += buf
            buf = ''
          }
          continue
        }

        if (state === 'script' || state === 'style') {
          const matcher = state === 'script' ? CLOSING_SCRIPT : CLOSING_STYLE
          const match = matcher.exec(buf)
          if (!match) {
            const [emit, keep] = holdCloseTail(buf, state === 'script' ? 7 : 6)
            out += emit
            tail = keep
            buf = ''
          } else {
            const after = match.index + match[0].length
            if (after === buf.length) {
              out += buf.slice(0, match.index)
              tail = buf.slice(match.index)
              buf = ''
            } else {
              out += buf.slice(0, after)
              buf = buf.slice(after)
              pendingCloseTag = state
            }
          }
          continue
        }

        // state === 'normal'
        NORMAL_TOKEN.lastIndex = 0
        const match = NORMAL_TOKEN.exec(buf)
        if (!match) {
          const [emit, keep] = holdNormalTail(buf)
          out += emit
          tail = keep
          buf = ''
          continue
        }

        const token = match[0].toLowerCase()
        const idx = match.index
        const after = idx + token.length

        if (token === '<!--') {
          out += buf.slice(0, after)
          buf = buf.slice(after)
          state = 'comment'
        } else if (token === '</body>') {
          injected = true
          out += buf.slice(0, idx) + OVERLAY_TAG + buf.slice(idx)
          buf = ''
        } else {
          // <script or <style
          if (after === buf.length) {
            out += buf.slice(0, idx)
            tail = buf.slice(idx)
            buf = ''
          } else {
            out += buf.slice(0, after)
            buf = buf.slice(after)
            quote = null
            tagEndedWithSlash = false
            state = token === '<script' ? 'script-open' : 'style-open'
          }
        }
      }

      done(null, out ? Buffer.from(out, 'latin1') : undefined)
    },
    flush(done) {
      if (injected) {
        done()
        return
      }
      done(null, Buffer.from(tail + OVERLAY_TAG, 'latin1'))
    },
  })
}

class PayloadTooLargeError extends Error {}

function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let settled = false

    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      rejectPromise(error)
    }

    req.on('data', (chunk: Buffer) => {
      if (settled) return
      totalBytes += chunk.length
      if (totalBytes > maxBytes) {
        fail(new PayloadTooLargeError('Request body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        rejectPromise(error)
      }
    })
    req.on('error', fail)
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseBoundingBox(value: unknown): AnnotationBoundingBox | undefined {
  if (!isPlainObject(value)) return undefined
  const { x, y, width, height } = value
  if (
    typeof x === 'number' && Number.isFinite(x)
    && typeof y === 'number' && Number.isFinite(y)
    && typeof width === 'number' && Number.isFinite(width)
    && typeof height === 'number' && Number.isFinite(height)
  ) {
    return { x, y, width, height }
  }
  return undefined
}

function parseAnnotation(payload: unknown): WorkbenchAnnotation {
  if (!isPlainObject(payload)) throw new Error('Invalid annotation payload')
  const rawComment = typeof payload.comment === 'string' ? payload.comment.trim() : ''
  const rawPrompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : ''
  const comment = rawComment || rawPrompt
  if (!comment) throw new Error('Annotation comment is required')

  const annotation: WorkbenchAnnotation = {
    comment,
    pageUrl: typeof payload.pageUrl === 'string' ? payload.pageUrl : '',
  }
  if (typeof payload.element === 'string' && payload.element) annotation.element = payload.element
  if (typeof payload.elementPath === 'string' && payload.elementPath) annotation.elementPath = payload.elementPath
  if (typeof payload.selectedText === 'string' && payload.selectedText) annotation.selectedText = payload.selectedText
  const boundingBox = parseBoundingBox(payload.boundingBox)
  if (boundingBox) annotation.boundingBox = boundingBox
  if (rawPrompt) annotation.prompt = rawPrompt
  if (isPlainObject(payload.metadata)) annotation.metadata = payload.metadata
  return annotation
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function shouldSkipInjection(request: IncomingMessage): boolean {
  if (request.headers['hx-request'] === 'true') return true
  const dest = request.headers['sec-fetch-dest']
  if (typeof dest === 'string' && dest && dest !== 'document' && dest !== 'iframe' && dest !== 'frame') {
    return true
  }
  return false
}

export function startWorkbenchProxy(options: WorkbenchProxyOptions) {
  const {
    host = '127.0.0.1',
    publicPort,
    targetHost = '127.0.0.1',
    targetPort,
    allowedHosts = [],
    allowedOrigins = [],
    overlayScript,
    highlights = [],
    onAnnotate,
    logError,
  } = options

  let currentHighlights: WorkbenchHighlight[] = highlights.map((item) => ({ ...item }))
  const sseClients = new Set<ServerResponse>()
  const serializeOverlayState = () => JSON.stringify({
    annotate: Boolean(onAnnotate),
    highlights: currentHighlights,
  })
  const writeSseState = (client: ServerResponse, payload: string) => {
    if (client.destroyed || client.writableEnded) return
    client.write(`event: state\ndata: ${payload}\n\n`)
  }
  const keepaliveTimer = setInterval(() => {
    for (const client of sseClients) {
      if (client.destroyed || client.writableEnded) sseClients.delete(client)
      else client.write(': keepalive\n\n')
    }
  }, SSE_KEEPALIVE_MS)
  keepaliveTimer.unref()

  const formattedTargetHost = formatHostForUrl(targetHost)
  const target = `http://${formattedTargetHost}:${targetPort}`
  const targetOrigins = new Set([target.toLowerCase()])
  if (isLoopbackHost(targetHost)) {
    targetOrigins.add(`http://localhost:${targetPort}`)
    targetOrigins.add(`http://127.0.0.1:${targetPort}`)
    targetOrigins.add(`http://[::1]:${targetPort}`)
  }

  const allowedHostSet = new Set(allowedHosts.map((value) => value.toLowerCase()))
  const allowedOriginSet = new Set(allowedOrigins.map((value) => value.toLowerCase()))
  const formattedBindHost = formatHostForUrl(host)
  const overlayBuffer = overlayScript === undefined
    ? undefined
    : Buffer.isBuffer(overlayScript) ? overlayScript : Buffer.from(overlayScript, 'utf8')
  const overlayEtag = overlayBuffer
    ? `"${createHash('sha256').update(overlayBuffer).digest('hex').slice(0, 16)}"`
    : undefined

  const upgradedSockets = new Set<Socket>()

  const isAllowed = (request: IncomingMessage, checkOrigin: boolean) => {
    const reqHost = request.headers.host?.toLowerCase()
    if (!reqHost) return false
    const defaultHost = `${formattedBindHost}:${request.socket.localPort}`.toLowerCase()
    if (reqHost !== defaultHost && !allowedHostSet.has(reqHost)) return false
    if (!checkOrigin) return true
    const origin = request.headers.origin?.toLowerCase()
    if (!origin) return true
    return origin === `http://${reqHost}` || origin === `https://${reqHost}` || allowedOriginSet.has(origin)
  }

  const proxy = createPreviewProxy({ target, changeOrigin: true, selfHandleResponse: true })

  proxy.on('proxyRes', (upstream, request, response) => {
    const status = upstream.statusCode ?? 200
    const headers = { ...upstream.headers }
    const contentType = headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
    const encoding = headers['content-encoding']?.toLowerCase()
    const isHtml = contentType === 'text/html'

    if (isHtml) {
      delete headers['x-frame-options']
    }

    if (status >= 300 && status < 400 && typeof headers.location === 'string' && request.headers.host) {
      try {
        const resolved = new URL(headers.location)
        if (targetOrigins.has(resolved.origin.toLowerCase())) {
          headers.location = `http://${request.headers.host}${resolved.pathname}${resolved.search}${resolved.hash}`
        }
      } catch {
        // Relative or non-URL Location headers pass through unchanged.
      }
    }

    const inject = Boolean(overlayBuffer)
      && isHtml
      && (!encoding || encoding === 'identity')
      && request.method !== 'HEAD'
      && ![204, 205, 206, 304].includes(status)
      && !shouldSkipInjection(request)

    if (inject) {
      delete headers['content-security-policy']
      delete headers['content-security-policy-report-only']
      delete headers['content-length']
    }
    response.writeHead(status, headers)
    if (inject) pipeline(upstream, createOverlayInjector(), response, () => {})
    else upstream.pipe(response)
  })

  function handleProxyError(error: unknown, res?: ServerResponse | Socket) {
    if (!res || res.destroyed) return
    if (res instanceof ServerResponse && !res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`Chef failed to reach the frontend dev server: ${error instanceof Error ? error.message : String(error)}`)
    } else {
      if (!(res instanceof ServerResponse)) logError('workbench-proxy-ws', error)
      res.destroy()
    }
  }
  proxy.on('error', (error, _request, response) => handleProxyError(error, response))

  const server = createServer((req, res) => {
    const url = req.url ?? '/'
    const pathname = url.split('?', 1)[0]
    if (!isAllowed(req, pathname.startsWith('/__chef/'))) {
      res.writeHead(403).end()
      return
    }
    if (overlayBuffer && pathname === OVERLAY_PATH) {
      if (overlayEtag && req.headers['if-none-match'] === overlayEtag) {
        res.writeHead(304, { etag: overlayEtag, 'cache-control': 'no-cache' })
        res.end()
        return
      }
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-cache',
        etag: overlayEtag!,
        'x-content-type-options': 'nosniff',
      })
      res.end(overlayBuffer)
      return
    }
    if (pathname === STATE_PATH && req.method === 'GET') {
      if (!overlayBuffer) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(serializeOverlayState())
      return
    }
    if (pathname === EVENTS_PATH && req.method === 'GET') {
      if (!overlayBuffer) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.flushHeaders()
      sseClients.add(res)
      req.once('close', () => { sseClients.delete(res) })
      writeSseState(res, serializeOverlayState())
      return
    }
    if (pathname === ANNOTATE_PATH && req.method === 'POST') {
      if (!onAnnotate) {
        res.writeHead(404).end()
        return
      }
      readJsonBody(req)
        .then(async (payload) => {
          const annotation = parseAnnotation(payload)
          try {
            await onAnnotate(annotation)
          } catch (error) {
            logError('annotation', error)
            sendJson(res, 500, { accepted: false })
            return
          }
          sendJson(res, 200, { accepted: true })
        })
        .catch((error: unknown) => {
          if (error instanceof PayloadTooLargeError) {
            sendJson(res, 413, { accepted: false })
            if (!req.destroyed) req.resume()
            return
          }
          sendJson(res, 400, { accepted: false })
        })
      return
    }
    // Ask the dev server for plain HTML so the overlay can be streamed in.
    if (overlayBuffer) delete req.headers['accept-encoding']
    void proxy.web(req, res).catch((error: unknown) => handleProxyError(error, res))
  })

  server.on('upgrade', (req, socket, head) => {
    if (!isAllowed(req, true)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    const client = socket as Socket
    upgradedSockets.add(client)
    client.once('close', () => { upgradedSockets.delete(client) })
    client.on('error', (error) => handleProxyError(error, client))
    void proxy.ws(req, client, {}, head).catch((error: unknown) => handleProxyError(error, client))
  })

  return new Promise<{
    port: number
    setHighlights: (next: WorkbenchHighlight[]) => void
    getHighlights: () => WorkbenchHighlight[]
    close: () => Promise<void>
  }>((resolvePromise, rejectPromise) => {
    server.once('error', (error) => {
      clearInterval(keepaliveTimer)
      rejectPromise(error)
    })
    server.listen(publicPort, host, () => {
      resolvePromise({
        port: (server.address() as AddressInfo).port,
        setHighlights(next: WorkbenchHighlight[]) {
          currentHighlights = next.map((item) => ({ ...item }))
          const payload = serializeOverlayState()
          for (const client of sseClients) writeSseState(client, payload)
        },
        getHighlights: () => currentHighlights.map((item) => ({ ...item })),
        close: () => new Promise<void>((resolveClose) => {
          clearInterval(keepaliveTimer)
          for (const client of sseClients) {
            if (!client.destroyed && !client.writableEnded) client.end()
          }
          sseClients.clear()
          for (const socket of upgradedSockets) socket.destroy()
          server.closeAllConnections()
          server.close(() => {
            void Promise.resolve().then(() => proxy.close()).finally(resolveClose)
          })
        }),
      })
    })
  })
}
