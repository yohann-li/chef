import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AcpxAgentRuntime, AcpxRun, AcpxSessionBinding, AgentPermission } from './acpx-agent-runtime'
export type ChatAgentId = 'codex' | 'claude'

export class ChatServiceError extends Error {
  constructor(message: string, public readonly statusCode: 400 | 409) {
    super(message)
    this.name = 'ChatServiceError'
  }
}

export type ChatMessage = {
  id: string
  role: 'user' | 'assistant' | 'activity' | 'error'
  text: string
  createdAt: string
}

export type ChatState = {
  projectId: string
  conversationId: string
  agentId: ChatAgentId
  threadId: string | null
  running: boolean
  messages: ChatMessage[]
  permissions?: AgentPermission[]
  /** Monotonic per conversation so HTTP replies and SSE events can converge. */
  revision: number
}

type InternalState = Omit<ChatState, 'permissions'> & {
  acpxSession?: AcpxSessionBinding
  pendingPermissions?: Map<string, PendingPermission>
  abortController: AbortController | null
  activeRequestKey: string | null
  activeSend: Promise<ChatState> | null
}
type PendingPermission = {
  permission: AgentPermission
  resolve: (optionId?: string) => void
}
type ChatEvent = { projectId: string; state: ChatState }

const PERSIST_DEBOUNCE_MS = 250

const cloneState = (state: ChatState): ChatState => ({
  ...state,
  messages: state.messages.map((item) => ({ ...item })),
  ...(state.permissions && { permissions: state.permissions.map(clonePermission) }),
})

const clonePermission = (permission: AgentPermission) => ({ ...permission, options: permission.options.map((option) => ({ ...option })) })

const snapshot = ({ abortController: _abortController, activeRequestKey: _activeRequestKey, activeSend: _activeSend, pendingPermissions: _pendingPermissions, acpxSession: _acpxSession, ...state }: InternalState): ChatState => state

const clone = (state: InternalState): ChatState => cloneState({
  ...snapshot(state),
  ...(state.pendingPermissions?.size && { permissions: [...state.pendingPermissions.values()].map(({ permission }) => permission) }),
})

const message = (role: ChatMessage['role'], text: string): ChatMessage => ({
  id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
  role,
  text,
  createdAt: new Date().toISOString(),
})

export class AgentChatService {
  private readonly states = new Map<string, InternalState>()
  private readonly shutdown = new AbortController()
  private persistTimer: NodeJS.Timeout | undefined
  private persistCounter = 0

  constructor(
    private readonly storagePath: string,
    private readonly publish: (event: ChatEvent) => void,
    private readonly runtime: AcpxAgentRuntime,
  ) {
    this.restore()
  }

  async close() {
    this.shutdown.abort(new Error('Agent 执行服务已关闭'))
    for (const state of this.states.values()) state.abortController?.abort(this.shutdown.signal.reason)
    await this.runtime.close()
    await Promise.allSettled([...this.states.values()].map((state) => state.activeSend))
    this.flushPersist()
  }

  get(projectId: string, conversationId = 'draft'): ChatState {
    return clone(this.ensure(projectId, conversationId))
  }

  reset(projectId: string, agentId: ChatAgentId = 'codex', conversationId = 'draft') {
    const current = this.ensure(projectId, conversationId)
    if (current.running || current.pendingPermissions?.size) {
      throw new ChatServiceError('请等待当前操作完成后再新建对话', 409)
    }
    this.releaseSession(current)
    const next: InternalState = { projectId, conversationId, agentId, threadId: null, running: false, messages: [], revision: current.revision, abortController: null, activeRequestKey: null, activeSend: null }
    this.states.set(this.key(projectId, conversationId), next)
    this.emit(next)
    return clone(next)
  }

  stop(projectId: string, conversationId = 'draft') {
    const state = this.ensure(projectId, conversationId)
    if (!state.running || !state.abortController) return clone(state)
    if (!state.abortController.signal.aborted) {
      state.abortController.abort(new Error('用户停止了当前会话'))
      state.messages.push(message('activity', '已请求停止当前会话…'))
      this.emit(state)
    }
    return clone(state)
  }

  resolvePermission(projectId: string, conversationId: string, permissionId: string, optionId: string) {
    const pending = this.states.get(this.key(projectId, conversationId))?.pendingPermissions?.get(permissionId)
    if (!pending) throw new ChatServiceError('权限请求已失效', 400)
    if (!pending.permission.options.some(({ id }) => id === optionId)) {
      throw new ChatServiceError('无效的权限选项', 400)
    }
    pending.resolve(optionId)
  }

  startSend(input: {
    projectId: string
    projectPath: string
    conversationId?: string
    agentId: ChatAgentId
    text: string
    model?: string
  }): { state: ChatState; done: Promise<ChatState> } {
    this.shutdown.signal.throwIfAborted()
    const text = input.text.trim()
    if (!text) throw new ChatServiceError('请输入要构建的功能或想法', 400)
    const state = this.ensure(input.projectId, input.conversationId ?? 'draft')
    const requestKey = JSON.stringify([input.agentId, input.model?.trim() || '', text])
    if (state.running) {
      if (state.activeRequestKey === requestKey && state.activeSend) {
        return { state: clone(state), done: state.activeSend.then(cloneState) }
      }
      throw new ChatServiceError('Agent 正在处理上一条消息', 409)
    }
    if (state.agentId !== input.agentId && state.messages.length) {
      throw new ChatServiceError('当前对话已绑定 Agent，请新建对话后再切换', 409)
    }
    state.agentId = input.agentId
    state.messages.push(message('user', text))
    const abortController = new AbortController()
    state.abortController = abortController
    state.running = true
    this.emit(state)

    const activeSend = (async () => {
      try {
        const model = input.model?.trim() || undefined
        await this.runAcpxChat(state, input.projectPath, text, abortController.signal, model)
      } catch (error) {
        if (!abortController.signal.aborted) state.messages.push(message('error', error instanceof Error ? error.message : String(error)))
      } finally {
        if (state.abortController === abortController) state.abortController = null
        state.running = false
        this.emit(state)
      }
      return clone(state)
    })()

    state.activeRequestKey = requestKey
    state.activeSend = activeSend
    const done = activeSend.finally(() => {
      if (state.activeSend === activeSend) {
        state.activeRequestKey = null
        state.activeSend = null
      }
    }).then(cloneState)
    done.catch(() => {})

    return { state: clone(state), done }
  }

  async send(input: {
    projectId: string
    projectPath: string
    conversationId?: string
    agentId: ChatAgentId
    text: string
    model?: string
  }) {
    return this.startSend(input).done
  }

  private requestPermission(state: InternalState, permission: AgentPermission, ...signals: AbortSignal[]) {
    if (!permission.options.length || signals.some((signal) => signal.aborted)) return Promise.resolve(undefined)
    return new Promise<string | undefined>((resolve) => {
      const pending = state.pendingPermissions ??= new Map()
      const settle = (optionId?: string) => {
        if (!pending.delete(permission.id)) return
        clearTimeout(timeout)
        for (const signal of signals) signal.removeEventListener('abort', cancel)
        resolve(optionId)
        this.emit(state)
      }
      const cancel = () => settle()
      const timeout = setTimeout(cancel, 2 * 60_000)
      timeout.unref()
      pending.set(permission.id, { permission, resolve: settle })
      for (const signal of signals) signal.addEventListener('abort', cancel, { once: true })
      this.emit(state)
    })
  }

  private runAcpxChat(state: InternalState, cwd: string, prompt: string, signal: AbortSignal, model?: string) {
    const streamed = new Map<string, ChatMessage>()
    const onOutput: AcpxRun['onOutput'] = (role, text, key) => {
      let item = key ? streamed.get(key) : undefined
      if (item) item.text += text
      else {
        item = message(role, text)
        state.messages.push(item)
        if (key) streamed.set(key, item)
      }
      this.emit(state, { immediate: false })
    }
    return this.runtime.run({
      agentId: state.agentId, cwd, prompt, signal, model,
      session: state.acpxSession,
      onSession: (session, threadId) => {
        if (state.threadId === threadId && state.acpxSession?.sessionKey === session.sessionKey && state.acpxSession?.backendSessionId === session.backendSessionId) return
        state.threadId = threadId
        state.acpxSession = session
        this.emit(state)
      },
      onResumeUnavailable: () => {
        this.releaseSession(state)
        state.acpxSession = undefined
        state.threadId = null
        state.messages.push(message('activity', '原 Agent 会话无法恢复，已保留历史消息并开始新会话。'))
        this.emit(state)
      },
      onPermission: (permission, requestSignal) => this.requestPermission(state, permission, signal, requestSignal),
      onOutput,
    })
  }

  private releaseSession(state: InternalState) {
    if (state.acpxSession) {
      void this.runtime.release(state.agentId, state.acpxSession).catch((error) => console.warn('无法关闭 ACP 会话', error))
    }
  }

  private key(projectId: string, conversationId: string) {
    return `${projectId}::${conversationId}`
  }

  private ensure(projectId: string, conversationId: string) {
    const key = this.key(projectId, conversationId)
    let state = this.states.get(key)
    if (!state) {
      state = { projectId, conversationId, agentId: 'codex', threadId: null, running: false, messages: [], revision: 0, abortController: null, activeRequestKey: null, activeSend: null }
      this.states.set(key, state)
    }
    return state
  }

  private emit(state: InternalState, options: { immediate?: boolean } = {}) {
    state.revision += 1
    if (options.immediate === false) {
      this.schedulePersist()
    } else {
      this.flushPersist()
    }
    this.publish({ projectId: state.projectId, state: clone(state) })
  }

  private schedulePersist() {
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined
      this.persistNow()
    }, PERSIST_DEBOUNCE_MS)
    this.persistTimer.unref()
  }

  private flushPersist() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    this.persistNow()
  }

  private restore() {
    if (!existsSync(this.storagePath)) return
    try {
      const values = JSON.parse(readFileSync(this.storagePath, 'utf8')) as (ChatState & { acpxSession?: AcpxSessionBinding })[]
      for (const { permissions: _permissions, ...value } of values) {
        this.states.set(this.key(value.projectId, value.conversationId), { ...value, running: false, abortController: null, activeRequestKey: null, activeSend: null })
      }
    } catch (error) {
      console.warn('无法恢复 Chef 对话记录', error)
    }
  }

  private persistNow() {
    mkdirSync(dirname(this.storagePath), { recursive: true })
    const values = [...this.states.values()].map((state) => ({ ...snapshot(state), acpxSession: state.acpxSession }))
    const content = `${JSON.stringify(values, null, 2)}\n`
    const tempPath = `${this.storagePath}.${process.pid}.${++this.persistCounter}.tmp`
    try {
      writeFileSync(tempPath, content, 'utf8')
      renameSync(tempPath, this.storagePath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'EPERM' || code === 'EBUSY') {
        writeFileSync(this.storagePath, content, 'utf8')
      } else {
        throw error
      }
    } finally {
      if (existsSync(tempPath)) {
        try { unlinkSync(tempPath) } catch {}
      }
    }
  }
}
