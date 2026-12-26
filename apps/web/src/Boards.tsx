import { useEffect, useState } from 'react'
import type { DragEvent, FormEvent, ReactNode } from 'react'
import { File, LockKeyhole, Plus, Trash2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { desktop } from './desktop'
import type { Board, BoardEdit, BoardList, Clip } from './desktop'

const DRAG_TYPE = 'application/x-clipsync-clips'
type Dragged = { clips: string[]; from: string | null }

// eslint-disable-next-line react-refresh/only-export-components
export function startDrag(event: DragEvent, clips: string[], from: string | null = null) {
  event.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ clips, from } satisfies Dragged))
  event.dataTransfer.effectAllowed = 'move'
}

/** Anything clips can be dropped on. */
export function DropArea({ className, overClassName = 'ring-2 ring-primary', onDropClips, children }: {
  className?: string; overClassName?: string; onDropClips: (dragged: Dragged) => void; children: ReactNode
}) {
  const [over, setOver] = useState(false)
  return (
    <div className={cn(className, over && overClassName)}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(DRAG_TYPE)) return
        event.preventDefault()
        event.stopPropagation()
        event.dataTransfer.dropEffect = 'move'
        setOver(true)
      }}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false) }}
      onDrop={(event) => {
        setOver(false)
        const data = event.dataTransfer.getData(DRAG_TYPE)
        if (!data) return
        event.preventDefault()
        event.stopPropagation()
        onDropClips(JSON.parse(data) as Dragged)
      }}>{children}</div>
  )
}

export function NameForm({ label, initial = '', onSave, onCancel }: {
  label: string; initial?: string; onSave: (name: string) => void; onCancel: () => void
}) {
  return (
    <form className="flex-1" onSubmit={(event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      const name = String(new FormData(event.currentTarget).get('name') ?? '').trim()
      if (name) onSave(name)
      else onCancel()
    }}>
      <Input autoFocus name="name" aria-label={label} placeholder={label} defaultValue={initial} maxLength={100} className="h-8"
        onBlur={onCancel} onKeyDown={(event) => { if (event.key === 'Escape') onCancel() }} />
    </form>
  )
}

/** A button that asks once more before it deletes. */
function DeleteButton({ label, confirm, onDelete }: { label: string; confirm: string; onDelete: () => void }) {
  const [asking, setAsking] = useState(false)
  return (
    <Button type="button" size="sm" variant={asking ? 'destructive' : 'ghost'} aria-label={asking ? confirm : label}
      onBlur={() => setAsking(false)} onClick={() => { if (asking) onDelete(); setAsking(!asking) }}>
      {asking ? confirm : <Trash2 />}
    </Button>
  )
}

function Picture({ id }: { id: string }) {
  const [source, setSource] = useState('')
  useEffect(() => {
    let stale = false
    void desktop.preview(id).then((preview) => { if (!stale && preview.kind === 'image') setSource(preview.value) }).catch(() => {})
    return () => { stale = true }
  }, [id])
  return source ? <img src={source} alt="" draggable={false} className="mb-1 max-h-32 rounded object-contain" /> : null
}

function Card({ clip, list, lists, edit, copy }: {
  clip: Clip; list: BoardList; lists: BoardList[]; edit: (edit: BoardEdit) => void; copy: (clip: Clip) => void
}) {
  return (
    <li><DropArea overClassName="border-t-2 border-primary" className="pt-2"
      onDropClips={({ clips, from }) => edit({ type: 'place', clips, list: list.id, before: clip.id, from })}>
      <div className="group relative rounded-md border bg-background text-sm hover:border-primary">
        <button type="button" draggable onDragStart={(event) => startDrag(event, [clip.id], list.id)}
          className="block w-full cursor-grab select-none p-2 text-left" title="Copy" onClick={() => copy(clip)}>
          {clip.kind === 'image' && !clip.is_secret && <Picture id={clip.id} />}
          <span className="line-clamp-3 break-words pr-5">
            {clip.is_secret && <LockKeyhole size={13} className="mr-1 inline" />}
            {clip.kind === 'file' && <File size={13} className="mr-1 inline" />}
            {clip.title}
          </span>
          {clip.note && <span className="mt-1 line-clamp-2 break-words text-xs text-muted-foreground">{clip.note}</span>}
        </button>
        <button type="button" title="Take off this board" aria-label={`Take ${clip.title} off ${list.name}`}
          className="absolute right-1 top-1 rounded p-1 text-muted-foreground opacity-0 hover:bg-accent focus:opacity-100 group-hover:opacity-100"
          onClick={() => edit({ type: 'takeOff', clip: clip.id, list: list.id })}><X size={13} /></button>
        {lists.length > 1 && (
          <select aria-label={`Move ${clip.title}`} value="" className="mx-2 mb-2 h-6 w-[calc(100%-1rem)] rounded border bg-background text-xs text-muted-foreground opacity-0 focus:opacity-100 group-hover:opacity-100"
            onChange={(event) => edit({ type: 'place', clips: [clip.id], list: event.target.value, before: null, from: list.id })}>
            <option value="" disabled>Move to…</option>
            {lists.filter((other) => other.id !== list.id).map((other) => <option key={other.id} value={other.id}>{other.name}</option>)}
          </select>
        )}
      </div>
    </DropArea></li>
  )
}

export function BoardView({ board, version, edit, copy }: {
  board: Board; version: number; edit: (edit: BoardEdit) => void; copy: (clip: Clip) => void
}) {
  const [clips, setClips] = useState(new Map<string, Clip>())
  const [naming, setNaming] = useState('')
  useEffect(() => {
    let stale = false
    void desktop.boardClips(board.id).then((items) => { if (!stale) setClips(new Map(items.map((item) => [item.id, item]))) }).catch(() => {})
    return () => { stale = true }
  }, [board, version])

  function save(change: BoardEdit) {
    setNaming('')
    edit(change)
  }

  return (
    <section aria-label={`Board ${board.name}`} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div className="flex items-center gap-2">
        {naming === board.id ? (
          <NameForm label="Board name" initial={board.name} onCancel={() => setNaming('')}
            onSave={(name) => save({ type: 'renameBoard', board: board.id, name })} />
        ) : (
          <button type="button" title="Rename" className="min-w-0 flex-1 truncate rounded px-1 text-left font-semibold hover:bg-accent" onClick={() => setNaming(board.id)}>{board.name}</button>
        )}
        {naming === 'new' ? (
          <NameForm label="List name" onCancel={() => setNaming('')} onSave={(name) => save({ type: 'addList', board: board.id, name })} />
        ) : <Button size="sm" variant="outline" onClick={() => setNaming('new')}><Plus /> Add list</Button>}
        <DeleteButton label="Delete board" confirm="Delete board, keep clips" onDelete={() => edit({ type: 'deleteBoard', board: board.id })} />
      </div>
      <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto pb-1">
        {board.lists.length === 0 && <p className="text-sm text-muted-foreground">Add a list to start sorting.</p>}
        {board.lists.map((list) => (
          <DropArea key={list.id} className="flex w-56 shrink-0 flex-col rounded-lg border bg-card p-2"
            onDropClips={({ clips: dropped, from }) => edit({ type: 'place', clips: dropped, list: list.id, before: null, from })}>
            <div className="flex items-center gap-1">
              {naming === list.id ? (
                <NameForm label="List name" initial={list.name} onCancel={() => setNaming('')}
                  onSave={(name) => save({ type: 'renameList', list: list.id, name })} />
              ) : (
                <button type="button" title="Rename" className="min-w-0 flex-1 truncate rounded px-1 text-left text-sm font-medium hover:bg-accent" onClick={() => setNaming(list.id)}>
                  {list.name} <span className="text-xs text-muted-foreground">{list.clips.length}</span>
                </button>
              )}
              <DeleteButton label={`Delete list ${list.name}`} confirm="Delete list" onDelete={() => edit({ type: 'deleteList', list: list.id })} />
            </div>
            <ul aria-label={list.name} className="min-h-24 flex-1 overflow-y-auto">
              {list.clips.length === 0 && <li className="p-2 text-xs text-muted-foreground">Drag clips here.</li>}
              {list.clips.map((id) => {
                const clip = clips.get(id)
                return clip && <Card key={id} clip={clip} list={list} lists={board.lists} edit={edit} copy={copy} />
              })}
            </ul>
          </DropArea>
        ))}
      </div>
    </section>
  )
}
