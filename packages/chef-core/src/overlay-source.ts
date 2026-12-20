import type { AnnotationBoundingBox, WorkbenchAnnotation, WorkbenchHighlight } from './types'

const ROOT_ID = 'chef-workbench-overlay-root'
const ANNOTATE_ENDPOINT = '/__chef/annotate'
const EVENTS_ENDPOINT = '/__chef/events'
const DEFAULT_ACCENT = '#145746'

const STYLES = `
:host {
  all: initial;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 13px;
  line-height: 1.45;
  color: #18201d;
}
.highlights-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 2147482995;
}
.region {
  position: fixed;
  pointer-events: none;
  box-sizing: border-box;
  border: 2px solid var(--chef-accent, #145746);
  border-radius: 4px;
  background: color-mix(in srgb, var(--chef-accent, #145746) 14%, transparent);
}
.region-label {
  position: absolute;
  left: -2px;
  top: -20px;
  background: var(--chef-accent, #145746);
  color: #ffffff;
  font: 600 11px/1.2 system-ui, -apple-system, sans-serif;
  padding: 2px 6px;
  border-radius: 4px 4px 4px 0;
  white-space: nowrap;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.region-label.inside {
  top: 2px;
  left: 2px;
  border-radius: 3px;
}
.toggle {
  position: fixed;
  right: 16px;
  bottom: 16px;
  z-index: 2147483000;
  appearance: none;
  border: 1px solid #cfd8d4;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.96);
  color: #145746;
  padding: 8px 14px;
  font: 600 13px/1 system-ui, -apple-system, sans-serif;
  box-shadow: 0 6px 20px rgba(15, 23, 20, 0.14);
  cursor: pointer;
}
.toggle[hidden] {
  display: none;
}
.toggle:hover {
  background: #eff5f2;
}
.toggle[aria-pressed="true"] {
  background: #145746;
  color: #ffffff;
  border-color: #145746;
}
.highlight {
  position: fixed;
  pointer-events: none;
  z-index: 2147482998;
  border: 2px solid #145746;
  background: rgba(20, 87, 70, 0.12);
  border-radius: 3px;
  box-sizing: border-box;
  display: none;
}
.badge {
  position: fixed;
  pointer-events: none;
  z-index: 2147482999;
  background: #145746;
  color: #ffffff;
  font: 500 11px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
  padding: 3px 6px;
  border-radius: 4px;
  max-width: 320px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: none;
}
.popover {
  position: fixed;
  z-index: 2147483001;
  width: 300px;
  max-width: calc(100vw - 24px);
  background: #ffffff;
  border: 1px solid #d5ddd9;
  border-radius: 10px;
  box-shadow: 0 12px 32px rgba(15, 23, 20, 0.18);
  padding: 12px;
  box-sizing: border-box;
  display: none;
}
.label {
  font-weight: 600;
  color: #145746;
  margin-bottom: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.path {
  font: 11px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: #5b6662;
  margin-bottom: 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
textarea {
  width: 100%;
  min-height: 76px;
  box-sizing: border-box;
  border: 1px solid #cfd8d4;
  border-radius: 6px;
  padding: 8px;
  font: 13px/1.45 system-ui, -apple-system, sans-serif;
  resize: vertical;
  color: #18201d;
  outline: none;
}
textarea:focus {
  border-color: #145746;
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
}
.btn {
  appearance: none;
  border: 1px solid #cfd8d4;
  border-radius: 6px;
  padding: 5px 12px;
  font: 500 12px/1.2 system-ui, -apple-system, sans-serif;
  background: #ffffff;
  color: #18201d;
  cursor: pointer;
}
.btn:hover:not(:disabled) {
  background: #eff5f2;
}
.btn.primary {
  background: #145746;
  border-color: #145746;
  color: #ffffff;
}
.btn.primary:hover:not(:disabled) {
  background: #104639;
}
.btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.toast {
  position: fixed;
  right: 16px;
  bottom: 58px;
  z-index: 2147483002;
  background: rgba(24, 32, 29, 0.94);
  color: #ffffff;
  padding: 6px 12px;
  border-radius: 6px;
  font: 500 12px/1.3 system-ui, -apple-system, sans-serif;
  box-shadow: 0 6px 18px rgba(15, 23, 20, 0.18);
  display: none;
}
`

interface OverlayState {
  annotate?: boolean
  highlights?: WorkbenchHighlight[]
}

function escapeIdent(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value)
  return value.replace(/[^a-zA-Z0-9_-]/g, '\\$&')
}

function getElementSummary(el: Element): string {
  const tag = el.tagName.toLowerCase()
  const id = el.id ? `#${el.id}` : ''
  const rawText = (el.textContent || '').replace(/\s+/g, ' ').trim()
  const snippet = rawText.length > 36 ? `${rawText.slice(0, 36)}…` : rawText
  return snippet ? `<${tag}${id}> "${snippet}"` : `<${tag}${id}>`
}

function getElementPath(el: Element): string {
  const parts: string[] = []
  let current: Element | null = el
  while (current && current.nodeType === Node.ELEMENT_NODE) {
    const tag = current.tagName.toLowerCase()
    if (tag === 'html') break
    if (current.id) {
      const idSelector = `#${escapeIdent(current.id)}`
      if (document.querySelectorAll(idSelector).length === 1) {
        parts.unshift(idSelector)
        break
      }
    }
    let part = tag
    if (typeof current.className === 'string' && current.className.trim()) {
      const classes = current.className.trim().split(/\s+/).slice(0, 2).map(escapeIdent)
      if (classes.length) part += `.${classes.join('.')}`
    }
    const parent: Element | null = current.parentElement
    if (parent && tag !== 'body') {
      const siblings = Array.from(parent.children).filter((child: Element) => child.tagName === current!.tagName)
      if (siblings.length > 1) {
        part += `:nth-of-type(${siblings.indexOf(current) + 1})`
      }
    }
    parts.unshift(part)
    if (tag === 'body') break
    current = parent
  }
  return parts.join(' > ')
}

function getBoundingBox(rect: DOMRect): AnnotationBoundingBox {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  }
}

function matchesPageUrl(filter?: string): boolean {
  if (!filter) return true
  const path = location.pathname
  const pathSearch = path + location.search
  const fullRelative = pathSearch + location.hash
  if (filter === location.href || filter === path || filter === pathSearch || filter === fullRelative) {
    return true
  }
  if (/^https?:\/\//i.test(filter)) {
    try {
      const parsed = new URL(filter)
      if (parsed.pathname !== path) return false
      if (parsed.search && parsed.search !== location.search) return false
      if (parsed.hash && parsed.hash !== location.hash) return false
      return true
    } catch {
      return false
    }
  }
  return false
}

function mount() {
  if (document.getElementById(ROOT_ID) || !document.body) return
  const host = document.createElement('div')
  host.id = ROOT_ID
  const shadow = host.attachShadow({ mode: 'open' })

  const style = document.createElement('style')
  style.textContent = STYLES

  const highlightsLayer = document.createElement('div')
  highlightsLayer.className = 'highlights-layer'

  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'toggle'
  toggle.hidden = true
  toggle.setAttribute('data-chef-toggle', '')
  toggle.setAttribute('aria-label', 'Annotate')
  toggle.setAttribute('aria-pressed', 'false')
  toggle.textContent = 'Annotate'

  const highlight = document.createElement('div')
  highlight.className = 'highlight'

  const badge = document.createElement('div')
  badge.className = 'badge'

  const popover = document.createElement('div')
  popover.className = 'popover'
  popover.setAttribute('role', 'dialog')
  popover.setAttribute('aria-label', 'Add annotation')

  const labelEl = document.createElement('div')
  labelEl.className = 'label'
  const pathEl = document.createElement('div')
  pathEl.className = 'path'

  const textarea = document.createElement('textarea')
  textarea.setAttribute('aria-label', 'Annotation comment')
  textarea.placeholder = 'Describe the change...'

  const actions = document.createElement('div')
  actions.className = 'actions'
  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'btn'
  cancelBtn.textContent = 'Cancel'
  const submitBtn = document.createElement('button')
  submitBtn.type = 'button'
  submitBtn.className = 'btn primary'
  submitBtn.textContent = 'Submit'
  actions.append(cancelBtn, submitBtn)
  popover.append(labelEl, pathEl, textarea, actions)

  const toast = document.createElement('div')
  toast.className = 'toast'
  toast.setAttribute('role', 'status')

  shadow.append(style, highlightsLayer, highlight, badge, popover, toast, toggle)
  document.body.appendChild(host)

  let annotateEnabled = false
  let active = false
  let selectedEl: Element | null = null
  let selectedTextSnapshot: string | undefined
  let sending = false
  let toastTimer: number | undefined

  let activeHighlights: WorkbenchHighlight[] = []
  let renderRaf: number | undefined
  let mutationObserver: MutationObserver | undefined
  let eventSource: EventSource | undefined

  function showToast(message: string) {
    toast.textContent = message
    toast.style.display = 'block'
    if (toastTimer !== undefined) window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => {
      toast.style.display = 'none'
      toastTimer = undefined
    }, 2400)
  }

  function isOverlayTarget(target: EventTarget | null): boolean {
    if (!target || !(target instanceof Node)) return false
    return target === host || host.contains(target) || shadow.contains(target)
  }

  function renderHighlights() {
    renderRaf = undefined
    highlightsLayer.textContent = ''
    if (!activeHighlights.length) return

    for (const item of activeHighlights) {
      if (!matchesPageUrl(item.pageUrl)) continue
      let targets: NodeListOf<Element>
      try {
        targets = document.querySelectorAll(item.selector)
      } catch {
        continue
      }
      const accent = item.color || DEFAULT_ACCENT
      for (const el of targets) {
        if (isOverlayTarget(el)) continue
        const rect = el.getBoundingClientRect()
        if (rect.width === 0 && rect.height === 0) continue

        const box = document.createElement('div')
        box.className = 'region'
        box.setAttribute('data-chef-highlight-id', item.id)
        box.style.setProperty('--chef-accent', accent)
        box.style.left = `${rect.left}px`
        box.style.top = `${rect.top}px`
        box.style.width = `${rect.width}px`
        box.style.height = `${rect.height}px`

        if (item.label) {
          const regionLabel = document.createElement('span')
          regionLabel.className = rect.top < 22 ? 'region-label inside' : 'region-label'
          regionLabel.setAttribute('data-chef-highlight-label', item.label)
          regionLabel.textContent = item.label
          box.appendChild(regionLabel)
        }
        highlightsLayer.appendChild(box)
      }
    }
  }

  function scheduleRender() {
    if (renderRaf !== undefined) return
    renderRaf = window.requestAnimationFrame(renderHighlights)
  }

  function syncObserver() {
    if (activeHighlights.length > 0) {
      if (!mutationObserver && document.body) {
        mutationObserver = new MutationObserver(() => scheduleRender())
        mutationObserver.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden'],
        })
      }
    } else if (mutationObserver) {
      mutationObserver.disconnect()
      mutationObserver = undefined
    }
  }

  function applyState(state: OverlayState) {
    annotateEnabled = Boolean(state.annotate)
    toggle.hidden = !annotateEnabled
    if (!annotateEnabled && active) setActive(false)
    activeHighlights = Array.isArray(state.highlights) ? state.highlights : []
    syncObserver()
    scheduleRender()
  }

  function connectEvents() {
    if (eventSource) return
    eventSource = new EventSource(EVENTS_ENDPOINT)
    eventSource.addEventListener('state', (event) => {
      try {
        applyState(JSON.parse((event as MessageEvent<string>).data) as OverlayState)
      } catch {
        // Ignore malformed state payloads.
      }
    })
  }

  function disconnectEvents() {
    if (!eventSource) return
    eventSource.close()
    eventSource = undefined
  }

  function positionHighlight(el: Element) {
    const rect = el.getBoundingClientRect()
    highlight.style.display = 'block'
    highlight.style.left = `${rect.left}px`
    highlight.style.top = `${rect.top}px`
    highlight.style.width = `${rect.width}px`
    highlight.style.height = `${rect.height}px`

    badge.textContent = getElementSummary(el)
    badge.style.display = 'block'
    const top = rect.top >= 24 ? rect.top - 22 : Math.min(window.innerHeight - 24, rect.bottom + 4)
    const left = Math.max(4, Math.min(window.innerWidth - 200, rect.left))
    badge.style.left = `${left}px`
    badge.style.top = `${top}px`
  }

  function hideHighlight() {
    highlight.style.display = 'none'
    badge.style.display = 'none'
  }

  function closePopover() {
    selectedEl = null
    selectedTextSnapshot = undefined
    popover.style.display = 'none'
    textarea.value = ''
    submitBtn.disabled = false
    if (!active) hideHighlight()
  }

  function setActive(next: boolean) {
    active = next
    toggle.setAttribute('aria-pressed', next ? 'true' : 'false')
    toggle.textContent = next ? 'Done' : 'Annotate'
    if (!next) {
      closePopover()
      hideHighlight()
    }
  }

  function openPopover(el: Element) {
    selectedEl = el
    selectedTextSnapshot = window.getSelection()?.toString().trim() || undefined
    positionHighlight(el)
    labelEl.textContent = getElementSummary(el)
    pathEl.textContent = getElementPath(el)
    popover.style.display = 'block'

    const rect = el.getBoundingClientRect()
    const popRect = popover.getBoundingClientRect()
    const margin = 12
    let top = rect.bottom + 8
    if (top + popRect.height > window.innerHeight - margin) {
      top = Math.max(margin, rect.top - popRect.height - 8)
    }
    let left = rect.left
    if (left + popRect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - popRect.width - margin)
    }
    popover.style.top = `${Math.max(margin, top)}px`
    popover.style.left = `${Math.max(margin, left)}px`
    textarea.focus()
  }

  async function submitAnnotation() {
    if (sending || !selectedEl) return
    const comment = textarea.value.trim()
    if (!comment) {
      textarea.focus()
      return
    }
    const payload: WorkbenchAnnotation = {
      comment,
      pageUrl: location.href,
      element: getElementSummary(selectedEl),
      elementPath: getElementPath(selectedEl),
      boundingBox: getBoundingBox(selectedEl.getBoundingClientRect()),
      ...(selectedTextSnapshot ? { selectedText: selectedTextSnapshot } : {}),
    }
    sending = true
    submitBtn.disabled = true
    try {
      const response = await fetch(ANNOTATE_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (response.ok) {
        setActive(false)
        showToast('Annotation sent')
      } else {
        showToast('Failed to send annotation')
      }
    } catch {
      showToast('Preview server unreachable')
    } finally {
      sending = false
      submitBtn.disabled = false
    }
  }

  toggle.addEventListener('click', (event) => {
    event.stopPropagation()
    if (!annotateEnabled) return
    setActive(!active)
  })

  cancelBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    closePopover()
  })

  submitBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    void submitAnnotation()
  })

  textarea.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      void submitAnnotation()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closePopover()
    }
  })

  document.addEventListener('pointermove', (event) => {
    if (!active || selectedEl) return
    if (isOverlayTarget(event.target)) {
      hideHighlight()
      return
    }
    const target = event.target
    if (target instanceof Element) positionHighlight(target)
  }, true)

  document.addEventListener('click', (event) => {
    if (!active || isOverlayTarget(event.target)) return
    const target = event.target
    if (!(target instanceof Element)) return
    event.preventDefault()
    event.stopPropagation()
    openPopover(target)
  }, true)

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    if (selectedEl) {
      closePopover()
    } else if (active) {
      setActive(false)
    }
  }, true)

  const scheduleIfHighlighted = () => {
    if (activeHighlights.length > 0) scheduleRender()
  }
  window.addEventListener('scroll', scheduleIfHighlighted, { capture: true, passive: true })
  window.addEventListener('resize', scheduleIfHighlighted, { passive: true })
  window.addEventListener('popstate', scheduleIfHighlighted)
  window.addEventListener('hashchange', scheduleIfHighlighted)
  window.addEventListener('pagehide', disconnectEvents)
  window.addEventListener('pageshow', (event) => {
    if ((event as PageTransitionEvent).persisted) connectEvents()
  })

  connectEvents()
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mount, { once: true })
} else {
  mount()
}
