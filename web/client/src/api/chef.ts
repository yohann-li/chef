export type Agent = 'codex' | 'claude'
export type Chat = {
  revision: number
  agentId: Agent
  running: boolean
  messages: { id: string; role: 'assistant' | 'activity' | 'error' | 'user'; text: string }[]
  permissions?: { id: string; title: string; options: { id: string; label: string }[] }[]
}
export type Project = { name: string; path: string; preview: string; chat: Chat }

export async function request<T>(action: string, body?: object): Promise<T> {
  const response = await fetch('/api/' + action, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.ok) {
    const text = await response.text()
    let message = response.statusText || `HTTP ${response.status}`
    if (text) {
      try {
        const parsed = JSON.parse(text) as { message?: string }
        if (parsed.message) message = parsed.message
      } catch {
        message = text
      }
    }
    throw new Error(message)
  }
  return response.json()
}
