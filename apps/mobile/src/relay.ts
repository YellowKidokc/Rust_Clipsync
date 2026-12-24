// Relay client + on-device store (IndexedDB). Everything stays encrypted in transit and on
// Cloudflare; plaintext exists only in this browser's IndexedDB.
import { accountId, isSecret, openEvent, parseSyncKey, sealEvent, ulid } from './format'
import type { Clip, Message } from './format'

export interface Config { origin: string; syncKey: string; token: string; keep: number }
interface Meta { cursor: number; clock: string; device: string; account: string }

const DB = 'clipsync-mobile'
function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1)
    req.onupgradeneeded = () => {
      const d = req.result
      d.createObjectStore('clips', { keyPath: 'id' })
      d.createObjectStore('tombstones')
      d.createObjectStore('meta')
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}
function tx<T>(stores: string[], mode: IDBTransactionMode, run: (t: IDBTransaction) => IDBRequest<T> | void): Promise<T | undefined> {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode)
    const req = run(t)
    t.oncomplete = () => resolve(req ? req.result : undefined)
    t.onerror = () => reject(t.error)
  }))
}

export const loadConfig = (): Config | null => JSON.parse(localStorage.getItem('clipsync-config') ?? 'null')
export const clearAll = async () => { localStorage.removeItem('clipsync-config'); indexedDB.deleteDatabase(DB) }

async function meta(): Promise<Meta | undefined> { return tx(['meta'], 'readonly', (t) => t.objectStore('meta').get('meta')) }
async function setMeta(m: Meta) { await tx(['meta'], 'readwrite', (t) => { t.objectStore('meta').put(m, 'meta') }) }

export async function listClips(): Promise<Clip[]> {
  const all = (await tx<Clip[]>(['clips'], 'readonly', (t) => t.objectStore('clips').getAll())) ?? []
  return all.sort((a, b) => b.createdAt - a.createdAt)
}

function base(origin: string) {
  const url = new URL(origin)
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') throw new Error('Use an https relay URL')
  return url.origin
}

async function call(cfg: Config, path: string, init: RequestInit = {}) {
  const res = await fetch(base(cfg.origin) + path, { ...init, headers: { ...init.headers, Authorization: `Bearer ${cfg.token}` }, cache: 'no-store' })
  if (!res.ok) throw new Error(`Relay ${res.status}: ${(await res.text()).slice(0, 200)}`)
  return res
}

export async function connect(cfg: Config) {
  const key = parseSyncKey(cfg.syncKey)
  if (!/^csdev_[0-9a-f]{64}$/.test(cfg.token.trim())) throw new Error('Paste the device token that starts with csdev_')
  cfg = { ...cfg, token: cfg.token.trim(), syncKey: cfg.syncKey.trim() }
  const session = await (await call(cfg, '/v1/session')).json() as { account: string; device: string; archiveOnly?: boolean }
  if (session.archiveOnly) throw new Error('That is the NAS archive token. Provision a separate phone token')
  if (session.account !== await accountId(key)) throw new Error('This sync key does not belong to that device token')
  localStorage.setItem('clipsync-config', JSON.stringify(cfg))
  const existing = await meta()
  if (!existing || existing.account !== session.account) {
    await clearStores()
    await setMeta({ cursor: 0, clock: '0', device: session.device, account: session.account })
  }
}

async function clearStores() {
  await tx(['clips', 'tombstones', 'meta'], 'readwrite', (t) => {
    for (const s of ['clips', 'tombstones', 'meta']) t.objectStore(s).clear()
  })
}

async function apply(m: Message) {
  await tx(['clips', 'tombstones'], 'readwrite', (t) => {
    const clips = t.objectStore('clips')
    const tombs = t.objectStore('tombstones')
    if (m.change.type === 'delete') {
      clips.delete(m.change.id)
      tombs.put(true, m.change.id)
    } else {
      const clip = m.change.clip
      const check = tombs.get(clip.id)
      check.onsuccess = () => { if (!check.result) clips.put(clip) }
    }
  })
}

/** Pull new events; returns how many were applied. */
export async function pull(cfg: Config): Promise<number> {
  const key = parseSyncKey(cfg.syncKey)
  let m = await meta()
  if (!m) throw new Error('Connect first')
  let applied = 0
  for (;;) {
    const events = await (await call(cfg, `/v1/events?after=${m.cursor}`)).json() as { seq: number; device: string; op: string; size: number }[]
    if (events.length === 0) break
    for (const e of events) {
      const body = new Uint8Array(await (await call(cfg, `/v1/events/${e.device}/${e.op}`)).arrayBuffer())
      if (body.length !== e.size) throw new Error('Relay payload size mismatch')
      try {
        const message = openEvent(key, m.account, e.device, e.op, body)
        await apply(message)
        if (message.clock > BigInt(m.clock)) m = { ...m, clock: message.clock.toString() }
        applied++
      } catch (error) {
        console.warn('Skipped unreadable event', e.seq, error)
      }
      m = { ...m, cursor: e.seq }
      await setMeta(m)
    }
    if (events.length < 50) break
  }
  await prune(cfg.keep)
  return applied
}

/** Keep the newest `keep` clips plus pinned ones on the phone. Cloudflare/NAS still have the rest. */
async function prune(keep: number) {
  const clips = await listClips()
  const drop = clips.filter((c) => !c.kept).slice(keep)
  if (drop.length) await tx(['clips'], 'readwrite', (t) => { for (const c of drop) t.objectStore('clips').delete(c.id) })
}

async function upload(cfg: Config, change: Message['change']) {
  const key = parseSyncKey(cfg.syncKey)
  const m = await meta()
  if (!m) throw new Error('Connect first')
  const clock = BigInt(m.clock) + 1n
  const op = ulid()
  const body = sealEvent(key, m.account, m.device, op, { clock, change })
  await call(cfg, `/v1/events/${op}`, { method: 'PUT', body, headers: { 'Content-Type': 'application/octet-stream' } })
  await setMeta({ ...m, clock: clock.toString() })
}

export async function addText(cfg: Config, text: string, sourceApp = 'phone') {
  if (!text.trim()) throw new Error('Nothing to add')
  if (isSecret(text)) throw new Error('That looks like a password or key. Secrets are never synced')
  if (new TextEncoder().encode(text).length > 10 * 1024 * 1024) throw new Error('Clip is too large')
  const clip: Clip = {
    id: ulid(), kind: 'text', sourceApp, createdAt: Date.now(), kept: false,
    title: text.trim().split('\n')[0].slice(0, 120), tags: [], note: '', isSecret: false,
    content: { kind: 'text', text },
  }
  await upload(cfg, { type: 'save', clip, versions: [[0n, ''], [0n, ''], [0n, '']] })
  await apply({ clock: 0n, change: { type: 'save', clip, versions: [[0n, ''], [0n, ''], [0n, '']] } })
}

export async function removeClip(cfg: Config, id: string) {
  await upload(cfg, { type: 'delete', id })
  await apply({ clock: 0n, change: { type: 'delete', id } })
}
