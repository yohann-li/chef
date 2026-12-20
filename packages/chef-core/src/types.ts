export interface AnnotationBoundingBox {
  x: number
  y: number
  width: number
  height: number
}

export interface WorkbenchAnnotation {
  comment: string
  pageUrl: string
  element?: string
  elementPath?: string
  selectedText?: string
  boundingBox?: AnnotationBoundingBox
  prompt?: string
  metadata?: Record<string, unknown>
}

export interface WorkbenchHighlight {
  /** Stable identifier for this highlight region. */
  id: string
  /** CSS selector targeting the element(s) to highlight on the page. */
  selector: string
  /** Optional short badge label displayed on the highlight box. */
  label?: string
  /** Optional CSS accent color (hex, rgb/rgba, hsl/hsla, or CSS named color). */
  color?: string
  /** Optional pathname or URL filter so this highlight only renders on matching pages. */
  pageUrl?: string
}

export interface WorkbenchOptions {
  /** Port of the existing HTTP dev server. */
  targetPort: number
  /** Hostname or IP of the existing HTTP dev server. Defaults to '127.0.0.1'. */
  targetHost?: string
  /** Address to bind the preview proxy server on. Defaults to '127.0.0.1'. */
  host?: string
  /** Port to bind the preview proxy server on. Defaults to 0 (ephemeral). */
  port?: number
  /** Additional Host header values allowed to access the preview proxy. */
  allowedHosts?: string[]
  /** Additional Origin header values allowed for annotation and WebSocket requests. */
  allowedOrigins?: string[]
  /** Omit for a plain preview. Resolve after accepting the annotation. */
  onAnnotation?: (annotation: WorkbenchAnnotation) => void | Promise<void>
  /** Optional initial page region highlights. Passing an array (even empty) enables the overlay. */
  highlights?: WorkbenchHighlight[]
  /** Optional replacement for the built-in zero-dependency annotation/highlight overlay. */
  overlayScript?: string
  /** Optional error hook for proxy and annotation handler failures. */
  onError?: (scope: string, error: unknown) => void
}

export interface Workbench {
  readonly port: number
  readonly previewUrl: string
  setHighlights(highlights: WorkbenchHighlight[]): void
  clearHighlights(): void
  getHighlights(): WorkbenchHighlight[]
  close(): Promise<void>
}
