import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { CircleAlert, LoaderCircle, Timer, Trash2 } from 'lucide-react'
import { create } from 'zustand'
import type { HistoryEntry, HistoryPage } from '@shared/api'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { CodeView } from '@/editor/CodeView'
import { focusEditor, insertStatement } from '@/editor/SqlEditor'
import { formatCount, formatDuration, plural } from '@/lib/format'
import { terminated, whenRan } from '@/lib/history'
import { tintStyle } from '@/lib/hues'
import { MOD, cn, isMac, shortcut } from '@/lib/utils'
import { useActiveTab, useStore } from '@/store'

interface HistoryState {
  /** The connection whose history is open. Null while it is closed. */
  connectionId: string | null
  show(connectionId: string): void
  hide(): void
}

export const useHistory = create<HistoryState>()((set) => ({
  connectionId: null,
  show: (connectionId) => set({ connectionId }),
  hide: () => set({ connectionId: null }),
}))

/** The shortcut that opens the history, as DataGrip has it. */
export const HISTORY_SHORTCUT = shortcut(MOD, isMac ? '⌥' : 'Alt', 'E')

/** How many statements the list holds. A search finds the rest. */
const SHOWN = 300

const exactly = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'medium' })

/** A statement on one line, for the list. */
function oneLine(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim()
}

function HistoryBrowser({ connectionId, onDone }: { connectionId: string; onDone(): void }) {
  const connection = useStore((state) => state.connections.find((each) => each.id === connectionId))
  const tab = useActiveTab()
  const [search, setSearch] = useState('')
  const [page, setPage] = useState<HistoryPage | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [selected, setSelected] = useState(0)
  const [clearing, setClearing] = useState(false)
  const asked = useRef(0)
  const list = useRef<HTMLDivElement>(null)

  const load = async () => {
    const ask = ++asked.current
    try {
      const answer = await window.api.history.list(connectionId, search, SHOWN)
      if (ask !== asked.current) return
      setPage(answer)
      setProblem(null)
      setSelected((at) => Math.max(0, Math.min(at, answer.entries.length - 1)))
    } catch (error) {
      if (ask === asked.current) setProblem((error as Error).message)
    }
  }

  useEffect(() => {
    setSelected(0)
    void load()
    // A new search starts at its newest statement.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, search])

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selected, page])

  const entries = page?.entries ?? []
  const entry: HistoryEntry | undefined = entries[selected]
  // A statement can go into the tab on show only when it is on this connection: the history is that tab's.
  const canInsert = tab?.connectionId === connectionId

  const insert = (chosen: HistoryEntry) => {
    if (!canInsert) return openInNewTab(chosen)
    insertStatement(chosen.sql)
    onDone()
  }

  const openInNewTab = (chosen: HistoryEntry) => {
    useStore.getState().newTab(chosen.connectionId, { database: chosen.database, sql: terminated(chosen.sql) })
    onDone()
  }

  const remove = async (chosen: HistoryEntry) => {
    await window.api.history.remove(chosen.id).catch((error: Error) => setProblem(error.message))
    await load()
  }

  const clear = async () => {
    await window.api.history.clear(connectionId).catch((error: Error) => setProblem(error.message))
    setClearing(false)
    await load()
  }

  const onKeyDown = (event: KeyboardEvent, fromList: boolean) => {
    const move = (to: number) => {
      event.preventDefault()
      setSelected(Math.max(0, Math.min(entries.length - 1, to)))
    }
    if (event.key === 'ArrowDown') move(selected + 1)
    else if (event.key === 'ArrowUp') move(selected - 1)
    else if (event.key === 'PageDown') move(selected + 10)
    else if (event.key === 'PageUp') move(selected - 10)
    else if (fromList && event.key === 'Home') move(0)
    else if (fromList && event.key === 'End') move(entries.length - 1)
    else if (event.key === 'Enter' && entry) {
      event.preventDefault()
      if (event.shiftKey) openInNewTab(entry)
      else insert(entry)
    } else if (fromList && event.key === 'Delete' && entry) {
      event.preventDefault()
      void remove(entry)
    }
  }

  const optionId = (at: number) => `history-entry-${at}`
  const total = page?.total ?? 0

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-tint style={connection ? tintStyle(connection.hue) : undefined}>
      <div className="relative border-b border-border px-5 pb-3.5 pt-5">
        <span className="absolute inset-x-0 top-0 h-0.5 rounded-t-lg bg-tint" />
        <DialogTitle>Query history</DialogTitle>
        <DialogDescription className="mt-1">
          What was run on {connection?.name ?? 'this connection'}, newest first. Only the SQL is kept, on this computer,
          and never what it returned.
        </DialogDescription>
        {connection && !connection.keepHistory && (
          <p className="mt-1.5 text-[12px] leading-snug text-foreground">
            This connection is set to keep no history. Anything listed was kept before that was turned off.
          </p>
        )}
        <Input
          autoFocus
          className="mt-3"
          role="combobox"
          aria-label="Search the history"
          aria-expanded="true"
          aria-controls="history-entries"
          aria-activedescendant={entry ? optionId(selected) : undefined}
          placeholder="Search the history"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => onKeyDown(event, false)}
        />
      </div>

      <div
        ref={list}
        id="history-entries"
        role="listbox"
        aria-label="Statements"
        tabIndex={-1}
        className="min-h-0 flex-1 overflow-y-auto py-1 outline-none"
        onKeyDown={(event) => onKeyDown(event, true)}
      >
        {page === null && !problem && (
          <p className="flex items-center gap-1.5 px-5 py-3 text-[12.5px] text-muted-foreground">
            <LoaderCircle className="size-3.5 animate-spin" />
            Reading the history…
          </p>
        )}
        {page !== null && entries.length === 0 && (
          <p className="px-5 py-3 text-[12.5px] text-muted-foreground">
            {search.trim()
              ? `No statement here holds ${search.trim().split(/\s+/).length > 1 ? 'all of ' : ''}“${search.trim()}”.`
              : connection?.keepHistory === false
                ? 'Nothing is kept for this connection.'
                : 'The history of this connection is empty. What you run in a query tab is kept here.'}
          </p>
        )}
        {entries.map((item, at) => (
          <div
            key={item.id}
            id={optionId(at)}
            role="option"
            aria-selected={at === selected}
            title={exactly.format(item.ranAt)}
            onMouseDown={() => setSelected(at)}
            onDoubleClick={() => insert(item)}
            className={cn(
              'group mx-1.5 flex h-7 cursor-default items-center gap-2 rounded-sm px-2.5 text-[12.5px]',
              at === selected ? 'bg-tint-soft' : 'hover:bg-muted',
            )}
          >
            {item.failed ? (
              <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-label="Failed" />
            ) : (
              <span className="size-3.5 shrink-0" />
            )}
            {item.explainAnalyze && (
              <span
                className="flex shrink-0 items-center gap-1 rounded-sm border border-border px-1 text-[11px] leading-4 text-muted-foreground"
                title="Explain Analyze ran this statement to measure it"
              >
                <Timer className="size-3" />
                Explain Analyze
              </span>
            )}
            <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{oneLine(item.sql)}</span>
            {item.database && <span className="max-w-[140px] shrink-0 truncate text-muted-foreground">{item.database}</span>}
            <span className="w-16 shrink-0 text-right tabular-nums text-faint">{formatDuration(item.durationMs)}</span>
            <span className="w-[108px] shrink-0 text-right tabular-nums text-muted-foreground">{whenRan(item.ranAt)}</span>
            <button
              type="button"
              title="Remove from the history (Delete)"
              aria-label="Remove from the history"
              onMouseDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              // Enter or Space on the button removes, and must not reach the list, where Enter inserts.
              onKeyDown={(event) => event.stopPropagation()}
              onClick={() => void remove(item)}
              className={cn(
                'flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground',
                at === selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
              )}
            >
              <Trash2 className="size-3" />
            </button>
          </div>
        ))}
      </div>

      {entry && (
        <div className="h-[132px] shrink-0 border-t border-border bg-background px-3 py-2">
          <CodeView value={entry.sql} language="sql" />
        </div>
      )}

      {problem && (
        <p className="selectable flex items-start gap-1.5 border-t border-border px-5 py-2 text-[12px] text-destructive" role="alert">
          <CircleAlert className="mt-px size-3.5 shrink-0" />
          {problem}
        </p>
      )}

      <div className="flex items-center gap-2 border-t border-border px-5 py-3">
        {clearing ? (
          <>
            <span className="text-[12.5px] text-foreground">Remove every statement kept for this connection?</span>
            <Button size="lg" onClick={() => setClearing(false)}>
              Keep them
            </Button>
            <Button size="lg" variant="danger" onClick={() => void clear()}>
              Clear the history
            </Button>
          </>
        ) : (
          <>
            <Button
              size="lg"
              variant="ghost"
              disabled={page === null || (total === 0 && search.trim() === '')}
              onClick={() => setClearing(true)}
            >
              Clear…
            </Button>
            <span className="text-[12px] tabular-nums text-muted-foreground">
              {page === null
                ? ''
                : total > entries.length
                  ? `The newest ${formatCount(entries.length)} of ${formatCount(total)}. Search to find the rest.`
                  : plural(total, 'statement')}
            </span>
          </>
        )}
        <div className="flex-1" />
        {!clearing && (
          <>
            <Button size="lg" disabled={!entry} title="Open it in a new tab (Shift+Enter)" onClick={() => entry && openInNewTab(entry)}>
              Open in new tab
            </Button>
            {canInsert && (
              <Button
                size="lg"
                variant="primary"
                disabled={!entry}
                title="Put it in this tab at the cursor (Enter)"
                onClick={() => entry && insert(entry)}
              >
                Insert
              </Button>
            )}
          </>
        )}
      </div>
    </div>
  )
}

/** The statements run on a connection, to search and to bring back into a tab. */
export function HistoryDialog() {
  const connectionId = useHistory((state) => state.connectionId)
  const { hide } = useHistory.getState()

  return (
    <Dialog open={connectionId !== null} onOpenChange={(open) => !open && hide()}>
      <DialogContent
        className="flex h-[min(640px,calc(100vh-64px))] w-[860px] flex-col"
        // Back to the editor, where the statement went.
        onCloseAutoFocus={(event) => (event.preventDefault(), focusEditor())}
      >
        {connectionId !== null && <HistoryBrowser connectionId={connectionId} onDone={hide} />}
      </DialogContent>
    </Dialog>
  )
}
