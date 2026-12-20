import { useEffect, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import { request, type Chat, type Project, type Agent } from '../../api/chef'

export function Workspace() {
  const [project, setProject] = useState<Project>()
  const [chat, setChat] = useState<Chat>()
  const [agent, setAgent] = useState<Agent>('codex')
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [mobile, setMobile] = useState(false)
  const [sending, setSending] = useState(false)
  const end = useRef<HTMLDivElement>(null)
  const update = (next: Chat) => setChat(prev => !prev || next.revision >= prev.revision ? next : prev)

  useEffect(() => {
    const events = new EventSource('/api/events')
    const refresh = async () => {
      try {
        const info = await request<Project>('workspace')
        setProject(info)
        if (info.chat.messages.length > 0) setAgent(info.chat.agentId)
        update(info.chat)
        setError('')
      } catch (e) { setError(String(e)) }
    }
    events.onopen = refresh
    events.onerror = () => setError('工作台连接中断，正在重连…')
    events.addEventListener('resync', refresh)
    events.addEventListener('chat', event => update(JSON.parse(event.data)))
    events.addEventListener('chat:draft', event => {
      const { prompt } = JSON.parse(event.data)
      setDraft(value => [value, prompt].filter(Boolean).join('\n\n'))
    })
    return () => events.close()
  }, [])

  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }) }, [chat])
  if (!project || !chat) return <p>{error || '正在连接 Chef…'}</p>
  const bound = chat.messages.length > 0
  const selected = bound ? chat.agentId : agent

  async function act(action: string, body = {}) {
    setError('')
    try { update(await request<Chat>(action, body)) }
    catch (e) { setError(String(e)) }
  }

  async function send() {
    if (sending || chat?.running || !draft.trim()) return
    setError('')
    setSending(true)
    setDraft('')
    try { update(await request<Chat>('send', { agent: selected, text: draft })) }
    catch (e) {
      setDraft(value => [draft, value].filter(Boolean).join('\n\n'))
      setError(String(e))
    } finally { setSending(false) }
  }

  return <main>
    <header>
      <strong>Chef</strong><span title={project.path}>{project.name}</span>
      <button onClick={() => setMobile(!mobile)}>{mobile ? '桌面宽度' : '手机宽度'}</button>
      <button onClick={() => setReload(n => n + 1)}>刷新</button>
      <a href={project.preview} target="_blank" rel="noreferrer">新窗口 ↗</a>
    </header>
    <section><iframe key={reload} title="原型预览" src={project.preview} style={{ maxWidth: mobile ? 390 : '100%' }} /></section>
    <aside>
      <nav>
        <select aria-label="AI 助手" disabled={bound || sending} value={selected} onChange={e => setAgent(e.target.value as Agent)}>
          <option value="codex">Codex</option><option value="claude">Claude Code</option>
        </select>
        <button disabled={!bound || chat.running || sending} onClick={() => {
          if (confirm('清空当前对话？已修改的文件不会回退。')) void act('reset')
        }}>清空对话</button>
      </nav>
      <article>
        {!bound && <><h2>想调整哪里？</h2><p>用预览页右下角的标注工具选中元素，或直接输入修改意见。标注会添加到下方草稿。</p></>}
        {chat.messages.map(m => <div key={m.id} className={m.role}>
          {m.role === 'assistant' ? <Markdown remarkPlugins={[gfm]} skipHtml components={{ img: () => null }}>{m.text}</Markdown> : m.text}
        </div>)}
        {chat.running && <small>正在处理…</small>}
        <div ref={end} />
      </article>
      {chat.permissions?.map(p => <div className="approval" key={p.id}>
        <p>{p.title}</p>{p.options.map(o => <button key={o.id} onClick={() => act('permission', { id: p.id, option: o.id })}>{o.label}</button>)}
      </div>)}
      {error && <div role="alert">{error}</div>}
      <footer>
        <textarea aria-label="修改意见" placeholder="输入修改意见…" value={draft} onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void send() }} />
        <nav><small title={project.path}>直接修改本地文件</small>
          {chat.running ? <button onClick={() => act('stop')}>停止</button>
            : <button className="send" disabled={sending || !draft.trim()} onClick={send}>发送 ↑</button>}
        </nav>
      </footer>
    </aside>
  </main>
}
