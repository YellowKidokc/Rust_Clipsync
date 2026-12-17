import { useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { listen } from '@tauri-apps/api/event'
import { Bot, Copy, Send, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { desktop } from './desktop'
import type { ChatMessage, Settings } from './desktop'

const STORAGE = 'clipsync-assistant-chat'

function load(): ChatMessage[] {
  try { return JSON.parse(localStorage.getItem(STORAGE) ?? '[]') as ChatMessage[] } catch { return [] }
}

export function Assistant({ settings, focusKey }: { settings: Settings; focusKey: number }) {
  const [messages, setMessages] = useState<ChatMessage[]>(load)
  const [draft, setDraft] = useState('')
  const [clips, setClips] = useState(5)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const box = useRef<HTMLTextAreaElement>(null)
  const end = useRef<HTMLDivElement>(null)

  useEffect(() => { localStorage.setItem(STORAGE, JSON.stringify(messages.slice(-100))) }, [messages])
  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth' }) }, [messages, busy])
  useEffect(() => { box.current?.focus() }, [focusKey])

  const model = settings.provider === 'ollama' ? `Ollama · ${settings.model || 'no model set'}` : `${settings.provider} · ${settings.apiModel}`

  async function send(event?: FormEvent) {
    event?.preventDefault()
    const text = draft.trim()
    if (!text || busy) return
    const next = [...messages, { role: 'user' as const, content: text }]
    setMessages(next)
    setDraft('')
    setError('')
    setBusy(true)
    const request = crypto.randomUUID()
    let streamed = ''
    const unlisten = await listen<{ id: string; delta: string }>('ai-chunk', ({ payload }) => {
      if (payload.id !== request) return
      streamed += payload.delta
      setMessages([...next, { role: 'assistant', content: streamed }])
    })
    try {
      const reply = await desktop.chat(request, next.slice(-40), clips)
      setMessages([...next, { role: 'assistant', content: reply }])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      if (!streamed) setMessages(next)
    } finally {
      unlisten()
      setBusy(false)
      box.current?.focus()
    }
  }

  function keys(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void send()
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b px-4 py-2 text-xs text-muted-foreground">
        <span className="flex items-center gap-1"><Bot size={14} /> {model}</span>
        <label className="flex items-center gap-1">Include last
          <select className="rounded border bg-background px-1" value={clips} onChange={(event) => setClips(Number(event.target.value))}>
            {[0, 1, 3, 5, 10, 25].map((n) => <option key={n} value={n}>{n}</option>)}
          </select> clips
        </label>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => { setMessages([]); setError('') }}><Trash2 /> New chat</Button>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-auto p-4">
        {messages.length === 0 && (
          <p className="text-sm text-muted-foreground">Ask anything. Recent text clips are shared as context (secret clips never are). Ctrl+Shift+Space opens this from anywhere.</p>
        )}
        {messages.map((message, index) => (
          <div key={index} className={message.role === 'user' ? 'ml-auto max-w-[80%] rounded-xl bg-primary px-3 py-2 text-sm text-primary-foreground' : 'group max-w-[90%] rounded-xl border bg-card px-3 py-2 text-sm'}>
            <pre className="whitespace-pre-wrap break-words font-sans">{message.content}</pre>
            {message.role === 'assistant' && (
              <button className="mt-1 flex items-center gap-1 text-xs text-muted-foreground opacity-0 group-hover:opacity-100"
                onClick={() => void navigator.clipboard.writeText(message.content)}><Copy size={12} /> Copy</button>
            )}
          </div>
        ))}
        {busy && messages[messages.length - 1]?.role === 'user' && <p className="text-sm text-muted-foreground">Thinking…</p>}
        {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
        <div ref={end} />
      </div>
      <form onSubmit={send} className="flex gap-2 border-t p-3">
        <textarea ref={box} rows={2} value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={keys}
          placeholder="Message the assistant (Enter to send, Shift+Enter for newline)"
          className="min-h-0 flex-1 resize-none rounded-md border bg-background px-3 py-2 text-sm" />
        <Button disabled={busy || !draft.trim()}><Send /> Send</Button>
      </form>
    </div>
  )
}
