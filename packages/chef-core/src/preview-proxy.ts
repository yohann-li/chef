import type { Socket } from 'node:net'
import { createProxyServer, type ProxyServerOptions } from 'httpxy'

export function createPreviewProxy(options: ProxyServerOptions = {}) {
  const proxy = createProxyServer({ ws: true, agent: false, ...options })
  proxy.on('proxyReqWs', (upstreamRequest, _request, client) => {
    let upstreamSocket: Socket | undefined
    upstreamRequest.once('upgrade', (_response, socket) => {
      upstreamSocket = socket
      if (client.destroyed) socket.destroy()
    })
    // A destroyed client may never send the FIN that stream piping relies on.
    client.once('close', () => {
      if (upstreamSocket) upstreamSocket.destroy()
      else upstreamRequest.destroy()
    })
  })
  return proxy
}
