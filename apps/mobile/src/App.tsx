import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import type { Clip } from './format'
import { addText, clearAll, connect, listClips, loadConfig, pull, removeClip } from './relay'
import type { Config } from './relay'

function errorText(e: unknown) { return e instanceof Error ? e.message : String(e) }

function Setup({ done }: { done: (c: Config) => void }) {
  const [cfg, setCfg] = useState<Config>({ origin: location.origin, syncKey: '', token: '', keep: 1000 })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('')
    try { await connect(cfg); done(loadConfig()!) } catch (err) { setError(errorText(err)) } finally { setBusy(false) }
  }
  return (
    <form className="setup" onSubmit={submit}>
      <h1>ClipSync</h1>
      <p>Connect this phone to your encrypted relay. Clips are decrypted only on this device.</p>
      <label>Relay URL<input type="url" required value={cfg.origin} onChange={(e) => setCfg({ ...cfg, origin: e.target.value })} /></label>
      <label>Sync key<input type="password" required placeholder="cskey_…" autoComplete="off" value={cfg.syncKey} onChange={(e) => setCfg({ ...cfg, syncKey: e.target.value })} /></label>
      <label>Phone device token<input type="password" required placeholder="csdev_…" autoComplete="off" value={cfg.token} onChange={(e) => setCfg({ ...cfg, token: e.target.value })} /></label>
      <label>Clips to keep on this phone<input type="number" min={50} max={20000} value={cfg.keep} onChange={(e) => setCfg({ ...cfg, keep: Number(e.target.value) })} /></label>
      <button disabled={busy}>{busy ? 'Connecting…' : 'Connect'}</button>
      {error && <p className="error">{error}</p>}
    </form>
  )
}

function ImageView({ clip }: { clip: Clip }) {
  const url = useMemo(() => {
    if (clip.content.kind !== 'image') return ''
    const { width, height, rgba } = clip.content
    const canvas = document.createElement('canvas')
    canvas.width = width; canvas.height = height
    canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0)
    return canvas.toDataURL()
  }, [clip])
  return <img src={url} alt="" />
}

function preview(clip: Clip) {
  const c = clip.content
  if (c.kind === 'text') return c.text
  if (c.kind === 'file') return c.files.map((f) => f.name).join(', ')
  return ''
}

export default function App() {
  const [cfg, setCfg] = useState(loadConfig)
  const [clips, setClips] = useState<Clip[]>([])
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState('')
  const [status, setStatus] = useState('')
  const [syncing, setSyncing] = useState(false)

  const refresh = useCallback(async () => setClips(await listClips()), [])
  const sync = useCallback(async () => {
    if (!cfg || syncing) return
    setSyncing(true)
    try { await pull(cfg); await refresh(); setStatus('') } catch (e) { setStatus(errorText(e)) } finally { setSyncing(false) }
  }, [cfg, syncing, refresh])

  useEffect(() => { void refresh() }, [refresh])
  useEffect(() => {
    if (!cfg) return
    void sync()
    const onVisible = () => { if (document.visibilityState === 'visible') void sync() }
    document.addEventListener('visibilitychange', onVisible)
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void sync() }, 15000)
    return () => { document.removeEventListener('visibilitychange', onVisible); clearInterval(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg])

  if (!cfg) return <Setup done={setCfg} />

  const q = query.toLowerCase()
  const shown = clips.filter((c) => !q || c.title.toLowerCase().includes(q) || preview(c).toLowerCase().includes(q) || c.tags.some((t) => t.toLowerCase().includes(q)))

  async function act(run: () => Promise<unknown>, done?: string) {
    try { await run(); await refresh(); if (done) setStatus(done) } catch (e) { setStatus(errorText(e)) }
  }

  return (
    <main>
      <header>
        <input type="search" placeholder={`Search ${clips.length} clips`} value={query} onChange={(e) => setQuery(e.target.value)} />
        <button onClick={() => void sync()} disabled={syncing} aria-label="Sync">{syncing ? '…' : '⟳'}</button>
      </header>
      <div className="bar">
        <button onClick={() => void act(async () => addText(cfg, await navigator.clipboard.readText()), 'Added from phone clipboard')}>+ Add phone clipboard</button>
        <button className="ghost" onClick={() => { if (confirm('Disconnect and erase clips stored on this phone?')) { void clearAll().then(() => setCfg(null)) } }}>Disconnect</button>
      </div>
      {status && <p className="status">{status}</p>}
      <ul>
        {shown.map((clip) => (
          <li key={clip.id} className={open === clip.id ? 'open' : ''}>
            <div className="row" onClick={() => setOpen(open === clip.id ? '' : clip.id)}>
              <span className="kind">{clip.kind === 'text' ? 'T' : clip.kind === 'image' ? '▣' : '📄'}</span>
              <span className="title">{clip.title || preview(clip).slice(0, 80) || 'Image'}</span>
              {clip.kept && <span className="pin">📌</span>}
              <time>{new Date(clip.createdAt).toLocaleDateString()}</time>
            </div>
            {open === clip.id && (
              <div className="detail">
                {clip.content.kind === 'image' ? <ImageView clip={clip} /> : <pre>{preview(clip)}</pre>}
                {clip.tags.length > 0 && <p className="tags">{clip.tags.map((t) => `#${t}`).join(' ')}</p>}
                {clip.note && <p className="note">{clip.note}</p>}
                <div className="bar">
                  {clip.content.kind === 'text' && <button onClick={() => void act(() => navigator.clipboard.writeText(preview(clip)), 'Copied')}>Copy</button>}
                  <button className="danger" onClick={() => { if (confirm('Delete this clip on every device?')) void act(() => removeClip(cfg, clip.id), 'Deleted everywhere') }}>Delete</button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      {shown.length === 0 && <p className="status">{clips.length ? 'No matches' : 'No clips yet. Copy something on your desktop.'}</p>}
    </main>
  )
}
