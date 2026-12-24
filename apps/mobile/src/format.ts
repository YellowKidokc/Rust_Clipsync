// Browser implementation of the ClipSync relay format.
// Envelope: crates/clip-crypto/FORMAT.md. Payload: bincode 1.x, fixint, little-endian,
// matching `Message` in crates/clip-core/src/sync.rs. Keep the two in lockstep.
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'

export type Content =
  | { kind: 'text'; text: string }
  | { kind: 'image'; width: number; height: number; rgba: Uint8Array }
  | { kind: 'file'; files: { name: string; bytes: Uint8Array }[] }

export interface Clip {
  id: string
  kind: 'text' | 'image' | 'file'
  sourceApp: string | null
  createdAt: number
  kept: boolean
  title: string
  tags: string[]
  note: string
  isSecret: boolean
  content: Content
}

type Stamp = [bigint, string]
export type Change =
  | { type: 'save'; clip: Clip; versions: [Stamp, Stamp, Stamp] }
  | { type: 'delete'; id: string }
export interface Message { clock: bigint; change: Change }

const KINDS = ['text', 'image', 'file'] as const
const utf8 = new TextEncoder()
const fromUtf8 = new TextDecoder('utf-8', { fatal: true })

class Reader {
  private view: DataView
  private bytes: Uint8Array
  private at = 0
  constructor(bytes: Uint8Array) {
    this.bytes = bytes
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  private need(n: number) { if (this.at + n > this.bytes.length) throw new Error('Truncated payload') }
  u8() { this.need(1); return this.bytes[this.at++] }
  bool() { const v = this.u8(); if (v > 1) throw new Error('Invalid bool'); return v === 1 }
  u32() { this.need(4); const v = this.view.getUint32(this.at, true); this.at += 4; return v }
  u64() { this.need(8); const v = this.view.getBigUint64(this.at, true); this.at += 8; return v }
  i64() { this.need(8); const v = this.view.getBigInt64(this.at, true); this.at += 8; return v }
  len() { const v = this.u64(); if (v > BigInt(this.bytes.length)) throw new Error('Invalid length'); return Number(v) }
  bytesField() { const n = this.len(); this.need(n); const v = this.bytes.slice(this.at, this.at + n); this.at += n; return v }
  string() { return fromUtf8.decode(this.bytesField()) }
  done() { if (this.at !== this.bytes.length) throw new Error('Trailing payload bytes') }
}

class Writer {
  private parts: Uint8Array[] = []
  private raw(bytes: Uint8Array) { this.parts.push(bytes) }
  u8(v: number) { this.raw(Uint8Array.of(v)) }
  bool(v: boolean) { this.u8(v ? 1 : 0) }
  u32(v: number) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); this.raw(b) }
  u64(v: bigint) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); this.raw(b) }
  i64(v: bigint) { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, v, true); this.raw(b) }
  bytesField(v: Uint8Array) { this.u64(BigInt(v.length)); this.raw(v) }
  string(v: string) { this.bytesField(utf8.encode(v)) }
  finish() {
    const out = new Uint8Array(this.parts.reduce((n, p) => n + p.length, 0))
    let at = 0
    for (const p of this.parts) { out.set(p, at); at += p.length }
    return out
  }
}

function readClip(r: Reader): Clip {
  const id = r.string()
  const kind = KINDS[r.u32()]
  if (!kind) throw new Error('Invalid kind')
  const sourceApp = r.u8() === 1 ? r.string() : null
  const createdAt = Number(r.u64())
  const kept = r.bool()
  const title = r.string()
  const tags = Array.from({ length: r.len() }, () => r.string())
  const note = r.string()
  const isSecret = r.bool()
  let content: Content
  switch (r.u32()) {
    case 0: content = { kind: 'text', text: r.string() }; break
    case 1: content = { kind: 'image', width: Number(r.u64()), height: Number(r.u64()), rgba: r.bytesField() }; break
    case 2: content = { kind: 'file', files: Array.from({ length: r.len() }, () => ({ name: r.string(), bytes: r.bytesField() })) }; break
    default: throw new Error('Invalid content')
  }
  return { id, kind, sourceApp, createdAt, kept, title, tags, note, isSecret, content }
}

function writeClip(w: Writer, c: Clip) {
  w.string(c.id)
  w.u32(KINDS.indexOf(c.kind))
  if (c.sourceApp === null) w.u8(0); else { w.u8(1); w.string(c.sourceApp) }
  w.u64(BigInt(c.createdAt))
  w.bool(c.kept)
  w.string(c.title)
  w.u64(BigInt(c.tags.length)); c.tags.forEach((t) => w.string(t))
  w.string(c.note)
  w.bool(c.isSecret)
  const k = c.content
  if (k.kind === 'text') { w.u32(0); w.string(k.text) }
  else if (k.kind === 'image') { w.u32(1); w.u64(BigInt(k.width)); w.u64(BigInt(k.height)); w.bytesField(k.rgba) }
  else { w.u32(2); w.u64(BigInt(k.files.length)); k.files.forEach((f) => { w.string(f.name); w.bytesField(f.bytes) }) }
}

export function decodeMessage(bytes: Uint8Array): Message {
  const r = new Reader(bytes)
  const clock = r.i64()
  let change: Change
  const tag = r.u32()
  if (tag === 0) {
    const clip = readClip(r)
    const stamp = (): Stamp => [r.i64(), r.string()]
    change = { type: 'save', clip, versions: [stamp(), stamp(), stamp()] }
  } else if (tag === 1) change = { type: 'delete', id: r.string() }
  else throw new Error('Invalid change')
  r.done()
  return { clock, change }
}

export function encodeMessage(m: Message): Uint8Array {
  const w = new Writer()
  w.i64(m.clock)
  if (m.change.type === 'save') {
    w.u32(0); writeClip(w, m.change.clip)
    for (const [n, s] of m.change.versions) { w.i64(n); w.string(s) }
  } else { w.u32(1); w.string(m.change.id) }
  return w.finish()
}

export function hex(bytes: Uint8Array) { return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('') }
export function unhex(value: string) {
  if (!/^([0-9a-f]{2})*$/i.test(value)) throw new Error('Invalid hex')
  return Uint8Array.from(value.match(/../g) ?? [], (b) => parseInt(b, 16))
}

export function parseSyncKey(value: string) {
  const m = /^cskey_([0-9a-f]{64})$/.exec(value.trim())
  if (!m) throw new Error('Paste the sync key that starts with cskey_')
  return unhex(m[1])
}

export async function accountId(key: Uint8Array) {
  const data = new Uint8Array([...utf8.encode('clipsync-account-v1:'), ...key])
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)))
}

const aad = (account: string, device: string, op: string) => utf8.encode(`clipsync-relay-v1/${account}/${device}/${op}`)

export function open(key: Uint8Array, aadBytes: Uint8Array, envelope: Uint8Array) {
  if (envelope.length < 41 || envelope[0] !== 1) throw new Error('Unsupported envelope')
  return xchacha20poly1305(key, envelope.subarray(1, 25), aadBytes).decrypt(envelope.subarray(25))
}

export function seal(key: Uint8Array, aadBytes: Uint8Array, plaintext: Uint8Array, nonce = crypto.getRandomValues(new Uint8Array(24))) {
  const sealed = xchacha20poly1305(key, nonce, aadBytes).encrypt(plaintext)
  return new Uint8Array([1, ...nonce, ...sealed])
}

export const openEvent = (key: Uint8Array, account: string, device: string, op: string, body: Uint8Array) =>
  decodeMessage(open(key, aad(account, device, op), body))
export const sealEvent = (key: Uint8Array, account: string, device: string, op: string, m: Message) =>
  seal(key, aad(account, device, op), encodeMessage(m))

// ULID (Crockford base32, 48-bit ms timestamp + 80 random bits), monotonic enough for one device.
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export function ulid(now = Date.now()) {
  let time = ''
  for (let t = now, i = 0; i < 10; i++) { time = B32[t % 32] + time; t = Math.floor(t / 32) }
  const rand = crypto.getRandomValues(new Uint8Array(16))
  return time + Array.from(rand, (b) => B32[b % 32]).join('')
}

// Port of crates/clip-core/src/secret.rs. The desktop and NAS reject relay events whose
// clips look secret, so the phone must never upload one. Keep the rules identical: both
// sides are tested against crates/clip-core/secret-cases.json.
const KNOWN = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|\b(?:cs(?:key|dev)_[a-f0-9]{64}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{35}|xox[baprs]-[A-Za-z0-9-]{10,})\b|\b(?:password|passphrase|passwd|pwd)\s*[:=]\s*\S/i
const LABELLED = /(?:\b|_)(?:api[_ -]?key|secret|token)["']?\s*[:=]\s*["']?([A-Za-z0-9_+/=.-]{8,})/gi
const SECRET_URL = /:\/\/[^\s/@:]*:[^\s/@]+@|[?&#;](?:[a-z0-9_-]*(?:token|secret|signature|password|passwd|api[_-]?key)|key|sig|auth|pwd)=[^&#\s]{8,}|hooks\.slack\.com\/services\/|\/api\/webhooks\/[0-9]+\//i
const URL_TEXT = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>"'`]+/gi
const TOKEN = /[A-Za-z0-9_+/=-]{24,}/g
const CARD = /[0-9](?:[ -]?[0-9])+/g

function looksRandom(token: string): boolean {
  if (!/[0-9]/.test(token) || !/[A-Za-z]/.test(token)) return false
  const counts = new Map<string, number>()
  for (const ch of token) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let entropy = 0
  for (const n of counts.values()) { const p = n / token.length; entropy -= p * Math.log2(p) }
  const classes = [...token].filter((c) => /[A-Za-z0-9]/.test(c)).map((c) => (/[0-9]/.test(c) ? 2 : /[A-Z]/.test(c) ? 1 : 0))
  const switches = classes.filter((c, i) => i > 0 && c !== classes[i - 1]).length
  return entropy >= 4.2 && switches * 10 >= classes.length * 3
}

export function isSecret(input: string): boolean {
  if (KNOWN.test(input) || SECRET_URL.test(input)) return true
  for (const [, value] of input.matchAll(LABELLED)) if (/[0-9]/.test(value)) return true
  const text = input.replace(URL_TEXT, ' ')
  for (const [m] of text.matchAll(TOKEN)) if (looksRandom(m)) return true
  for (const [m] of text.matchAll(CARD)) {
    const digits = [...m].filter((c) => c >= '0' && c <= '9').map(Number)
    if (digits.length < 13 || digits.length > 19 || digits.every((n) => n === digits[0])) continue
    const sum = digits.reverse().reduce((s, n, i) => s + (i % 2 === 0 ? n : n * 2 - (n > 4 ? 9 : 0)), 0)
    if (sum % 10 === 0) return true
  }
  return false
}
