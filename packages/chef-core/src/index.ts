import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Workbench, WorkbenchHighlight, WorkbenchOptions } from './types'
import { formatHostForUrl, startWorkbenchProxy } from './workbench-proxy'

export type {
  AnnotationBoundingBox,
  Workbench,
  WorkbenchAnnotation,
  WorkbenchHighlight,
  WorkbenchOptions,
} from './types'

let defaultOverlay: Buffer | undefined

const SAFE_COLOR = /^(?:#[0-9a-fA-F]{3,4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s/]+\)|[a-zA-Z]{3,20})$/

function getDefaultOverlay(): Buffer {
  return defaultOverlay ??= readFileSync(join(__dirname, 'workbench-overlay.js'))
}

function validatePort(value: number, name: string, min: number) {
  if (!Number.isInteger(value) || value < min || value > 65535) {
    throw new RangeError(`${name} must be an integer between ${min} and 65535`)
  }
}

export function normalizeHighlights(highlights: WorkbenchHighlight[]): WorkbenchHighlight[] {
  if (!Array.isArray(highlights)) {
    throw new TypeError('highlights must be an array')
  }
  return highlights.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw new TypeError(`highlights[${index}] must be an object`)
    }
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id) throw new RangeError(`highlights[${index}].id must be a non-empty string`)
    const selector = typeof item.selector === 'string' ? item.selector.trim() : ''
    if (!selector) throw new RangeError(`highlights[${index}].selector must be a non-empty string`)
    const normalized: WorkbenchHighlight = { id, selector }
    if (item.label !== undefined) {
      if (typeof item.label !== 'string') throw new TypeError(`highlights[${index}].label must be a string`)
      if (item.label.trim()) normalized.label = item.label.trim()
    }
    if (item.color !== undefined) {
      if (typeof item.color !== 'string' || !SAFE_COLOR.test(item.color.trim())) {
        throw new RangeError(`highlights[${index}].color must be a valid CSS color`)
      }
      normalized.color = item.color.trim()
    }
    if (item.pageUrl !== undefined) {
      if (typeof item.pageUrl !== 'string') throw new TypeError(`highlights[${index}].pageUrl must be a string`)
      if (item.pageUrl.trim()) normalized.pageUrl = item.pageUrl.trim()
    }
    return normalized
  })
}

export async function createWorkbench(options: WorkbenchOptions): Promise<Workbench> {
  const {
    targetPort,
    targetHost = '127.0.0.1',
    host = '127.0.0.1',
    port = 0,
    allowedHosts,
    allowedOrigins,
    onAnnotation,
    highlights,
    overlayScript,
    onError = console.error,
  } = options

  validatePort(targetPort, 'targetPort', 1)
  validatePort(port, 'port', 0)
  if (!targetHost.trim() || /[\s/\\]/.test(targetHost)) {
    throw new RangeError('targetHost must be a valid hostname or IP address')
  }
  if (!host.trim() || /[\s/\\]/.test(host)) {
    throw new RangeError('host must be a valid bind address')
  }

  const enableOverlay = Boolean(onAnnotation || highlights !== undefined)
  if (overlayScript !== undefined && (!enableOverlay || !overlayScript.trim())) {
    throw new Error('A custom overlay requires a script and either an annotation handler or highlights')
  }

  const initialHighlights = highlights !== undefined ? normalizeHighlights(highlights) : []

  const proxy = await startWorkbenchProxy({
    host,
    publicPort: port,
    targetHost,
    targetPort,
    allowedHosts,
    allowedOrigins,
    overlayScript: enableOverlay ? overlayScript ?? getDefaultOverlay() : undefined,
    highlights: initialHighlights,
    onAnnotate: onAnnotation,
    logError: onError,
  })

  let closing: Promise<void> | undefined
  return {
    port: proxy.port,
    previewUrl: `http://${formatHostForUrl(host)}:${proxy.port}`,
    setHighlights(next: WorkbenchHighlight[]) {
      proxy.setHighlights(normalizeHighlights(next))
    },
    clearHighlights() {
      proxy.setHighlights([])
    },
    getHighlights() {
      return proxy.getHighlights()
    },
    close: () => closing ??= proxy.close(),
  }
}
