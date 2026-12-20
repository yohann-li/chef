import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AcpxRuntime } from 'acpx/dist/runtime.js'
import type { ChatAgentId } from './agent-chat-service'

type AcpxModule = typeof import('acpx/dist/runtime.js')

// TypeScript's CommonJS emit rewrites a regular import() to require(). Keep
// Node's ESM loader for this ESM-only dependency without changing the host.
const nativeImport = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<AcpxModule>
const importAcpx = () => nativeImport(pathToFileURL(require.resolve('acpx/runtime')).href)

const adapterPackages = {
  codex: '@agentclientprotocol/codex-acp',
  claude: '@agentclientprotocol/claude-agent-acp',
}

function adapterInfo(agentId: ChatAgentId) {
  const packageName = adapterPackages[agentId]
  const manifestPath = require.resolve(`${packageName}/package.json`)
  const manifest = require(manifestPath) as { version: string; bin: Record<string, string> }
  const entry = resolve(dirname(manifestPath), manifest.bin[agentId === 'codex' ? 'codex-acp' : 'claude-agent-acp'])
  return { entry: require.resolve(entry), version: manifest.version }
}

export type AgentPermission = { id: string; title: string; options: { id: string; label: string }[] }
export type AcpxSessionBinding = { sessionKey: string; backendSessionId: string }

export type AcpxRun = {
  agentId: ChatAgentId
  cwd: string
  prompt: string
  signal?: AbortSignal
  model?: string
  session?: AcpxSessionBinding
  onSession?: (session: AcpxSessionBinding, threadId: string) => void
  onResumeUnavailable?: () => void
  onPermission?: (permission: AgentPermission, signal: AbortSignal) => Promise<string | undefined>
  onOutput: (role: 'assistant' | 'activity', text: string, appendKey?: string) => void
}

export interface AcpxAgentRuntime {
  run(input: AcpxRun): Promise<void>
  release(agentId: ChatAgentId, session: AcpxSessionBinding): Promise<void>
  close(): Promise<void>
}

function resumeUnavailable(error: unknown) {
  const detail = error instanceof Error ? error.message : String(error)
  return /does not support session\/resume or session\/load|no rollout found for thread id|(?:session|thread|conversation).{0,160}(?:not found|does not exist|unrecognized|not supported)|unknown (?:ACP )?(?:session|thread|conversation)\b|no (?:session|thread|conversation) found/i.test(detail)
}

class UnavailableSessionError extends Error {}

export function createAcpxAgentRuntime(
  { stateDir }: { stateDir: string },
  dependencies: { commandForAgent?: (agent: ChatAgentId) => string[]; loadAcpx?: () => Promise<AcpxModule> } = {},
): AcpxAgentRuntime {
  const { commandForAgent = (agent) => [process.execPath, adapterInfo(agent).entry], loadAcpx = importAcpx } = dependencies
  const shutdown = new AbortController()
  let runtime: Promise<AcpxRuntime> | undefined

  const getRuntime = () => {
    shutdown.signal.throwIfAborted()
    return runtime ??= loadAcpx().then(({ createAcpRuntime, createRuntimeStore }) => createAcpRuntime({
      cwd: stateDir,
      sessionStore: createRuntimeStore({ stateDir }),
      agentRegistry: {
        list: () => ['codex', 'claude'],
        resolve: (agent) => {
          if (agent !== 'codex' && agent !== 'claude') throw new Error('不支持的 Agent')
          return commandForAgent(agent)
        },
      },
      permissionMode: 'deny-all',
      nonInteractivePermissions: 'deny',
      fs: false,
      terminal: false,
      timeoutMs: 45_000,
    }))
  }

  async function runTurn(acp: AcpxRuntime, input: AcpxRun, key: string, resumeId?: string) {
    const { signal } = input
    signal?.throwIfAborted()
    const handle = await acp.ensureSession({
      sessionKey: key,
      agent: input.agentId,
      cwd: input.cwd,
      mode: 'persistent',
      resumeSessionId: resumeId,
    }).catch((error: unknown) => {
      if (resumeId && resumeUnavailable(error)) throw new UnavailableSessionError()
      throw error
    })

    const updateSession = (nativeId?: string, backendId = handle.backendSessionId) => {
      if (backendId) {
        input.onSession?.({ sessionKey: key, backendSessionId: backendId }, nativeId ?? backendId)
      }
    }
    let turn: ReturnType<AcpxRuntime['startTurn']> | undefined
    let turnSettled = false
    try {
      signal?.throwIfAborted()
      updateSession(handle.agentSessionId)
      const status = await acp.getStatus({ handle, signal })
      try {
        // Both pinned adapters advertise these modes. A resumed agent session
        // can otherwise carry a more permissive mode from a different client.
        await acp.setMode({ handle, mode: input.agentId === 'codex' ? 'read-only' : 'default', signal })
        if (input.model && status.models?.currentModelId !== input.model) {
          await acp.setModel({ handle, model: input.model, signal })
        }
      } catch (error) {
        if (resumeId && resumeUnavailable(error)) throw new UnavailableSessionError()
        throw error
      }
      signal?.throwIfAborted()
      turn = acp.startTurn({
        handle,
        requestId: randomUUID(),
        mode: 'prompt',
        text: input.prompt,
        signal,
        timeoutMs: 15 * 60_000,
        onPermissionRequest: async ({ raw }, { signal: permissionSignal }) => {
          const once = raw.options.filter(({ kind }) => kind === 'allow_once' || kind === 'reject_once')
          const optionId = once.length ? await input.onPermission?.({
            id: randomUUID(),
            title: raw.toolCall.title || 'Agent 请求执行操作',
            options: once.map(({ optionId, name }) => ({ id: optionId, label: name })),
          }, permissionSignal) : undefined
          const selected = !permissionSignal.aborted && once.find((option) => option.optionId === optionId)
          if (selected && selected.kind === 'allow_once') return { outcome: 'selected', optionId: selected.optionId }
          const reject = selected || once.find(({ kind }) => kind === 'reject_once')
          return reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancel' }
        },
      })
      let promptStarted = false
      void turn.promptStarted.then(() => { promptStarted = true }, () => {})
      let block = 0
      const tools = new Set<string>()
      for await (const event of turn.events) {
        if (signal?.aborted) continue
        if (event.type === 'text_delta' && event.text) {
          const role = event.stream === 'thought' ? 'activity' : 'assistant'
          input.onOutput(role, event.text, `${role}:${event.messageId ?? block}`)
        } else if (event.type === 'tool_call' && (event.tag === 'tool_call' || event.title)) {
          if (event.toolCallId && tools.has(event.toolCallId)) continue
          if (event.toolCallId) tools.add(event.toolCallId)
          block += 1
          input.onOutput('activity', `调用工具：${event.title || event.text}`)
        } else if (event.type === 'status' && event.tag === 'plan' && event.entries?.length) {
          input.onOutput('activity', event.entries.map(({ content, status }) => `${status === 'completed' ? '✓' : '○'} ${content}`).join('\n'))
        }
      }
      const result = await turn.result
      turnSettled = true
      signal?.throwIfAborted()
      if (result.status === 'failed') {
        if (resumeId && !promptStarted && resumeUnavailable(result.error.message)) throw new UnavailableSessionError()
        throw new Error(result.error.message)
      }
      if (result.status === 'cancelled') throw new Error('Agent 已取消当前操作')
      const next = await acp.getStatus({ handle, signal })
      updateSession(next.agentSessionId ?? handle.agentSessionId, next.backendSessionId)
    } finally {
      if (turn && !turnSettled) {
        // Close and cancel if a Chef callback failed while consuming events.
        await Promise.allSettled([turn.closeStream(), turn.cancel(), turn.result])
      }
      if (!shutdown.signal.aborted && signal?.aborted) {
        await acp.close({ handle, reason: 'Chef operation ended' })
      }
    }
  }

  return {
    async run(input) {
      const signal = input.signal ? AbortSignal.any([input.signal, shutdown.signal]) : shutdown.signal
      signal.throwIfAborted()
      const operation = { ...input, signal }
      const acp = await getRuntime()
      const target = input.session?.backendSessionId
      try {
        await runTurn(acp, operation, input.session?.sessionKey ?? randomUUID(), target)
      } catch (error) {
        if (!(error instanceof UnavailableSessionError) || signal.aborted) throw error
        input.onResumeUnavailable?.()
        await runTurn(acp, operation, randomUUID())
      }
    },
    async release(agentId, session) {
      if (shutdown.signal.aborted) return
      const acp = await getRuntime()
      const handle = await acp.findSession({ sessionKey: session.sessionKey, agent: agentId })
      if (handle) await acp.close({ handle, reason: 'Chef conversation removed' })
    },
    async close() {
      shutdown.abort(new Error('Agent 执行服务已关闭'))
      if (runtime) await (await runtime).shutdown()
    },
  }
}
