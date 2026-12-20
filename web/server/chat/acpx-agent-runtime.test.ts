import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createAcpxAgentRuntime, type AcpxSessionBinding } from './acpx-agent-runtime'
import { AgentChatService, type ChatState } from './agent-chat-service'

// This is a separate ACP child process. The tests use acpx's real transport,
// file session store, model controls, permission decisions and cancellation.
const agentSource = String.raw`
const readline = require('node:readline')
const fs = require('node:fs')
const trace = process.argv[2]
const sessionId = 'backend-session'
const privateId = 'native-session'
const stream = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const update = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } })
const models = {
  currentModelId: 'default',
  availableModels: [{ modelId: 'default', name: 'Default test model' }, { modelId: 'extra', name: 'Extra test model' }],
}
let activePrompt
let pendingPermission

stream.on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line)
  if (method) fs.appendFileSync(trace, JSON.stringify({ method, params, cwd: process.cwd() }) + '\n')
  const reply = (result) => send({ id, result })
  if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } })
  if (method === 'session/new') reply({ sessionId, models, _meta: { agentSessionId: privateId } })
  if (method === 'session/load') {
    if (params.sessionId === 'unavailable-session') {
      send({ id, error: { code: -32602, message: 'Session not found' } })
      return
    }
    update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Replay' } })
    reply({ models, _meta: { agentSessionId: privateId } })
  }
  if (method === 'session/set_mode' || method === 'session/set_model') reply({})
  if (method === 'session/prompt') {
    activePrompt = { id, sessionId: params.sessionId }
    const prompt = params.prompt[0].text
    if (prompt === 'approve' || prompt === 'wait') {
      pendingPermission = 'permission-' + id
      update(params.sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Write registration', kind: 'edit', status: 'pending' })
      send({ id: pendingPermission, method: 'session/request_permission', params: {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 't1', title: 'Write registration', kind: 'edit' },
        options: [
          { optionId: 'yes', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'no', name: 'Reject once', kind: 'reject_once' },
        ],
      } })
    } else {
      update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } })
      update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' world' } })
      reply({ stopReason: 'end_turn' })
      activePrompt = undefined
    }
  }
  if (activePrompt && id && id === pendingPermission) {
    fs.appendFileSync(trace, JSON.stringify({ method: 'permission-result', result }) + '\n')
    const text = result?.outcome?.optionId === 'yes' ? 'Approved' : 'Denied'
    update(activePrompt.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    send({ id: activePrompt.id, result: { stopReason: 'end_turn' } })
    activePrompt = undefined
  }
  if (method === 'session/cancel' && activePrompt) {
    send({ id: activePrompt.id, result: { stopReason: 'cancelled' } })
    activePrompt = undefined
  }
  if (method === 'session/close') reply({})
})
`

async function setup(seed?: Array<ChatState & { acpxSession?: AcpxSessionBinding }>) {
  const dir = await mkdtemp(join(tmpdir(), 'viewer-acpx-'))
  const launch = join(dir, 'agent.cjs')
  const trace = join(dir, 'trace.jsonl')
  const chats = join(dir, 'chats.json')
  const stateDir = join(dir, 'acpx')
  await writeFile(launch, agentSource)
  if (seed) await writeFile(chats, JSON.stringify(seed))
  const services: AgentChatService[] = []
  const published: ChatState[] = []

  const createService = () => {
    const runtime = createAcpxAgentRuntime({ stateDir }, {
      commandForAgent: () => [process.execPath, launch, trace],
      loadAcpx: () => import('acpx/runtime'),
    })
    const service = new AgentChatService(chats, ({ state }) => published.push(state), runtime)
    services.push(service)
    return service
  }
  return {
    service: createService(), dir, published, createService,
    trace: async () => (await readFile(trace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)),
    chats: async () => JSON.parse(await readFile(chats, 'utf8')),
    cleanup: async () => {
      await Promise.all(services.map((service) => service.close()))
      await rm(dir, { recursive: true, force: true })
    },
  }
}

const conversation = { projectId: 'project', conversationId: 'conversation', agentId: 'codex' } as const

describe('acpx execution', () => {
  it('streams and combines assistant deltas, selects the model and reloads the ACP binding', async () => {
    const fixture = await setup()
    try {
      const first = await fixture.service.send({ ...conversation, projectPath: fixture.dir, model: 'extra', text: 'first' })
      expect(first.threadId).toBe('native-session')
      expect(first.messages.map(({ text }) => text)).toEqual(['first', 'Hello world'])
      expect(fixture.published.some(({ messages }) => messages.some(({ text }) => text === 'Hello'))).toBe(true)
      const [record] = await fixture.chats()
      expect(record.acpxSession).toMatchObject({ backendSessionId: 'backend-session' })

      await fixture.service.close()
      const restarted = fixture.createService()
      const second = await restarted.send({ ...conversation, projectPath: fixture.dir, text: 'second' })
      expect(second.messages.map(({ text }) => text)).toEqual(['first', 'Hello world', 'second', 'Hello world'])
      expect(await fixture.trace()).toEqual(expect.arrayContaining([
        expect.objectContaining({ method: 'session/set_model', params: expect.objectContaining({ modelId: 'extra' }) }),
        expect.objectContaining({ method: 'session/load', params: expect.objectContaining({ sessionId: 'backend-session' }) }),
      ]))
    } finally {
      await fixture.cleanup()
    }
  }, 60_000)

  it('starts a new ACP session and keeps the transcript when no binding exists', async () => {
    const fixture = await setup([{
      ...conversation,
      threadId: 'unavailable-session', running: false, revision: 0,
      messages: [{ id: 'old', role: 'assistant', text: 'Existing reply', createdAt: new Date().toISOString() }],
    }])
    try {
      const result = await fixture.service.send({ ...conversation, projectPath: fixture.dir, text: 'next' })
      expect(result.threadId).toBe('native-session')
      expect(result.messages.map(({ text }) => text)).toEqual(['Existing reply', 'next', 'Hello world'])
      expect((await fixture.trace()).map(({ method }) => method)).not.toContain('session/load')
    } finally {
      await fixture.cleanup()
    }
  }, 60_000)

  it('keeps the transcript when a saved ACP binding cannot be loaded', async () => {
    const fixture = await setup([{
      ...conversation,
      threadId: 'existing-thread', running: false, revision: 0,
      acpxSession: { sessionKey: 'existing-binding', backendSessionId: 'unavailable-session' },
      messages: [{ id: 'old', role: 'assistant', text: 'Existing reply', createdAt: new Date().toISOString() }],
    }])
    try {
      const result = await fixture.service.send({ ...conversation, projectPath: fixture.dir, text: 'next' })
      expect(result.threadId).toBe('native-session')
      expect(result.messages.map(({ text }) => text)).toEqual(['Existing reply', 'next', expect.stringContaining('原 Agent 会话无法恢复'), 'Hello world'])
      const trace = await fixture.trace()
      expect(trace).toContainEqual(expect.objectContaining({ method: 'session/load', params: expect.objectContaining({ sessionId: 'unavailable-session' }) }))
      expect(trace.filter(({ method }) => method === 'session/prompt')).toHaveLength(1)
    } finally {
      await fixture.cleanup()
    }
  }, 60_000)

  it('offers only one-time options, accepts one exact answer', async () => {
    const fixture = await setup()
    try {
      const chat = fixture.service.send({ ...conversation, projectPath: fixture.dir, text: 'approve' })
      await vi.waitFor(() => expect(fixture.service.get('project', 'conversation').permissions).toHaveLength(1), { timeout: 10_000 })
      const permission = fixture.service.get('project', 'conversation').permissions![0]
      expect(permission.title).toBe('Write registration')
      expect(permission.options.map(({ id }) => id)).toEqual(['yes', 'no'])
      expect((await fixture.chats())[0]).not.toHaveProperty('permissions')
      expect(fixture.createService().get('project', 'conversation').permissions).toBeUndefined()
      expect(() => fixture.service.resolvePermission('project', 'wrong', permission.id, 'yes')).toThrow('已失效')
      expect(() => fixture.service.resolvePermission('project', 'conversation', permission.id, 'always')).toThrow('无效')
      fixture.service.resolvePermission('project', 'conversation', permission.id, 'yes')
      expect(() => fixture.service.resolvePermission('project', 'conversation', permission.id, 'yes')).toThrow('已失效')
      expect((await chat).messages.at(-1)?.text).toBe('Approved')
      expect((await fixture.trace()).filter(({ method }) => method === 'permission-result').map(({ result }) => result.outcome.optionId)).toEqual(['yes'])
    } finally {
      await fixture.cleanup()
    }
  }, 60_000)

  it('invalidates pending permissions when the user stops chat', async () => {
    const fixture = await setup()
    try {
      const chat = fixture.service.send({ ...conversation, projectPath: fixture.dir, text: 'wait' })
      await vi.waitFor(() => expect(fixture.service.get('project', 'conversation').permissions).toHaveLength(1), { timeout: 10_000 })
      const chatApproval = fixture.service.get('project', 'conversation').permissions![0]
      fixture.service.stop('project', 'conversation')
      expect(() => fixture.service.resolvePermission('project', 'conversation', chatApproval.id, 'yes')).toThrow('已失效')
      const stopped = await chat
      expect(stopped.running).toBe(false)
      expect(stopped.permissions).toBeUndefined()
      expect(stopped.messages.some(({ text }) => text === 'Approved')).toBe(false)
    } finally {
      await fixture.cleanup()
    }
  }, 60_000)
})
