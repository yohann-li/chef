import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AcpxAgentRuntime } from './acpx-agent-runtime'
import { AgentChatService, ChatServiceError, type ChatState } from './agent-chat-service'

function stubRuntime(run = vi.fn<AcpxAgentRuntime['run']>()): AcpxAgentRuntime {
  return { run, release: vi.fn(), close: vi.fn() }
}

function service(seed?: ChatState[], runtime = stubRuntime()) {
  const storagePath = join(mkdtempSync(join(tmpdir(), 'viewer-chats-')), 'chats.json')
  if (seed) writeFileSync(storagePath, JSON.stringify(seed), 'utf8')
  const published: ChatState[] = []
  const instance = new AgentChatService(storagePath, (event) => published.push(event.state), runtime)
  return { instance, published }
}

it('forwards structured text as one chat prompt', async () => {
  const run = vi.fn<AcpxAgentRuntime['run']>()
  const { instance } = service(undefined, stubRuntime(run))
  const text = 'steps:\n  - review\n  - summarize'
  await instance.send({ projectId: 'p', projectPath: process.cwd(), agentId: 'codex', text })
  expect(run).toHaveBeenCalledTimes(1)
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ prompt: text }))
})

it('expires a pending permission and denies the request after two minutes', async () => {
  const storagePath = join(mkdtempSync(join(tmpdir(), 'viewer-chats-')), 'chats.json')
  let selected: string | undefined = 'unresolved'
  const run = vi.fn<AcpxAgentRuntime['run']>(async ({ onPermission }) => {
    selected = await onPermission?.({ id: 'expiring', title: 'Write', options: [{ id: 'yes', label: 'Allow once' }] }, new AbortController().signal)
  })
  const instance = new AgentChatService(storagePath, () => {}, stubRuntime(run))
  vi.useFakeTimers()
  try {
    const send = instance.send({ projectId: 'p', conversationId: 'c', projectPath: process.cwd(), agentId: 'codex', text: 'write' })
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.get('p', 'c').permissions).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect((await send).permissions).toBeUndefined()
    expect(selected).toBeUndefined()
    expect(() => instance.resolvePermission('p', 'c', 'expiring', 'yes')).toThrow('已失效')
  } finally {
    vi.useRealTimers()
  }
})

/**
 * Clients converge on the highest revision they've seen rather than on
 * arrival order, so any path that hands back a state which is newer than the
 * one a client already holds has to carry a higher number — otherwise the
 * client silently drops it as a straggler and the UI stops updating.
 */
describe('AgentChatService revision', () => {
  it('starts at 0 and rises with every published change', () => {
    const { instance, published } = service()
    expect(instance.get('p', 'c').revision).toBe(0)
    instance.reset('p', 'codex', 'c')
    expect(published.at(-1)!.revision).toBe(1)
    instance.reset('p', 'codex', 'c')
    expect(published.at(-1)!.revision).toBe(2)
  })

  it('carries the revision forward across reset instead of restarting at 0', () => {
    const { instance } = service()
    instance.reset('p', 'codex', 'c')
    const before = instance.get('p', 'c').revision
    const after = instance.reset('p', 'claude', 'c').revision
    expect(after).toBeGreaterThan(before)
  })

  it('publishes the revision alongside the state, not only on the return value', () => {
    const { instance, published } = service()
    instance.reset('p', 'codex', 'c')
    expect(published.at(-1)!.revision).toBe(instance.get('p', 'c').revision)
  })

  it('round-trips the revision through persist and restore', () => {
    const storagePath = join(mkdtempSync(join(tmpdir(), 'viewer-chats-')), 'chats.json')
    const first = new AgentChatService(storagePath, () => {}, stubRuntime())
    first.reset('p', 'codex', 'c')
    first.reset('p', 'codex', 'c')
    const persisted = first.get('p', 'c').revision

    const second = new AgentChatService(storagePath, () => {}, stubRuntime())
    expect(second.get('p', 'c').revision).toBe(persisted)
  })
})

describe('in-flight send deduplication', () => {
  function runningCodex() {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const runner = vi.fn<AcpxAgentRuntime['run']>(async ({ onOutput }) => {
      await gate
      onOutput('assistant', '完成')
    })
    return { release, runner }
  }

  it('joins an identical retry to the active turn without running or persisting it twice', async () => {
    const { release, runner } = runningCodex()
    const { instance } = service(undefined, stubRuntime(runner))
    const first = instance.send({
      projectId: 'p', projectPath: process.cwd(), conversationId: 'c', agentId: 'codex', text: '加操作人筛选项',
    })
    const retry = instance.send({
      projectId: 'p', projectPath: process.cwd(), conversationId: 'c', agentId: 'codex', text: ' 加操作人筛选项 ',
    })

    await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce())
    expect(instance.get('p', 'c').messages.filter((item) => item.role === 'user')).toHaveLength(1)
    release()
    const [firstResult, retryResult] = await Promise.all([first, retry])

    expect(firstResult.running).toBe(false)
    expect(retryResult.messages).toEqual(firstResult.messages)
  })

  it('still rejects different work while a turn is active', async () => {
    const { release, runner } = runningCodex()
    const { instance } = service(undefined, stubRuntime(runner))
    const first = instance.send({
      projectId: 'p', projectPath: process.cwd(), conversationId: 'c', agentId: 'codex', text: '第一条',
    })

    await expect(instance.send({
      projectId: 'p', projectPath: process.cwd(), conversationId: 'c', agentId: 'codex', text: '另一条',
    })).rejects.toThrow('Agent 正在处理上一条消息')
    release()
    await first
  })
})

describe('non-blocking startSend, error codes, and atomic coalesced persistence', () => {
  it('returns immediately from startSend and exposes structured ChatServiceError status codes', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const runner = vi.fn<AcpxAgentRuntime['run']>(async ({ onOutput }) => {
      onOutput('assistant', 'chunk-1', 'm1')
      onOutput('assistant', 'chunk-2', 'm1')
      await gate
    })
    const storageDir = mkdtempSync(join(tmpdir(), 'viewer-chats-'))
    const storagePath = join(storageDir, 'chats.json')
    const instance = new AgentChatService(storagePath, () => {}, stubRuntime(runner))

    try {
      instance.startSend({ projectId: 'p', projectPath: process.cwd(), agentId: 'codex', text: '   ' })
      expect.unreachable('empty text should throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ChatServiceError)
      expect((error as ChatServiceError).statusCode).toBe(400)
    }

    const { state, done } = instance.startSend({ projectId: 'p', projectPath: process.cwd(), agentId: 'codex', text: 'go' })
    expect(state.running).toBe(true)
    expect(state.messages[0]).toMatchObject({ role: 'user', text: 'go' })

    try {
      instance.reset('p')
      expect.unreachable('reset while running should throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ChatServiceError)
      expect((error as ChatServiceError).statusCode).toBe(409)
    }

    release()
    const finalState = await done
    expect(finalState.running).toBe(false)
    expect(finalState.messages.at(-1)?.text).toBe('chunk-1chunk-2')
    expect(readdirSync(storageDir).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })
})
