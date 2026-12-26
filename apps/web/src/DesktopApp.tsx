import { useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { Bot, CircleHelp, Clipboard, Columns3, File, FileText, Image, Link, LockKeyhole, Pin, Plus, Search, Settings2, Tag } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ThemeProvider } from '@/components/ThemeProvider'
import { cn } from '@/lib/utils'
import { desktop } from './desktop'
import { Assistant } from './Assistant'
import { BoardView, DropArea, NameForm, startDrag } from './Boards'
import type { Board, BoardEdit, Clip, Preview, Provider, Settings, Status, SyncStatus } from './desktop'

const popup = new URLSearchParams(location.search).has('popup')
const clipIcons = { text: FileText, image: Image, file: File }
const filters = [
  { filter: '', label: 'All clips', icon: Clipboard },
  { filter: 'kind:text', label: 'Text', icon: FileText },
  { filter: 'kind:link', label: 'Links', icon: Link },
  { filter: 'kind:image', label: 'Images', icon: Image },
  { filter: 'kind:file', label: 'Files', icon: File },
]
const separators = { 'New line': '\n', 'Blank line': '\n\n', 'Comma': ', ', 'Space': ' ' }
const searchHelp = [
  ['yesterday, last week, June 20', 'when you copied it'],
  ['kind:link, kind:image, kind:file', 'what it is'],
  ['kind:image receipt', 'words inside a screenshot'],
  ['app:chrome', 'where it came from'],
  ['tag:recipes', 'your tags'],
  ['is:kept', 'only clips you kept'],
  ['"last week"', 'quotes search for the words themselves'],
]
// Slots and categories from the 99-slot clipboard are stored as tags too.
const internalTag = (tag: string) => /^(slot|cat):/.test(tag)

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function SettingsForm({ initial, ocrError, save }: { initial: Settings; ocrError: string | null; save: (settings: Settings) => Promise<void> }) {
  const [settings, setSettings] = useState(initial)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  function edit<K extends keyof Settings>(name: K, value: Settings[K]) {
    setSaved(false)
    setSettings((current) => ({ ...current, [name]: value }))
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setSaving(true)
    try {
      await save({ ...settings, blockedApps: settings.blockedApps.map((app) => app.trim()).filter(Boolean) })
      setSaved(true)
    } catch {
      // The shared status message displays the backend error.
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={submit} className="mx-auto w-full max-w-xl space-y-5">
      <section className="space-y-3 rounded-xl border bg-card p-5">
        <h2 className="text-lg font-semibold">Capture</h2>
        {([
          ['paused', 'Pause capture'],
          ['text', 'Text'],
          ['images', 'Images'],
          ['files', 'Files'],
          ['startAtLogin', 'Start ClipSync when I sign in'],
          ['keepInTaskbar', 'Keep ClipSync in the taskbar when I close it'],
        ] as const).map(([key, label]) => (
          <label key={key} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={settings[key]} onChange={(event) => edit(key, event.target.checked)} />
            {label}
          </label>
        ))}
        <p className="text-xs text-muted-foreground">{ocrError ? `Pictures aren't searchable by their words: ${ocrError}.` : 'Words in pictures are read on this computer, so you can search for them.'}</p>
        <label className="block space-y-1 text-sm">
          <span>Maximum clip size (MiB)</span>
          <Input type="number" required min="1" max="64" value={settings.maxBytes / 1048576}
            onChange={(event) => edit('maxBytes', Number(event.target.value) * 1048576)} />
        </label>
        <label className="block space-y-1 text-sm">
          <span>Never save copies from these programs (one per line, Windows only)</span>
          <textarea rows={4} className="w-full rounded-md border bg-background px-3 py-2"
            value={settings.blockedApps.join('\n')}
            onChange={(event) => edit('blockedApps', event.target.value.split('\n'))} />
        </label>
      </section>
      <section className="space-y-3 rounded-xl border bg-card p-5">
        <h2 className="text-lg font-semibold">AI</h2>
        <label className="block space-y-1 text-sm">
          <span>Provider</span>
          <select className="h-9 w-full rounded-md border bg-background px-3" value={settings.provider}
            onChange={(event) => edit('provider', event.target.value as Provider)}>
            <option value="deepseek">DeepSeek (API)</option>
            <option value="ollama">Ollama (local, private)</option>
            <option value="openai">OpenAI (API)</option>
            <option value="openrouter">OpenRouter (API)</option>
            <option value="groq">Groq (API)</option>
            <option value="custom">Custom OpenAI-compatible API</option>
          </select>
        </label>
        {settings.provider === 'ollama' ? (<>
          <label className="block space-y-1 text-sm">
            <span>Local Ollama URL</span>
            <Input type="url" required value={settings.ollamaUrl} onChange={(event) => edit('ollamaUrl', event.target.value)} />
          </label>
          <label className="block space-y-1 text-sm">
            <span>Installed model</span>
            <Input value={settings.model} placeholder="e.g. llama3.2 or deepseek-r1" maxLength={256}
              onChange={(event) => edit('model', event.target.value)} />
          </label>
        </>) : (<>
          {settings.provider === 'custom' && (
            <label className="block space-y-1 text-sm">
              <span>API base URL (the part before /chat/completions)</span>
              <Input type="url" required value={settings.apiBase} placeholder="https://example.com/v1"
                onChange={(event) => edit('apiBase', event.target.value)} />
            </label>
          )}
          <label className="block space-y-1 text-sm">
            <span>Model</span>
            <Input required value={settings.apiModel} maxLength={256} list="api-models"
              placeholder={settings.provider === 'deepseek' ? 'deepseek-chat or deepseek-reasoner' : 'model name'}
              onChange={(event) => edit('apiModel', event.target.value)} />
            <datalist id="api-models">
              <option value="deepseek-chat" /><option value="deepseek-reasoner" />
            </datalist>
          </label>
          <ApiKeyField provider={settings.provider} />
          <p className="text-xs text-muted-foreground">API providers receive the text you send them. Secret clips are never sent.</p>
        </>)}
      </section>
      <div className="flex items-center gap-3">
        <Button disabled={saving}>Save settings</Button>
        {saved && <span role="status" className="text-sm text-muted-foreground">Settings saved</span>}
      </div>
    </form>
  )
}

function ApiKeyField({ provider }: { provider: Provider }) {
  const [key, setKey] = useState('')
  const [stored, setStored] = useState<Record<string, boolean>>({})
  const [message, setMessage] = useState('')
  useEffect(() => { void desktop.aiKeyStatus().then(setStored).catch(() => {}) }, [])
  async function store(value: string) {
    setMessage('')
    try {
      await desktop.setAiKey(provider, value)
      setStored(await desktop.aiKeyStatus())
      setKey('')
      setMessage(value ? 'Key saved to OS keychain' : 'Key removed')
    } catch (reason) { setMessage(errorMessage(reason)) }
  }
  return (
    <div className="space-y-1 text-sm">
      <span>API key {stored[provider] ? '(saved)' : '(not set)'}</span>
      <div className="flex gap-2">
        <Input type="password" autoComplete="off" value={key} placeholder={stored[provider] ? '••••••••  (enter to replace)' : 'sk-…'}
          onChange={(event) => setKey(event.target.value)} />
        <Button type="button" variant="secondary" disabled={!key.trim()} onClick={() => void store(key)}>Save key</Button>
        {stored[provider] && <Button type="button" variant="ghost" onClick={() => void store('')}>Remove</Button>}
      </div>
      {message && <p role="status" className="text-xs text-muted-foreground">{message}</p>}
    </div>
  )
}

function SyncSettings() {
  const [status, setStatus] = useState<SyncStatus>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(false)

  useEffect(() => {
    let mounted = true
    const refresh = () => desktop.syncStatus()
      .then((value) => { if (mounted) setStatus(value) })
      .catch((reason) => { if (mounted) setError(errorMessage(reason)) })
    void refresh()
    const listener = listen('sync-changed', refresh)
    return () => { mounted = false; void listener.then((unlisten) => unlisten()) }
  }, [])

  async function act(run: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await run()
      setStatus(await desktop.syncStatus())
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const values = new FormData(form)
    const origin = String(values.get('origin') ?? '')
    const key = String(values.get('key') ?? '')
    const token = String(values.get('token') ?? '')
    form.reset()
    void act(async () => {
      await desktop.configureSync(origin, key, token)
      setEditing(false)
    })
  }

  return (
    <section className="mx-auto mt-5 w-full max-w-xl space-y-3 rounded-xl border bg-card p-5">
      <h2 className="text-lg font-semibold">Encrypted sync</h2>
      {status?.connected && !editing ? (
        <>
          <p role="status" className="text-sm text-muted-foreground">
            {status.paused ? 'Sync is paused. Changes will queue on this device.' : 'Sync is enabled.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(() => desktop.pauseSync(!status.paused))}>
              {status.paused ? 'Resume sync' : 'Pause sync'}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(true)}>Update credentials</Button>
          </div>
        </>
      ) : status && (
        <form className="space-y-3" onSubmit={submit}>
          <p className="text-sm text-muted-foreground">Connecting sync uploads your current non-secret history to the relay as ciphertext.</p>
          <label className="block space-y-1 text-sm">
            <span>Relay origin</span>
            <Input name="origin" type="url" required placeholder="https://your-relay.workers.dev" />
          </label>
          <label className="block space-y-1 text-sm">
            <span>Shared sync key</span>
            <Input name="key" type="password" required minLength={70} maxLength={70} autoComplete="off" />
          </label>
          <label className="block space-y-1 text-sm">
            <span>Device token</span>
            <Input name="token" type="password" required minLength={70} maxLength={70} autoComplete="off" />
          </label>
          <div className="flex gap-2">
            <Button size="sm" disabled={busy}>{busy ? 'Connecting…' : 'Connect and sync'}</Button>
            {editing && <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => setEditing(false)}>Cancel</Button>}
          </div>
        </form>
      )}
      {(error || status?.error) && <p role="alert" className="text-sm text-red-400">{error || status?.error}</p>}
    </section>
  )
}

function ClipPreview({ preview }: { preview: Preview | null }) {
  if (!preview) return <p className="text-sm text-muted-foreground">Select a clip to preview it.</p>
  switch (preview.kind) {
    case 'text':
      return <pre className="whitespace-pre-wrap break-words text-sm">{preview.value}</pre>
    case 'image':
      return <img src={preview.value} alt="Clipboard image" className="max-w-full rounded-md object-contain" />
    case 'file':
      return <ul className="space-y-2 break-words text-sm">{preview.value.map((name, index) => <li key={index}>{name}</li>)}</ul>
    case 'secret':
      return <p className="flex items-center gap-2 text-sm text-muted-foreground"><LockKeyhole size={16} /> Secret content is masked.</p>
  }
}

function PictureText({ id, version, copy }: { id: string; version: number; copy: () => void }) {
  const [text, setText] = useState<string | null>()
  useEffect(() => {
    let stale = false
    void desktop.imageText(id).then((value) => { if (!stale) setText(value) }).catch(() => {})
    return () => { stale = true }
  }, [id, version])
  if (text === undefined) return null
  if (!text) return <p className="mt-3 text-xs text-muted-foreground">{text === null ? 'Reading the words in this picture…' : 'No searchable words in this picture.'}</p>
  return (
    <section aria-label="Text in picture" className="mt-3 rounded-md border p-3 text-sm">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-xs font-medium text-muted-foreground">Words in this picture</h2>
        <Button size="sm" variant="ghost" onClick={copy}>Copy words</Button>
      </div>
      <p className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{text}</p>
    </section>
  )
}

function Details({ clip, act }: { clip: Clip; act: (action: string, run: () => Promise<void>) => Promise<void> }) {
  const [tag, setTag] = useState('')
  const [note, setNote] = useState<string>()
  return (
    <div className="mt-4 space-y-3 border-t pt-3 text-sm">
      <div aria-label="Tags" className="flex flex-wrap items-center gap-2">
        {clip.tags.filter((name) => !internalTag(name)).map((name) => (
          <button key={name} type="button" title="Remove tag" aria-label={`Remove tag ${name}`} className="rounded-full bg-secondary px-2 py-1 text-xs hover:line-through"
            onClick={() => void act('tags', () => desktop.setTags(clip.id, clip.tags.filter((other) => other !== name)))}>{name} ×</button>
        ))}
        <form onSubmit={(event) => {
          event.preventDefault()
          const name = tag.trim()
          if (!name) return
          setTag('')
          void act('tags', () => desktop.setTags(clip.id, [...clip.tags, name]))
        }}>
          <Input aria-label="Add a tag" placeholder="Add a tag" maxLength={100} value={tag} className="h-7 w-32 text-xs"
            onChange={(event) => setTag(event.target.value)} />
        </form>
      </div>
      {note === undefined ? (
        <button type="button" className="block w-full whitespace-pre-wrap break-words rounded-md bg-secondary p-3 text-left"
          onClick={() => setNote(clip.note)}>{clip.note || <span className="text-muted-foreground">Add a note</span>}</button>
      ) : (
        <form className="space-y-2" onSubmit={(event) => {
          event.preventDefault()
          void act('note', async () => { await desktop.setNote(clip.id, note); setNote(undefined) })
        }}>
          <textarea autoFocus aria-label="Note" rows={3} maxLength={20000} value={note}
            className="w-full rounded-md border bg-background px-3 py-2" onChange={(event) => setNote(event.target.value)} />
          <Button size="sm">Save note</Button>
          <Button size="sm" type="button" variant="ghost" onClick={() => setNote(undefined)}>Cancel</Button>
        </form>
      )}
    </div>
  )
}

function DesktopContent() {
  const [status, setStatus] = useState<Status>()
  const [view, setView] = useState<'history' | 'board' | 'assistant' | 'settings'>('history')
  const [boards, setBoards] = useState<Board[]>([])
  const [boardId, setBoardId] = useState('')
  const [addingBoard, setAddingBoard] = useState(false)
  const [assistantFocus, setAssistantFocus] = useState(0)
  const [query, setQuery] = useState('')
  const [pinned, setPinned] = useState(false)
  const [filter, setFilter] = useState('')
  const [results, setResults] = useState<{ query: string; pinned: boolean; clips: Clip[] }>()
  const search = `${filter} ${query}`.trim()
  const current = results?.query === search && results.pinned === pinned
  const [tags, setTags] = useState<[string, number][]>([])
  const [picked, setPicked] = useState<string[]>([])
  const [confirming, setConfirming] = useState(false)
  const [separator, setSeparator] = useState<keyof typeof separators>('New line')
  const [help, setHelp] = useState(false)
  const [message, setMessage] = useState('')
  const clips = current ? results.clips : []
  const [selected, setSelected] = useState('')
  const [display, setDisplay] = useState<{ id: string; preview: Preview }>()
  const [version, setVersion] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [deleting, setDeleting] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const active = clips.find((clip) => clip.id === selected) ?? clips[0]
  const board = view === 'board' ? boards.find((item) => item.id === boardId) : undefined
  const chosen = picked.filter((id) => clips.some((clip) => clip.id === id))

  useEffect(() => {
    let mounted = true
    const refresh = () => desktop.status().then((next) => { if (mounted) setStatus(next) })
      .catch((reason) => { if (mounted) setError(errorMessage(reason)) })
    void refresh()
    const listeners = [
      listen('clips-changed', () => setVersion((current) => current + 1)),
      listen('vault-ready', refresh),
      listen('settings-changed', refresh),
      listen('capture-error', refresh),
      listen('open-assistant', () => { setView('assistant'); setAssistantFocus((n) => n + 1) }),
    ]
    const dismissOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        void desktop.dismiss().catch((reason) => setError(errorMessage(reason)))
      }
    }
    // A file dropped from another program must not replace the page.
    const ignoreDrop = (event: globalThis.DragEvent) => event.preventDefault()
    window.addEventListener('dragover', ignoreDrop)
    window.addEventListener('drop', ignoreDrop)
    if (popup) {
      window.addEventListener('keydown', dismissOnEscape)
      // Always open on the newest clip, not on whatever was picked last time.
      listeners.push(listen('popup-opened', () => {
        setQuery('')
        setSelected('')
        setPinned(false)
        setDeleting('')
        setError('')
      }))
      listeners.push(getCurrentWindow().onFocusChanged(({ payload: focused }) => {
        if (focused) {
          input.current?.focus()
          input.current?.select()
        }
      }))
    }
    return () => {
      mounted = false
      window.removeEventListener('dragover', ignoreDrop)
      window.removeEventListener('drop', ignoreDrop)
      if (popup) window.removeEventListener('keydown', dismissOnEscape)
      for (const listener of listeners) void listener.then((unlisten) => unlisten())
    }
  }, [])

  useEffect(() => {
    if (!status?.ready) return
    let stale = false
    void desktop.search(search, pinned).then((items) => { if (!stale) setResults({ query: search, pinned, clips: items }) })
      .catch((reason) => { if (!stale) setError(errorMessage(reason)) })
    if (!popup) void desktop.tags().then((all) => { if (!stale) setTags(all.filter(([name]) => !internalTag(name))) }).catch(() => {})
    if (!popup) void desktop.boards().then((all) => { if (!stale) setBoards(all) }).catch((reason) => { if (!stale) setError(errorMessage(reason)) })
    return () => { stale = true }
  }, [search, pinned, status?.ready, version])

  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => setMessage(''), 5000)
    return () => clearTimeout(timer)
  }, [message])

  const activeId = active?.id
  useEffect(() => {
    if (!activeId) return
    let stale = false
    void desktop.preview(activeId).then((preview) => { if (!stale) setDisplay({ id: activeId, preview }) })
      .catch((reason) => { if (!stale) setError(errorMessage(reason)) })
    return () => { stale = true }
  }, [activeId])

  async function act(action: string, run: () => Promise<void>) {
    setError('')
    setBusy(action)
    try {
      await run()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy('')
    }
  }

  function copy(clip: Clip) {
    void act('copy', () => desktop.copy(clip.id, popup))
  }

  function show(next: string) {
    setError('')
    setView('history')
    setFilter(next)
    setSelected('')
    setPicked([])
    setConfirming(false)
  }

  function openBoard(id: string) {
    show('')
    setView('board')
    setBoardId(id)
  }

  function editBoards(edit: BoardEdit) {
    void act('board', async () => {
      const next = await desktop.editBoards(edit)
      setBoards(next)
      if (edit.type === 'addBoard') openBoard(next[next.length - 1].id)
      if (edit.type === 'deleteBoard') show('')
      if (edit.type === 'place') setPicked([])
    })
  }

  function addToBoard(target: Board, clips: string[]) {
    if (!target.lists.length) { setError('Add a list to that board first'); return }
    editBoards({ type: 'place', clips, list: target.lists[0].id, before: null, from: null })
    setMessage(`Added to ${target.name}`)
  }

  function pick(id: string) {
    setConfirming(false)
    setPicked(chosen.includes(id) ? chosen.filter((other) => other !== id) : [...chosen, id])
  }

  function togglePinned() {
    setPinned((value) => !value)
    setSelected('')
    input.current?.focus()
  }

  function keys(event: KeyboardEvent<HTMLElement>) {
    if (!popup || event.defaultPrevented) return
    if (event.key === 'Escape') {
      event.preventDefault()
      if (deleting) setDeleting('')
      else void desktop.dismiss().catch((reason) => setError(errorMessage(reason)))
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!clips.length) return
      event.preventDefault()
      const index = clips.findIndex((clip) => clip.id === active?.id)
      const next = Math.max(0, Math.min(clips.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))
      setSelected(clips[next].id)
      document.getElementById(clips[next].id)?.scrollIntoView({ block: 'nearest' })
      return
    }
    if (event.altKey && event.code === 'KeyP') {
      event.preventDefault()
      togglePinned()
      return
    }
    if (busy) return
    if (event.key === 'Enter' && active && (event.target === input.current || event.target === event.currentTarget)) {
      event.preventDefault()
      copy(active)
    }
    const digit = /^(?:Digit|Numpad)([1-5])$/.exec(event.code)?.[1]
    if ((event.altKey || event.target !== input.current) && digit) {
      const clip = clips[Number(digit) - 1]
      if (clip) {
        event.preventDefault()
        copy(clip)
      }
    }
  }

  if (!status?.ready) {
    return (
      <main className="flex h-screen items-center justify-center p-6" onKeyDown={keys}>
        <section className="w-full max-w-sm space-y-4 rounded-xl border bg-card p-6">
          <LockKeyhole className="text-muted-foreground" />
          <h1 className="text-xl font-semibold">ClipSync vault</h1>
          {status ? (
            popup ? <p className="text-sm text-muted-foreground">Open the main ClipSync window to set up or unlock your vault.</p> : (
              <form className="space-y-3" onSubmit={(event) => {
                event.preventDefault()
                const form = event.currentTarget
                const passphrase = String(new FormData(form).get('passphrase') ?? '')
                form.reset()
                void act('initialize', () => desktop.initialize(passphrase))
              }}>
                {status.error ? (
                  <Button disabled={!!busy}>Retry opening vault</Button>
                ) : (
                  <>
                    <label className="block space-y-2 text-sm">
                      <span>Choose a passphrase (12 characters or more)</span>
                      <Input name="passphrase" autoComplete="new-password" type="password" minLength={12} required />
                    </label>
                    <Button disabled={!!busy}>{busy ? 'Creating vault…' : 'Create vault'}</Button>
                  </>
                )}
              </form>
            )
          ) : <p className="text-sm text-muted-foreground">Opening vault…</p>}
          {(error || status?.error) && <p role="alert" className="text-sm text-red-400">{error || status?.error}</p>}
        </section>
      </main>
    )
  }

  return (
    <div className="flex h-screen min-h-0 overflow-hidden bg-background" onKeyDown={keys}>
      {!popup && (
        <aside className="flex w-44 shrink-0 flex-col border-r bg-card sm:w-56">
          <div className="flex h-14 items-center gap-2 border-b px-4 font-semibold">
            <Clipboard size={30} className="rounded-lg bg-primary p-2 text-primary-foreground" />
            ClipSync
          </div>
          <nav aria-label="ClipSync" className="flex min-h-0 flex-1 flex-col gap-1 p-2">
            {filters.map(({ filter: value, label, icon: Icon }) => (
              <Button key={label} className="justify-start" variant={view === 'history' && filter === value ? 'default' : 'ghost'}
                onClick={() => show(value)}><Icon /> {label}</Button>
            ))}
            <section aria-label="Your boards" className="mt-3 flex min-h-20 flex-col overflow-auto">
              <div className="flex items-center justify-between pb-1 pl-3">
                <h2 className="text-xs font-medium text-muted-foreground">Boards</h2>
                <Button size="sm" variant="ghost" className="h-6" aria-label="New board" onClick={() => setAddingBoard(true)}><Plus /></Button>
              </div>
              {addingBoard && <NameForm label="Board name" onCancel={() => setAddingBoard(false)}
                onSave={(name) => { setAddingBoard(false); editBoards({ type: 'addBoard', name }) }} />}
              {!boards.length && !addingBoard && <p className="px-3 text-xs text-muted-foreground">Make one to sort your clips.</p>}
              {boards.map((item) => (
                <DropArea key={item.id} className="shrink-0 rounded-md" onDropClips={({ clips: dropped }) => addToBoard(item, dropped)}>
                  <Button size="sm" className="w-full justify-start" variant={board?.id === item.id ? 'default' : 'ghost'}
                    onClick={() => openBoard(item.id)}><Columns3 /> <span className="flex-1 truncate text-left">{item.name}</span></Button>
                </DropArea>
              ))}
            </section>
            {tags.length > 0 && <section aria-label="Your tags" className="mt-3 flex min-h-0 flex-col overflow-auto">
              <h2 className="px-3 pb-1 text-xs font-medium text-muted-foreground">Tags</h2>
              {tags.map(([name, count]) => {
                const value = `tag:"${name.replaceAll('"', '')}"`
                return <Button key={name} size="sm" className="shrink-0 justify-start" variant={view === 'history' && filter === value ? 'default' : 'ghost'}
                  onClick={() => show(value)}><Tag /> <span className="flex-1 truncate text-left">{name}</span> {count}</Button>
              })}
            </section>}
            <Button className="justify-start" variant={view === 'assistant' ? 'default' : 'ghost'}
              onClick={() => { setError(''); setView('assistant') }}><Bot /> Assistant</Button>
            <Button className="mt-auto justify-start" variant={view === 'settings' ? 'default' : 'ghost'}
              onClick={() => { setError(''); setView('settings') }}><Settings2 /> Settings</Button>
          </nav>
        </aside>
      )}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {(!popup || status.captureError || error) && (
          <header className="flex min-h-10 flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
            {!popup && <h1 className="font-semibold">{view === 'history' || view === 'board' ? (board ? 'Board' : 'Clipboard history') : view === 'assistant' ? 'Assistant' : 'Settings'}</h1>}
            {error || status.captureError ? <p role="alert" className="text-sm text-red-400">{error || status.captureError}</p> : (
              <span role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                <i aria-hidden="true" className={cn('size-2 rounded-full', status.settings.paused ? 'bg-amber-500' : 'bg-green-500')} />
                {message || (status.settings.paused ? 'Saving is paused' : 'Saving everything you copy')}
              </span>
            )}
          </header>
        )}
        {view === 'assistant' && !popup ? (
          <Assistant settings={status.settings} focusKey={assistantFocus} />
        ) : view === 'settings' ? (
          <div className="overflow-auto p-4">
            <SettingsForm key={JSON.stringify([status.settings.paused, status.settings.blockedApps])} initial={status.settings} ocrError={status.ocrError} save={async (settings) => {
              setError('')
              try { await desktop.save(settings) } catch (reason) { setError(errorMessage(reason)); throw reason }
            }} />
            <SyncSettings />
          </div>
        ) : (
          <div className={cn('flex min-h-0 flex-1 flex-col gap-3', popup ? 'p-3' : 'p-4')}>
            <div className="flex gap-2">
              <div className="relative flex-1">
              <Search aria-hidden="true" size={16} className="absolute left-3 top-3 text-muted-foreground" />
              <Input ref={input} autoFocus aria-label="Search clips" placeholder="Search clips…" value={query}
                className="h-10 pl-9" onChange={(event) => { setQuery(event.target.value); setSelected('') }} />
              </div>
              <Button type="button" className="h-10" variant={pinned ? 'default' : 'outline'} aria-pressed={pinned}
                onClick={togglePinned}><Pin /> Pinned</Button>
              {!popup && <Button type="button" className="h-10" variant="ghost" aria-label="Search tips" aria-expanded={help}
                onClick={() => setHelp((value) => !value)}><CircleHelp /></Button>}
            </div>
            {help && !popup && <dl aria-label="Search tips" className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-lg border bg-card p-3 text-xs">
              {searchHelp.map(([example, meaning]) => <div key={example} className="contents"><dt className="font-mono">{example}</dt><dd className="text-muted-foreground">{meaning}</dd></div>)}
            </dl>}
            {chosen.length > 0 && <div role="group" aria-label="Selected clips" className="flex flex-wrap items-center gap-2 rounded-lg border bg-card p-2 text-sm">
              <strong className="px-1">{chosen.length} selected</strong>
              <Button size="sm" disabled={!!busy} onClick={() => void act('combine', async () => {
                await desktop.combine(chosen, separators[separator])
                setMessage(`Copied ${chosen.length} clips as one`)
              })}>Copy as one</Button>
              <label className="text-xs text-muted-foreground">with <select aria-label="Separator" className="h-8 rounded-md border bg-background px-2 text-foreground" value={separator}
                onChange={(event) => setSeparator(event.target.value as keyof typeof separators)}>
                {Object.keys(separators).map((name) => <option key={name}>{name}</option>)}
              </select> between</label>
              <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void act('keep', async () => {
                for (const id of chosen) await desktop.keep(id, true)
              })}>Keep all</Button>
              <Button size="sm" variant={confirming ? 'destructive' : 'ghost'} disabled={!!busy} onClick={() => {
                if (!confirming) { setConfirming(true); return }
                setConfirming(false)
                void act('remove', async () => { for (const id of chosen) await desktop.remove(id) })
              }}>{confirming ? `Really delete ${chosen.length}?` : 'Delete all'}</Button>
              <Button size="sm" variant="ghost" onClick={() => { setPicked([]); setConfirming(false) }}>Clear</Button>
            </div>}
            <div className="grid min-h-0 flex-1 overflow-hidden" style={{ gridTemplateColumns: board ? 'minmax(0,1fr) minmax(0,3fr)' : 'minmax(0,2fr) minmax(0,3fr)' }}>
              <ul aria-label="Clipboard history" className="min-w-0 overflow-auto rounded-l-lg border bg-card p-2">
                {clips.length === 0 && <li className="px-3 py-3 text-sm text-muted-foreground">{!current ? 'Searching…' : pinned && !query ? 'Keep a clip to pin it here.' : query ? 'No matching clips' : 'Copy something to start your history.'}</li>}
                {clips.map((clip, index) => {
                  const Icon = clip.is_secret ? LockKeyhole : clipIcons[clip.kind]
                  return (
                    <li key={clip.id} id={clip.id} className="flex items-center">
                      {!popup && <input type="checkbox" aria-label={`Select ${clip.title}`} className="ml-1 shrink-0"
                        checked={chosen.includes(clip.id)} onChange={() => pick(clip.id)} />}
                      <button type="button" draggable={!popup} aria-pressed={clip.id === activeId}
                        onDragStart={(event) => startDrag(event, chosen.includes(clip.id) ? chosen : [clip.id])} onClick={(event) => { setSelected(clip.id); if (!popup && event.ctrlKey) pick(clip.id) }}
                        onKeyDown={(event) => {
                          if (popup && event.key === 'Enter') {
                            event.preventDefault()
                            if (!busy) copy(clip)
                          }
                        }}
                        onDoubleClick={() => { if (popup && !busy) copy(clip) }}
                        className={cn('flex w-full min-w-0 select-none items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent', clip.id === activeId && 'bg-accent')}>
                        <Icon aria-hidden="true" className="shrink-0 text-muted-foreground" size={16} />
                        <span className="flex-1 truncate">{clip.title}</span>
                        {clip.kept && <Pin aria-label="Kept" className="shrink-0" size={13} />}
                        {popup && index < 5 && <kbd className="text-xs text-muted-foreground">{index + 1}</kbd>}
                      </button>
                    </li>
                  )
                })}
              </ul>
              {board ? <div className="flex min-h-0 min-w-0 pl-3"><BoardView key={board.id} board={board} version={version} edit={editBoards}
                copy={(clip) => void act('copy', async () => { await desktop.copy(clip.id, false); setMessage('Copied') })} /></div> : (
              <section aria-label="Clip preview" className="flex min-h-0 min-w-0 flex-col rounded-r-lg border-y border-r bg-card">
                <div className="min-h-0 flex-1 overflow-auto p-3">
                  {active && !popup && <p className="mb-2 text-xs text-muted-foreground">
                    {new Date(active.created_at).toLocaleString()}{active.source_app ? ` · ${active.source_app}` : ''}
                  </p>}
                  <ClipPreview preview={display && display.id === activeId ? display.preview : null} />
                  {active?.kind === 'image' && !active.is_secret && !popup && !status.ocrError && <PictureText key={`text-${active.id}`} id={active.id} version={version}
                    copy={() => void act('copy', async () => { await desktop.copyImageText(active.id); setMessage('Copied the words') })} />}
                  {active && !popup && <Details key={active.id} clip={active} act={act} />}
                </div>
                {active && (
                  <div className="flex flex-wrap gap-1 border-t p-2">
                    <Button size="sm" disabled={!!busy || (active.is_secret && active.kind === 'file')}
                      onClick={() => copy(active)}>{popup ? 'Paste' : 'Copy'}</Button>
                    <Button size="sm" variant="ghost" disabled={!!busy}
                      onClick={() => void act('keep', () => desktop.keep(active.id, !active.kept))}>{active.kept ? 'Unkeep' : 'Keep'}</Button>
                    {deleting === active.id ? (
                      <>
                        <Button size="sm" variant="destructive" disabled={!!busy}
                          onClick={() => void act('remove', async () => { await desktop.remove(active.id); setDeleting('') })}>Delete clip</Button>
                        <Button size="sm" variant="ghost" onClick={() => setDeleting('')}>Cancel</Button>
                      </>
                    ) : <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setDeleting(active.id)}>Delete</Button>}
                    {!popup && boards.length > 0 && (
                      <select aria-label="Add to board" value="" className="h-8 rounded-md border bg-background px-2 text-sm"
                        onChange={(event) => addToBoard(boards.find((item) => item.id === event.target.value)!, [active.id])}>
                        <option value="" disabled>Add to board…</option>
                        {boards.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                      </select>
                    )}
                    {!active.is_secret && !popup && <Button size="sm" variant="ghost" disabled={!!busy}
                      onClick={() => void act('save', async () => setMessage(`Saved in ${await desktop.saveOut(active.id)}`))}>Save to disk</Button>}
                    {!active.is_secret && active.kind === 'text' && !popup && (
                      <>
                        <Button size="sm" variant="ghost" disabled={!!busy}
                          onClick={() => void act('tag', () => desktop.ai(active.id, 'tag'))}>{busy === 'tag' ? 'Tagging…' : 'Tag this'}</Button>
                        <Button size="sm" variant="ghost" disabled={!!busy}
                          onClick={() => void act('summarize', () => desktop.ai(active.id, 'summarize'))}>{busy === 'summarize' ? 'Summarizing…' : 'Summarize'}</Button>
                      </>
                    )}
                  </div>
                )}
              </section>)}
            </div>
            <p className="text-xs text-muted-foreground">{popup ? '↑ ↓ Navigate · Enter Paste · Alt+1–5 Quick paste · Alt+P Pinned · Esc Close' : board ? 'Drag clips from the left onto a list · Click a card to copy it' : 'Ctrl+Shift+V quick search · Ctrl+Alt+K keep what you just copied · Tick clips to combine them'}</p>
          </div>
        )}
      </main>
    </div>
  )
}

export default function DesktopApp() {
  return <ThemeProvider defaultTheme="dark" storageKey="clipsync-theme"><DesktopContent /></ThemeProvider>
}
