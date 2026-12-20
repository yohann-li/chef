import { randomUUID } from 'node:crypto'
import fastifySSE from '@fastify/sse'
import type { FastifyInstance } from 'fastify'

export type ServerEvent =
  | { type: 'chat'; payload: unknown }
  | { type: 'chat:draft'; payload: unknown }

const REPLAY_BUFFER = 500

export function createChefEvents(logError: (scope: string, error: unknown) => void) {
  const epoch = randomUUID()
  const replay: Array<{ seq: number; event: ServerEvent }> = []
  const clients = new Set<{ flush: () => Promise<void>; close: () => void }>()
  let seq = 0

  const eventId = (sequence: number) => `${epoch}:${sequence}`

  function publish(event: ServerEvent) {
    replay.push({ seq: ++seq, event })
    if (replay.length > REPLAY_BUFFER) replay.shift()
    for (const client of clients) void client.flush()
  }

  async function register(app: FastifyInstance) {
    await app.register(fastifySSE, { heartbeatInterval: 15_000 })
    app.addHook('preClose', async () => {
      for (const client of clients) client.close()
    })

    app.get('/api/events', { sse: 'only' }, (_request, reply) => {
      const { sse } = reply
      const cursor = sse.lastEventId
      const sequence = cursor?.slice(epoch.length + 1)
      let sent = seq
      let needsResync = false
      if (cursor) {
        const previous = Number(sequence)
        if (cursor.startsWith(`${epoch}:`) && sequence === String(previous)
          && Number.isSafeInteger(previous) && previous >= 0 && previous <= seq) {
          sent = previous
        } else {
          needsResync = true
        }
      }

      let sending = false
      const client = {
        async flush() {
          if (sending) return
          sending = true
          try {
            while (sse.isConnected && (needsResync || sent < seq)) {
              const next = replay[sent + 1 - (replay[0]?.seq ?? 1)]
              if (needsResync || !next) {
                // A gap calls for a fresh snapshot. Share the replay buffer with slow clients
                // so pending writes stay bounded and new events stay ordered behind replay.
                sent = seq
                needsResync = false
                await sse.send({ id: eventId(sent), event: 'resync', data: {} })
              } else {
                sent = next.seq
                await sse.send({ id: eventId(sent), event: next.event.type, data: next.event.payload })
              }
            }
          } catch (error) {
            if (sse.isConnected) logError('sse-publish', error)
            sse.close()
          } finally {
            sending = false
          }
        },
        close: () => sse.close(),
      }

      reply.header('cache-control', 'no-store').type('text/event-stream; charset=utf-8')
      sse.keepAlive()
      sse.sendHeaders()
      // EventSource should open immediately, even when there is nothing to replay.
      reply.raw.flushHeaders()
      sse.onClose(() => { clients.delete(client) })
      clients.add(client)
      void client.flush()
    })
  }

  return { register, publish }
}
