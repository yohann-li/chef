import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import fastify from 'fastify'
import serveStatic from '@fastify/static'
import { createWorkbench, type WorkbenchAnnotation } from 'chef-core'
import { createAcpxAgentRuntime, type AcpxAgentRuntime } from './chat/acpx-agent-runtime'
import { AgentChatService, ChatServiceError } from './chat/agent-chat-service'
import { createChefEvents } from './http/chef-events'

export function formatDraftFromAnnotation(annotation: WorkbenchAnnotation): string {
  if (annotation.prompt?.trim()) return annotation.prompt.trim()
  const lines: string[] = []
  if (annotation.element) lines.push(`页面批注：${annotation.element}`)
  lines.push(annotation.comment)
  if (annotation.elementPath) lines.push(`元素：${annotation.elementPath}`)
  if (annotation.selectedText) lines.push(`选中文本：${annotation.selectedText}`)
  if (annotation.pageUrl) lines.push(`页面：${annotation.pageUrl}`)
  return lines.join('\n')
}

export async function startChef(
  directory: string,
  targetPort: number,
  port = 7788,
  dataRoot = join(homedir(), '.chef'),
  runtime?: AcpxAgentRuntime,
) {
  if (
    !directory
    || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535
    || !Number.isInteger(port) || port < 0 || port > 65535
    || (port !== 0 && targetPort === port)
  ) {
    throw new Error('用法：npm start -- <前端项目目录> <开发服务端口> [工作台端口]，端口不能与工作台相同')
  }
  const projectPath = realpathSync.native(directory)
  if (!statSync(projectPath).isDirectory()) throw new Error('项目路径必须是目录')
  const projectId = createHash('sha256').update(projectPath).digest('hex')
  const data = join(dataRoot, projectId)
  const events = createChefEvents(console.error)
  const chat = new AgentChatService(
    join(data, 'chat.json'),
    ({ state }) => events.publish({ type: 'chat', payload: state }),
    runtime ?? createAcpxAgentRuntime({ stateDir: join(data, 'acpx') }),
  )
  const app = fastify({ forceCloseConnections: true })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ChatServiceError) {
      return reply.code(error.statusCode).send({ message: error.message })
    }
    const validationError = error as { validation?: unknown; statusCode?: number; message?: string }
    if (validationError.validation) {
      return reply.code(400).send({ message: validationError.message || '请求参数无效' })
    }
    const status = typeof validationError.statusCode === 'number' && validationError.statusCode >= 400
      ? validationError.statusCode
      : 500
    return reply.code(status).send({ message: validationError.message || '服务器错误' })
  })
  app.addHook('onRequest', async (request, reply) => {
    const host = '127.0.0.1:' + request.socket.localPort
    const { origin, 'sec-fetch-site': site } = request.headers
    if (request.headers.host !== host || (origin && origin !== 'http://' + host)
      || (request.method === 'POST' && (!origin || (site && site !== 'same-origin')))) {
      return reply.code(403).send({ message: '拒绝跨源请求' })
    }
    reply.header('Content-Security-Policy', "frame-ancestors 'none'")
    reply.header('Cache-Control', 'no-store')
  })
  await app.register(serveStatic, { root: join(__dirname, '../dist') })
  await events.register(app)
  const preview = await createWorkbench({
    targetPort,
    onAnnotation: (annotation) => {
      events.publish({ type: 'chat:draft', payload: { prompt: formatDraftFromAnnotation(annotation) } })
    },
  })
  app.addHook('onClose', async () => { await Promise.all([preview.close(), chat.close()]) })
  app.get('/api/workspace', () => ({
    name: basename(projectPath),
    path: projectPath,
    preview: preview.previewUrl,
    chat: chat.get(projectId),
  }))
  app.post<{ Body: { text: string; agent: 'codex' | 'claude' } }>('/api/send', {
    schema: {
      body: {
        type: 'object',
        required: ['text', 'agent'],
        properties: {
          text: { type: 'string', pattern: '\\S' },
          agent: { enum: ['codex', 'claude'] },
        },
      },
    },
  }, async ({ body }, reply) => {
    const { state } = chat.startSend({ projectId, projectPath, agentId: body.agent, text: body.text })
    return reply.code(202).send(state)
  })
  app.post('/api/stop', () => chat.stop(projectId))
  app.post('/api/reset', () => chat.reset(projectId))
  app.post<{ Body: { id: string; option: string } }>('/api/permission', async ({ body }, reply) => {
    if (typeof body?.id !== 'string' || typeof body.option !== 'string') {
      return reply.code(400).send({ message: '无效的权限请求参数' })
    }
    chat.resolvePermission(projectId, 'draft', body.id, body.option)
    return chat.get(projectId)
  })
  try {
    const url = await app.listen({ port, host: '127.0.0.1' })
    return { url, close: () => app.close() }
  } catch (error) {
    await app.close()
    throw error
  }
}

if (require.main === module) {
  const cliPort = process.argv[4] !== undefined ? Number(process.argv[4]) : 7788
  startChef(process.argv[2], Number(process.argv[3]), cliPort).then(({ url, close }) => {
    console.log('Chef · ' + url)
    const shutdown = () => { void close().catch(console.error) }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  }).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
