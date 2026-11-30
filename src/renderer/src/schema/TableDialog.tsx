import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, CircleAlert, Copy, Info, LoaderCircle, SquareTerminal, TriangleAlert } from 'lucide-react'
import { DRIVER_INFO, type SchemaChange, type SchemaPlan, type TableDefinition, type TableInfo, type TableRef } from '@shared/driver'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Input, Label } from '@/components/ui/input'
import { CodeView } from '@/editor/CodeView'
import { cn } from '@/lib/utils'
import { useStore, type SchemaOutcome } from '@/store'
import { ColumnsEditor } from './ColumnsEditor'
import { definitionOf, draftOf, newTableDraft, type TableDraft } from './drafts'
import { ForeignKeysEditor, IndexesEditor } from './KeysEditor'

const NO_TABLES: TableInfo[] = []

/** What is being edited: a table that exists, or one that is about to. */
export type TableTarget = { kind: 'create'; connectionId: string; database: string } | { kind: 'alter'; connectionId: string; table: TableRef }

/** Each statement is sent on its own. The semicolons are for reading, and for pasting elsewhere. */
export function scriptOf(statements: string[]): string {
  return statements.map((statement) => `${statement};`).join('\n\n')
}

type Section = 'columns' | 'indexes' | 'keys'

/** What the driver made of the draft as it stands. */
type Planned =
  | { state: 'working' }
  /** `of` is the draft these statements are for. Another draft has others. */
  | { state: 'ready'; plan: SchemaPlan; of: TableDraft }
  | { state: 'refused'; message: string }

/** What the window knows of the table as the database holds it. */
type Loaded =
  | { state: 'loading' }
  | { state: 'failed'; message: string }
  /** `before` is absent for a table that does not exist yet. */
  | { state: 'ready'; before?: TableDefinition; notes: string[] }

function Failure({ outcome, statements }: { outcome: Extract<SchemaOutcome, { ok: false }>; statements: string[] }) {
  const stopped = outcome.code === 'ER_QUERY_INTERRUPTED'
  const several = statements.length > 1
  return (
    <div className="flex items-start gap-2 text-destructive" role="alert">
      <CircleAlert className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 text-[12.5px]">
        <p className="font-medium">
          {outcome.done > 0
            ? `Statement ${outcome.done + 1} of ${statements.length} did not run. What came before it did, and stays.`
            : stopped
              ? 'Stopped. The table is as it was.'
              : 'The table was not changed.'}
        </p>
        {!stopped && (
          <p className="selectable mt-0.5">
            {outcome.message}
            {outcome.connectionLost && ' The connection to the server was lost.'}
          </p>
        )}
        {several && (
          <pre className="selectable mt-1.5 max-h-20 overflow-auto whitespace-pre-wrap break-words rounded-md border border-destructive/30 p-2 font-mono text-[11.5px] text-foreground">
            {statements[outcome.done]}
          </pre>
        )}
      </div>
    </div>
  )
}

/**
 * Changes a table, or makes a new one, without the statement being written by
 * hand. Everything done here is only a draft: the statement that would make it
 * so is shown as the draft changes, and nothing reaches the database until it
 * is applied.
 */
export function TableDialog({ target, onClose }: { target: TableTarget; onClose(): void }) {
  const { connectionId } = target
  const database = target.kind === 'create' ? target.database : target.table.database
  const connection = useStore((state) => state.connections.find((each) => each.id === connectionId))
  const tables = useStore((state) => state.live[connectionId]?.schemas[database]?.tables ?? NO_TABLES)
  const waitingTabs = useStore(
    (state) => state.tabs.filter((tab) => tab.connectionId === connectionId && tab.transaction).length,
  )
  const { describeTable, planSchemaChange, applySchemaChange, cancelSchemaChange, loadSchema, newTab } = useStore.getState()
  const hints = DRIVER_INFO[connection?.driver ?? 'mysql'].design

  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' })
  const [draft, setDraft] = useState<TableDraft | null>(null)
  const [section, setSection] = useState<Section>('columns')
  const [planned, setPlanned] = useState<Planned>({ state: 'working' })
  const [applying, setApplying] = useState(false)
  const [slow, setSlow] = useState(false)
  const [failure, setFailure] = useState<{ outcome: Extract<SchemaOutcome, { ok: false }>; statements: string[] } | null>(null)
  /** Set when the table turned out to be another than the one this window read, just before changing it. */
  const [changedSince, setChangedSince] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [copied, setCopied] = useState(false)
  /** Counts the times the table was read, so an answer that comes late is not taken for the latest. */
  const reads = useRef(0)
  /** The draft as it was when the table was read. Any other draft has been edited. */
  const untouched = useRef<TableDraft | null>(null)

  const read = async () => {
    const mine = ++reads.current
    setLoaded({ state: 'loading' })
    setFailure(null)
    setChangedSince(false)
    const start = (fresh: TableDraft) => {
      untouched.current = fresh
      setDraft(fresh)
    }
    if (target.kind === 'create') {
      start(newTableDraft(hints))
      setLoaded({ state: 'ready', notes: [] })
      return
    }
    try {
      const design = await describeTable(connectionId, target.table)
      if (mine !== reads.current) return
      start(draftOf(design.definition))
      setLoaded({ state: 'ready', before: design.definition, notes: design.notes })
    } catch (error) {
      if (mine === reads.current) setLoaded({ state: 'failed', message: error instanceof Error ? error.message : String(error) })
    }
  }

  useEffect(() => {
    void read()
    // The tables a foreign key can point at come from the tree, which may not have this database open.
    void loadSchema(connectionId, database)
    // Read once, for the table this window was opened on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const before = loaded.state === 'ready' ? loaded.before : undefined
  const change = useMemo((): SchemaChange | null => {
    if (!draft || loaded.state !== 'ready') return null
    const after = definitionOf(draft)
    if (target.kind === 'create') return { kind: 'create', database, table: after }
    return before ? { kind: 'alter', table: target.table, before, after } : null
    // The target is fixed for the life of the window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, loaded.state, before])

  // The statement follows the draft, a moment behind so that typing does not ask the driver for every letter.
  useEffect(() => {
    if (!change || !draft) return
    let late = false
    setPlanned({ state: 'working' })
    const timer = setTimeout(() => {
      planSchemaChange(connectionId, change).then(
        (plan) => !late && setPlanned({ state: 'ready', plan, of: draft }),
        (error: unknown) => !late && setPlanned({ state: 'refused', message: error instanceof Error ? error.message : String(error) }),
      )
    }, 180)
    return () => {
      late = true
      clearTimeout(timer)
    }
    // `draft` and `change` change together.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [change])

  // A change that waits says why it may be waiting, once it has waited a while.
  useEffect(() => {
    if (!applying) return setSlow(false)
    const timer = setTimeout(() => setSlow(true), 4_000)
    return () => clearTimeout(timer)
  }, [applying])

  const plan = planned.state === 'ready' && planned.of === draft ? planned.plan : null
  const statements = plan?.statements ?? []
  const script = scriptOf(statements)
  /**
   * The draft is a change to a table that is no longer what it was read as: part of a change
   * ran, or somebody else changed the table meanwhile. The statement was worked out from the
   * table as it was, so it is not run again until the table has been read again.
   */
  const outOfDate = changedSince || (failure !== null && failure.outcome.done > 0)
  const canApply = statements.length > 0 && !applying && !outOfDate

  const apply = async () => {
    if (!canApply) return
    setApplying(true)
    setFailure(null)
    // To change a column the statement says all of it again, as this window read it. If the table
    // was changed since, that would quietly put back what somebody else changed. So it is read once
    // more first, and the statement only runs on the table it was written for.
    if (target.kind === 'alter' && before) {
      const now = await describeTable(connectionId, target.table).catch(() => null)
      if (!now || JSON.stringify(now.definition) !== JSON.stringify(before)) {
        setApplying(false)
        setChangedSince(true)
        return
      }
    }
    const outcome = await applySchemaChange(connectionId, database, statements)
    setApplying(false)
    if (outcome.ok) onClose()
    else setFailure({ outcome, statements })
  }

  /** Closes the window, unless that would throw away a draft that changes something. */
  const leave = () => {
    if (applying) return
    const edited = draft !== null && draft !== untouched.current
    // Edited back to what the table is, there is nothing to lose.
    const nothingToLose = plan !== null && statements.length === 0
    if (edited && !nothingToLose) setLeaving(true)
    else onClose()
  }

  const edit = (next: TableDraft) => {
    setDraft(next)
    setLeaving(false)
    if (!outOfDate) setFailure(null)
  }

  const counts = draft && {
    columns: draft.columns.filter((each) => !each.dropped).length,
    indexes: draft.indexes.filter((each) => !each.dropped).length,
    keys: draft.foreignKeys.filter((each) => !each.dropped).length,
  }
  const sections: { id: Section; label: string }[] = [
    { id: 'columns', label: 'Columns' },
    { id: 'indexes', label: 'Keys and indexes' },
    { id: 'keys', label: 'Foreign keys' },
  ]
  const creating = target.kind === 'create'
  const title = creating ? 'New table' : `Modify ${target.table.table}`

  return (
    <Dialog open onOpenChange={(open) => !open && leave()}>
      <DialogContent
        aria-describedby={undefined}
        className="flex h-[min(760px,calc(100vh-40px))] w-[1060px] flex-col p-0"
        // A click beside the window is too easy to make to be taken as closing it.
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          const window = event.currentTarget as HTMLElement
          // A table that is still being read has nothing to type in yet, and the window itself takes the keyboard.
          ;(window.querySelector<HTMLElement>(creating ? '#table-name' : '[data-section]') ?? window).focus()
        }}
      >
        <div className="flex shrink-0 items-start gap-4 border-b border-border px-4 pb-3 pt-3.5">
          <div className="min-w-0 shrink-0">
            <DialogTitle>{title}</DialogTitle>
            <p className="mt-0.5 text-[12px] text-muted-foreground">
              in <span className="font-mono text-[11.5px]">{database}</span> on{' '}
              <span className="font-medium text-foreground">{connection?.name ?? 'this connection'}</span>
            </p>
          </div>
          {draft && (
            <>
              <div className="w-[220px] shrink-0">
                <Label htmlFor="table-name">Name</Label>
                <Input
                  id="table-name"
                  value={draft.name}
                  disabled={applying}
                  className="h-7 font-medium"
                  onChange={(event) => edit({ ...draft, name: event.target.value })}
                />
              </div>
              <div className="min-w-0 flex-1">
                <Label htmlFor="table-comment">Comment</Label>
                <Input
                  id="table-comment"
                  value={draft.comment}
                  disabled={applying}
                  className="h-7"
                  placeholder="What the table is for. Optional."
                  onChange={(event) => edit({ ...draft, comment: event.target.value })}
                />
              </div>
            </>
          )}
        </div>

        {loaded.state === 'loading' && (
          <div className="flex flex-1 items-center justify-center gap-2 text-[12.5px] text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" />
            Reading the table…
          </div>
        )}

        {loaded.state === 'failed' && (
          <div className="flex-1 p-4">
            <div className="flex items-start gap-2 text-destructive" role="alert">
              <CircleAlert className="mt-0.5 size-4 shrink-0" />
              <div className="min-w-0">
                <p className="text-[13px] font-medium">This table cannot be changed here.</p>
                <DialogDescription className="selectable mt-1 max-w-[80ch] text-foreground">{loaded.message}</DialogDescription>
              </div>
            </div>
          </div>
        )}

        {loaded.state === 'ready' && draft && counts && (
          <>
            <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-3" role="tablist" aria-label="Parts of the table">
              {sections.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  data-section={id}
                  aria-selected={section === id}
                  className={cn(
                    'flex h-6 items-center gap-1.5 rounded-sm px-2 text-[12.5px]',
                    section === id ? 'bg-tint-soft font-medium text-foreground' : 'text-muted-foreground hover:bg-muted',
                  )}
                  onClick={() => setSection(id)}
                >
                  {label}
                  <span className="font-mono text-[11px] text-faint">{counts[id]}</span>
                </button>
              ))}
              <div className="flex-1" />
              {loaded.notes.length > 0 && (
                <span className="flex min-w-0 items-center gap-1 text-[12px] text-muted-foreground" title={loaded.notes.join(' ')}>
                  <Info className="size-3.5 shrink-0" />
                  <span className="truncate">{loaded.notes.join(' ')}</span>
                </span>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-auto" role="tabpanel">
              {section === 'columns' && <ColumnsEditor draft={draft} hints={hints} disabled={applying} onChange={edit} />}
              {section === 'indexes' && <IndexesEditor draft={draft} hints={hints} disabled={applying} onChange={edit} />}
              {section === 'keys' && (
                <ForeignKeysEditor draft={draft} hints={hints} disabled={applying} database={database} tables={tables} onChange={edit} />
              )}
            </div>

            <div className="shrink-0 border-t border-border px-4 pb-1 pt-2.5">
              <div className="mb-1.5 flex items-baseline gap-2 text-[12px]">
                <span className="font-medium">{statements.length > 1 ? `${statements.length} statements` : 'Statement'}</span>
                <span className="text-muted-foreground">
                  {statements.length > 1
                    ? 'run one after the other. The database does not take one back once it has run.'
                    : statements.length === 1
                      ? 'This is exactly what runs. It either happens whole or not at all.'
                      : 'Nothing reaches the database until you apply.'}
                </span>
              </div>
              <div
                className="h-[132px] overflow-auto rounded-md border border-border bg-background"
                aria-label="The statement that would run"
                aria-busy={planned.state === 'working'}
              >
                {planned.state === 'refused' ? (
                  <p className="selectable flex items-start gap-1.5 p-2.5 text-[12.5px] text-foreground" role="status">
                    <Info className="mt-px size-3.5 shrink-0 text-muted-foreground" />
                    {planned.message}
                  </p>
                ) : plan && statements.length === 0 ? (
                  <p className="p-2.5 text-[12.5px] text-faint" role="status">
                    {creating ? 'Nothing to create yet.' : 'Nothing is changed yet.'}
                  </p>
                ) : (
                  <div className={cn('min-h-full', planned.state === 'working' && 'opacity-60')}>
                    <CodeView language="sql" value={script} />
                  </div>
                )}
              </div>

              {plan && plan.warnings.length > 0 && (
                <ul className="mt-2 max-h-[84px] space-y-1 overflow-auto" aria-label="What this loses or risks">
                  {plan.warnings.map((warning) => (
                    <li key={warning} className="flex items-start gap-1.5 text-[12.5px] font-medium text-foreground">
                      <TriangleAlert className="mt-px size-3.5 shrink-0" />
                      <span className="selectable">{warning}</span>
                    </li>
                  ))}
                </ul>
              )}
              {waitingTabs > 0 && statements.length > 0 && !failure && (
                <p className="mt-2 flex items-start gap-1.5 text-[12px] text-muted-foreground">
                  <Info className="mt-px size-3.5 shrink-0" />
                  {waitingTabs === 1 ? 'A tab on this connection has' : `${waitingTabs} tabs on this connection have`} a
                  transaction open. If it has touched this table, the change waits until that transaction ends.
                </p>
              )}
              {slow && (
                <p className="mt-2 flex items-start gap-1.5 text-[12px] text-muted-foreground" role="status">
                  <LoaderCircle className="mt-px size-3.5 shrink-0 animate-spin" />
                  Still running. A large table takes a while to rebuild, and a transaction that has touched the table,
                  here or in another program, holds the change back until it ends. Stop leaves the table as it was.
                </p>
              )}
              {failure && (
                <div className="mt-2">
                  <Failure outcome={failure.outcome} statements={failure.statements} />
                </div>
              )}
              {changedSince && (
                <div className="mt-2 flex items-start gap-2 text-destructive" role="alert">
                  <CircleAlert className="mt-0.5 size-4 shrink-0" />
                  <div className="min-w-0 text-[12.5px]">
                    <p className="font-medium">Nothing was run. This table was changed after this window read it.</p>
                    <p className="mt-0.5 text-foreground">
                      The statement was worked out from the table as it was, and would undo part of what changed
                      since. Read the table again, and make your changes to it as it is now.
                    </p>
                  </div>
                </div>
              )}
            </div>
          </>
        )}

        <div className="flex shrink-0 items-center gap-2 px-4 pb-3.5 pt-2.5">
          {leaving ? (
            <>
              <p className="text-[12.5px] font-medium" role="alert">
                Close without applying? What you changed here is not kept.
              </p>
              <div className="flex-1" />
              <Button size="lg" onClick={() => setLeaving(false)}>
                Keep editing
              </Button>
              <Button size="lg" variant="danger" onClick={onClose}>
                Close without applying
              </Button>
            </>
          ) : (
            <>
              <Button
                size="lg"
                variant="ghost"
                className="-ml-2"
                disabled={statements.length === 0}
                onClick={() => {
                  void navigator.clipboard.writeText(script)
                  setCopied(true)
                  setTimeout(() => setCopied(false), 1200)
                }}
              >
                {copied ? <Check /> : <Copy />}
                Copy SQL
              </Button>
              <Button
                size="lg"
                variant="ghost"
                disabled={statements.length === 0 || applying}
                title="Put the statement in a new query tab, to change or run yourself, and close this window"
                onClick={() => {
                  newTab(connectionId, { database, sql: script, title: creating ? 'New table' : `Modify ${target.table.table}` })
                  onClose()
                }}
              >
                <SquareTerminal />
                Open in a query tab
              </Button>
              <div className="flex-1" />
              {outOfDate && (
                <Button size="lg" onClick={() => void read()} title="Read the table as it is now. What you changed here is not kept.">
                  Read the table again
                </Button>
              )}
              {applying ? (
                <Button size="lg" variant="danger" title="Interrupt the change. The table is left as it was." onClick={() => void cancelSchemaChange()}>
                  Stop
                </Button>
              ) : (
                <Button size="lg" onClick={leave}>
                  {loaded.state === 'failed' ? 'Close' : 'Cancel'}
                </Button>
              )}
              {loaded.state !== 'failed' && (
                <Button size="lg" variant="tint" disabled={!canApply} onClick={() => void apply()}>
                  {applying && <LoaderCircle className="animate-spin" />}
                  {applying ? 'Applying…' : creating ? 'Create table' : failure && !outOfDate ? 'Try again' : 'Apply'}
                </Button>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
