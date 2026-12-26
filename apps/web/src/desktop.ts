import { invoke } from '@tauri-apps/api/core'

export type Kind = 'text' | 'image' | 'file'

export interface Clip {
  id: string
  kind: Kind
  source_app: string | null
  created_at: number
  kept: boolean
  title: string
  tags: string[]
  note: string
  is_secret: boolean
}

export interface BoardList { id: string; name: string; clips: string[] }
export interface Board { id: string; name: string; lists: BoardList[] }
export type BoardEdit =
  | { type: 'addBoard'; name: string }
  | { type: 'renameBoard'; board: string; name: string }
  | { type: 'deleteBoard'; board: string }
  | { type: 'addList'; board: string; name: string }
  | { type: 'renameList'; list: string; name: string }
  | { type: 'deleteList'; list: string }
  | { type: 'place'; clips: string[]; list: string; before: string | null; from: string | null }
  | { type: 'takeOff'; clip: string; list: string }

export type Preview =
  | { kind: 'text' | 'image'; value: string }
  | { kind: 'file'; value: string[] }
  | { kind: 'secret' }

export interface Settings {
  text: boolean
  images: boolean
  files: boolean
  paused: boolean
  maxBytes: number
  ollamaUrl: string
  model: string
  provider: Provider
  apiBase: string
  apiModel: string
  startAtLogin: boolean
  keepInTaskbar: boolean
  blockedApps: string[]
}

export type Provider = 'ollama' | 'deepseek' | 'openai' | 'openrouter' | 'groq' | 'custom'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface Status {
  ready: boolean
  error: string | null
  captureError: string | null
  ocrError: string | null
  settings: Settings
}

export interface SyncStatus {
  connected: boolean
  paused: boolean
  error: string | null
}

export const desktop = {
  syncStatus: () => invoke<SyncStatus>('sync_status'),
  configureSync: (origin: string, syncKey: string, token: string) => invoke<void>('configure_sync', { origin, syncKey, token }),
  pauseSync: (paused: boolean) => invoke<void>('pause_sync', { paused }),
  status: () => invoke<Status>('status'),
  initialize: (passphrase: string) => invoke<void>('initialize', { passphrase }),
  search: (query: string, pinned: boolean) => invoke<Clip[]>('search', { query, pinned }),
  preview: (id: string) => invoke<Preview>('preview', { id }),
  copy: (id: string, paste: boolean) => invoke<void>('copy', { id, paste }),
  keep: (id: string, kept: boolean) => invoke<void>('keep', { id, kept }),
  remove: (id: string) => invoke<void>('remove', { id }),
  setTags: (id: string, tags: string[]) => invoke<void>('set_clip_tags', { id, tags }),
  setNote: (id: string, note: string) => invoke<void>('set_clip_note', { id, note }),
  tags: () => invoke<[string, number][]>('tags'),
  imageText: (id: string) => invoke<string | null>('image_text', { id }),
  copyImageText: (id: string) => invoke<void>('copy_image_text', { id }),
  boards: () => invoke<Board[]>('boards'),
  boardClips: (id: string) => invoke<Clip[]>('board_clips', { id }),
  editBoards: (edit: BoardEdit) => invoke<Board[]>('edit_boards', { edit }),
  saveOut: (id: string) => invoke<string>('save_out', { id }),
  combine: (ids: string[], separator: string) => invoke<void>('copy_combined', { ids, separator }),
  save: (settings: Settings) => invoke<void>('save_settings', { settings }),
  ai: (id: string, action: 'tag' | 'summarize') => invoke<void>('run_ai', { id, action }),
  chat: (request: string, messages: ChatMessage[], includeClips: number) => invoke<string>('ai_chat', { request, messages, includeClips }),
  setAiKey: (provider: Provider, key: string) => invoke<void>('set_ai_key', { provider, key }),
  aiKeyStatus: () => invoke<Record<string, boolean>>('ai_key_status'),
  dismiss: () => invoke<void>('dismiss'),
}
