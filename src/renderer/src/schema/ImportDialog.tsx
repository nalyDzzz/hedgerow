import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, CircleAlert, FolderOpen, LoaderCircle, Rows3, TriangleAlert } from 'lucide-react'
import type { FileKind, OpenedFile } from '@shared/api'
import { DRIVER_INFO, type ColumnDefinition, type SchemaPlan, type TableDefinition } from '@shared/driver'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Input, Label, Select } from '@/components/ui/input'
import { CodeView } from '@/editor/CodeView'
import {
  DELIMITERS,
  ENCODINGS,
  columnNames,
  decode,
  guessDelimiter,
  guessEncoding,
  guessType,
  matchColumns,
  parseCsv,
  tableNameFor,
  unevenLines,
} from '@/lib/csv'
import { formatBytes, formatCount, plural } from '@/lib/format'
import { ImportRun, type ImportJob, type ImportResult } from '@/lib/importing'
import { cn } from '@/lib/utils'
import { READ_ONLY_NOTE, useReadOnly, useStore } from '@/store'
import { CellInput, CellSelect } from './fields'
import { scriptOf } from './TableDialog'

export interface ImportTarget {
  connectionId: string
  database: string
  /** The table the rows go into. Null for a new table, made to fit the file. */
  table: string | null
}

/** The window offers all files besides these. */
const KINDS: FileKind[] = [{ name: 'CSV and TSV files', extensions: ['csv', 'tsv', 'txt'] }]

/** How many of the file's rows are shown before it is imported. */
const PREVIEW_ROWS = 100

/** A column the database works out from others, which no value can be put into. */
const GENERATED = /\bAS\s*\(/i

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type Chosen = { state: 'choosing' } | { state: 'read'; file: OpenedFile; count: number } | { state: 'failed'; message: string }

/**
 * Imports the rows of a CSV file into a table, or into a new one made to fit
 * them. It asks for the file as it opens, and closes again if none is chosen.
 */
export function ImportDialog({ target, onClose }: { target: ImportTarget; onClose(): void }) {
  const connection = useStore((state) => state.connections.find((each) => each.id === target.connectionId))
  const [chosen, setChosen] = useState<Chosen>({ state: 'choosing' })
  const [choosing, setChoosing] = useState(false)
  const [running, setRunning] = useState(false)
  /** Set once the window has asked for a file, so that it asks once however often it is drawn. */
  const asked = useRef(false)
  const reads = useRef(0)

  const choose = async (first: boolean) => {
    setChoosing(true)
    try {
      const file = await window.api.files.open({
        title: target.table ? `Import a file into ${target.table}` : 'Import a CSV file',
        kinds: KINDS,
      })
      if (file) setChosen({ state: 'read', file, count: ++reads.current })
      else if (first) onClose()
    } catch (error) {
      setChosen({ state: 'failed', message: messageOf(error) })
    } finally {
      setChoosing(false)
    }
  }

  useEffect(() => {
    if (asked.current) return
    asked.current = true
    void choose(true)
    // The window asks once, as it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const into = target.table ? (
    <>
      into <span className="font-mono text-[11.5px] text-foreground">{target.table}</span> in{' '}
    </>
  ) : (
    <>into a new table in </>
  )
  const place = (
    <p className="mt-0.5 text-[12px] text-muted-foreground">
      {into}
      <span className="font-mono text-[11.5px]">{target.database}</span> on{' '}
      <span className="font-medium text-foreground">{connection?.name ?? 'this connection'}</span>
    </p>
  )
  const another = (
    <Button size="md" variant="ghost" disabled={choosing || running} onClick={() => void choose(false)}>
      <FolderOpen />
      Choose another file…
    </Button>
  )

  return (
    <Dialog open onOpenChange={(open) => !open && !running && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        className="flex h-[min(760px,calc(100vh-40px))] w-[1060px] flex-col p-0"
        // A click beside the window is too easy to make to be taken as closing it.
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).focus()
        }}
      >
        {chosen.state === 'read' ? (
          <ImportForm
            key={chosen.count}
            target={target}
            file={chosen.file}
            place={place}
            another={another}
            onRunning={setRunning}
            onClose={onClose}
          />
        ) : (
          <>
            <div className="flex shrink-0 items-start gap-4 border-b border-border px-4 pb-3 pt-3.5">
              <div className="min-w-0 flex-1">
                <DialogTitle>Import a CSV file</DialogTitle>
                {place}
              </div>
              {chosen.state === 'failed' && another}
            </div>
            <div className="flex flex-1 items-center justify-center p-4">
              {chosen.state === 'choosing' ? (
                <p className="flex items-center gap-2 text-[12.5px] text-muted-foreground">
                  <LoaderCircle className="size-4 animate-spin" />
                  Choosing a file…
                </p>
              ) : (
                <div className="flex max-w-[70ch] items-start gap-2 text-destructive" role="alert">
                  <CircleAlert className="mt-0.5 size-4 shrink-0" />
                  <p className="selectable text-[12.5px] text-foreground">{chosen.message}</p>
                </div>
              )}
            </div>
            <div className="flex shrink-0 justify-end px-4 pb-3.5 pt-2.5">
              <Button size="lg" onClick={onClose}>
                Cancel
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** A column of a new table, as the file gives it and as it was changed here. */
interface NewColumn {
  include: boolean
  name: string
  type: string
}

type Described = { state: 'loading' } | { state: 'ready'; columns: ColumnDefinition[] } | { state: 'failed'; message: string }

type Planned = { state: 'working' } | { state: 'ready'; plan: SchemaPlan; of: string } | { state: 'refused'; message: string; of: string }

type Progress =
  | { state: 'idle' }
  | { state: 'running'; inserted: number; total: number }
  | { state: 'done'; result: ImportResult; table: string }

interface ImportFormProps {
  target: ImportTarget
  file: OpenedFile
  /** Where the rows go, in words, under the title. */
  place: ReactNode
  /** The button that asks for another file. */
  another: ReactNode
  onRunning(running: boolean): void
  onClose(): void
}

/** How a file is read and where its columns go, from when the file is chosen until its rows are in. */
function ImportForm({ target, file, place, another, onRunning, onClose }: ImportFormProps) {
  const { connectionId, database } = target
  const creating = target.table === null
  const readOnly = useReadOnly(connectionId)
  const separateTransaction = useStore((state) =>
    state.tabs.some((tab) => tab.connectionId === connectionId && (!tab.autocommit || tab.transaction)),
  )
  const connection = useStore((state) => state.connections.find((each) => each.id === connectionId))
  const tables = useStore((state) => state.live[connectionId]?.schemas[database]?.tables)
  const { describeTable, planSchemaChange, importWarnings, loadSchema, newTab } = useStore.getState()
  const hints = DRIVER_INFO[connection?.driver ?? 'mysql'].design

  // How the file is read. Each choice starts as a guess from the file itself.
  const [encoding, setEncoding] = useState(() => guessEncoding(file.bytes))
  const text = useMemo(() => decode(file.bytes, encoding), [file.bytes, encoding])
  const [quote, setQuote] = useState('"')
  const [delimiter, setDelimiter] = useState(() => (/\.tsv$/i.test(file.name) ? '\t' : guessDelimiter(text, '"')))
  const [header, setHeader] = useState(true)
  const [nullTyped, setNullTyped] = useState('')
  const [nullText, setNullText] = useState('')
  useEffect(() => {
    // A large file is read again for each change, and a word being typed is not one.
    const timer = setTimeout(() => setNullText(nullTyped), 300)
    return () => clearTimeout(timer)
  }, [nullTyped])

  const parsed = useMemo(() => parseCsv(text, { delimiter, quote, nullText }), [text, delimiter, quote, nullText])
  const uneven = useMemo(() => unevenLines(parsed), [parsed])
  const names = useMemo(() => columnNames(parsed.rows[0] ?? [], header), [parsed, header])
  /**
   * The file's columns as its first row writes them, when it names them. A
   * table's columns are matched against these, not against the names made fit
   * for a new table: `order.id` and `order_id` are two columns, not one.
   */
  const headers = useMemo(
    () => (header ? names.map((_, at) => (parsed.rows[0]?.[at] ?? '').trim()) : []),
    [parsed, header, names],
  )
  const data = useMemo(
    () => (header ? { rows: parsed.rows.slice(1), lines: parsed.lines.slice(1) } : parsed),
    [parsed, header],
  )
  /** The file's columns as it names them. What was changed for each is kept while they stay the same. */
  const shape = JSON.stringify(header ? headers : names)

  // Into a new table: which columns it gets, what they are called and their types.
  const guessed = useMemo(
    () => (creating ? names.map((_, at) => guessType(data.rows.map((row) => row[at] ?? null))) : []),
    [creating, names, data],
  )
  const [tableName, setTableName] = useState(() => tableNameFor(file.name))
  const [edits, setEdits] = useState<{ shape: string; columns: Partial<NewColumn>[] }>({ shape: '', columns: [] })
  const own = edits.shape === shape ? edits.columns : []
  const columns: NewColumn[] = names.map((name, at) => ({ include: true, name, type: guessed[at] ?? '', ...own[at] }))
  const editColumn = (at: number, change: Partial<NewColumn>) =>
    setEdits({ shape, columns: names.map((_, each) => (each === at ? { ...own[each], ...change } : (own[each] ?? {}))) })
  const taken =
    creating && tables?.some((table) => table.name.toLowerCase() === tableName.trim().toLowerCase()) ? tableName.trim() : null

  // Into a table that is there: which of its columns each of the file's goes into.
  const [described, setDescribed] = useState<Described>(creating ? { state: 'ready', columns: [] } : { state: 'loading' })
  useEffect(() => {
    if (creating) return
    let late = false
    describeTable(connectionId, { database, table: target.table! }).then(
      (design) => !late && setDescribed({ state: 'ready', columns: design.definition.columns }),
      (error: unknown) => !late && setDescribed({ state: 'failed', message: messageOf(error) }),
    )
    return () => {
      late = true
    }
    // The table is fixed for the life of the window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const writable = useMemo(
    () => (described.state === 'ready' ? described.columns.filter((column) => !GENERATED.test(column.extra)) : []),
    [described],
  )
  const matched = useMemo(
    () => matchColumns(header ? headers : names, writable.map((column) => column.name), header),
    [names, headers, writable, header],
  )
  /** Null for a column of the file that goes nowhere; undefined for one whose place was not changed here. */
  const [targets, setTargets] = useState<{ shape: string; to: (string | null | undefined)[] }>({ shape: '', to: [] })
  const ownTargets = targets.shape === shape ? targets.to : []
  const destinations = names.map((_, at) => (ownTargets[at] !== undefined ? ownTargets[at] : matched[at]))
  const setDestination = (at: number, to: string | null) =>
    setTargets({ shape, to: names.map((_, each) => (each === at ? to : ownTargets[each])) })

  /** The file's columns that are imported, by their place in the file. */
  const included = names.flatMap((_, at) => ((creating ? columns[at].include : destinations[at] !== null) ? [at] : []))

  // The statement that makes a new table, worked out by the driver as the columns change.
  const definition: TableDefinition | null = creating
    ? {
        name: tableName.trim(),
        comment: '',
        columns: included.map((at) => ({
          name: columns[at].name.trim(),
          type: columns[at].type.trim(),
          nullable: true,
          default: null,
          autoIncrement: false,
          comment: '',
          extra: '',
        })),
        indexes: [],
        foreignKeys: [],
      }
    : null
  const planKey = JSON.stringify(definition)
  const [planned, setPlanned] = useState<Planned>({ state: 'working' })
  useEffect(() => {
    if (!creating) return
    let late = false
    const timer = setTimeout(() => {
      planSchemaChange(connectionId, { kind: 'create', database, table: JSON.parse(planKey) as TableDefinition }).then(
        (plan) => !late && setPlanned({ state: 'ready', plan, of: planKey }),
        (error: unknown) => !late && setPlanned({ state: 'refused', message: messageOf(error), of: planKey }),
      )
    }, 200)
    return () => {
      late = true
      clearTimeout(timer)
    }
    // Only what the statement is made from matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey])
  const plan = planned.state === 'ready' && planned.of === planKey ? planned.plan : null
  const refusal = planned.state === 'refused' && planned.of === planKey ? planned.message : null

  // What the table's engine cannot promise. The table a new one is named after need not be there yet.
  const [engineWarnings, setEngineWarnings] = useState<string[]>([])
  useEffect(() => {
    let late = false
    importWarnings(connectionId, { database, table: target.table ?? tableNameFor(file.name) }).then(
      (warnings) => !late && setEngineWarnings(warnings),
      () => {},
    )
    return () => {
      late = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // What stands in the way, about the file and about where its columns go.
  const fileProblems: string[] = []
  if (parsed.unclosed !== undefined) {
    fileProblems.push(
      `A quoted value starts on line ${formatCount(parsed.unclosed)} and is never closed, so the rest of the file is read as part of it.`,
    )
  }
  if (uneven.length > 0) {
    const width = parsed.rows[0].length
    const first = parsed.rows[parsed.lines.indexOf(uneven[0])].length
    fileProblems.push(
      `Line ${formatCount(uneven[0])} has ${plural(first, 'value')} where the first row has ${formatCount(width)}` +
        (uneven.length > 1 ? `, and ${plural(uneven.length - 1, 'other line')} ${uneven.length === 2 ? 'differs' : 'differ'} too.` : '.'),
    )
  }
  if (parsed.rows.length > 0 && data.rows.length === 0) fileProblems.push('The file holds no rows besides the one that names the columns.')
  if (parsed.rows.length === 0) fileProblems.push('The file holds no rows.')

  const mappingProblems: string[] = []
  const mappingNotes: string[] = []
  if (readOnly) mappingProblems.push(READ_ONLY_NOTE)
  else if (separateTransaction) {
    mappingNotes.push('Import commits on a separate session. Rollback in a tab cannot undo the import.')
  }
  if (creating) {
    if (taken) mappingProblems.push(`There is already a table named \`${taken}\` in ${database}. To add the rows to it, import from that table instead.`)
  } else if (described.state === 'ready') {
    const counts = new Map<string, number>()
    for (const to of destinations) if (to !== null) counts.set(to, (counts.get(to) ?? 0) + 1)
    for (const [to, count] of counts) if (count > 1) mappingProblems.push(`\`${to}\` is chosen for ${formatCount(count)} columns of the file.`)
    for (const column of writable) {
      if (!column.nullable && column.default === null && !column.autoIncrement && !counts.has(column.name)) {
        mappingNotes.push(`\`${column.name}\` takes no NULL and has no default, and no column of the file goes into it.`)
      }
    }
  }
  if (fileProblems.length === 0 && described.state === 'ready' && included.length === 0) mappingProblems.push('Choose at least one column to import.')

  // The import itself.
  const [progress, setProgress] = useState<Progress>({ state: 'idle' })
  const runner = useRef<ImportRun | null>(null)
  const running = progress.state === 'running'
  const done = progress.state === 'done' ? progress : null
  const finished = done?.result.ok === true
  const locked = running || finished
  const ready =
    // The rows are read with the NULL text as it was typed, not as it was a moment before.
    nullTyped === nullText &&
    fileProblems.length === 0 &&
    mappingProblems.length === 0 &&
    described.state === 'ready' &&
    (!creating || plan !== null) &&
    !locked

  const start = async () => {
    if (!ready) return
    const table = creating ? tableName.trim() : target.table!
    const job: ImportJob = {
      connectionId,
      table: { database, table },
      create: creating ? plan!.statements : null,
      columns: included.map((at) => (creating ? columns[at].name.trim() : destinations[at]!)),
      rows: data.rows.map((row) => included.map((at) => row[at] ?? null)),
      lines: data.lines,
    }
    const run = new ImportRun(window.api, job, (inserted) =>
      setProgress((now) => (now.state === 'running' ? { ...now, inserted } : now)),
    )
    runner.current = run
    onRunning(true)
    setProgress({ state: 'running', inserted: 0, total: job.rows.length })
    const result = await run.run()
    runner.current = null
    onRunning(false)
    setProgress({ state: 'done', result, table })
    // Whatever came of it, the tree shows what the database holds now.
    void loadSchema(connectionId, database, true)
  }

  useEffect(() => {
    // The window opened before the file was chosen, so the keyboard goes to the first field now.
    const field = document.getElementById(creating ? 'import-table-name' : 'import-encoding')
    field?.focus()
    if (field instanceof HTMLInputElement) field.select()
  }, [creating])

  const shown = data.rows.slice(0, PREVIEW_ROWS)
  const title = `Import ${file.name}`

  return (
    <>
      <div className="flex shrink-0 items-start gap-4 border-b border-border px-4 pb-3 pt-3.5">
        <div className="min-w-0 shrink">
          <DialogTitle className="truncate" title={title}>
            {title}
          </DialogTitle>
          {place}
        </div>
        {creating && (
          <div className="w-[220px] shrink-0">
            <Label htmlFor="import-table-name">Table name</Label>
            <Input
              id="import-table-name"
              value={tableName}
              disabled={locked}
              className="h-7 font-medium"
              onChange={(event) => setTableName(event.target.value)}
            />
          </div>
        )}
        <div className="flex-1" />
        {another}
      </div>

      <div className="flex shrink-0 flex-wrap items-end gap-3 border-b border-border px-4 pb-2.5 pt-2">
        <div className="w-[210px]">
          <Label htmlFor="import-encoding">Encoding</Label>
          <Select
            id="import-encoding"
            className="h-7"
            value={encoding}
            disabled={locked}
            onChange={(event) => setEncoding(event.target.value)}
          >
            {ENCODINGS.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </Select>
        </div>
        <div className="w-[120px]">
          <Label htmlFor="import-delimiter">Separated by</Label>
          <Select id="import-delimiter" className="h-7" value={delimiter} disabled={locked} onChange={(event) => setDelimiter(event.target.value)}>
            {DELIMITERS.map(({ char, label }) => (
              <option key={char} value={char}>
                {label}
              </option>
            ))}
          </Select>
        </div>
        <div className="w-[140px]">
          <Label htmlFor="import-quote">Quoted with</Label>
          <Select id="import-quote" className="h-7" value={quote} disabled={locked} onChange={(event) => setQuote(event.target.value)}>
            <option value={'"'}>Double quotes</option>
            <option value="'">Single quotes</option>
            <option value="">Nothing</option>
          </Select>
        </div>
        <div className="w-[150px]">
          <Label htmlFor="import-null">NULL is written as</Label>
          <Input
            id="import-null"
            className="h-7 font-mono text-[12px]"
            placeholder="An empty value"
            title="A value that is not quoted and reads this way is imported as NULL. Left empty, an empty value is NULL, and a quoted empty value is empty text."
            value={nullTyped}
            disabled={locked}
            onChange={(event) => setNullTyped(event.target.value)}
          />
        </div>
        <label className="flex h-7 items-center gap-1.5 text-[12.5px]">
          <input
            type="checkbox"
            className="accent-[var(--foreground)]"
            checked={header}
            disabled={locked}
            onChange={(event) => setHeader(event.target.checked)}
          />
          First row names the columns
        </label>
        <div className="flex-1" />
        <p className="h-7 content-center text-[12px] text-muted-foreground" role="status">
          {plural(data.rows.length, 'row')} read, {formatBytes(file.bytes.length)}
        </p>
      </div>

      {fileProblems.length > 0 && (
        <div className="shrink-0 border-b border-border px-4 py-2" role="alert">
          {fileProblems.map((problem) => (
            <p key={problem} className="flex items-start gap-1.5 text-[12.5px] text-destructive">
              <CircleAlert className="mt-px size-3.5 shrink-0" />
              <span className="selectable text-foreground">{problem}</span>
            </p>
          ))}
          {(parsed.unclosed !== undefined || uneven.length > 0) && (
            <p className="ml-5 mt-0.5 text-[12px] text-muted-foreground">
              Check what the values are separated by and quoted with. Nothing can be imported until every row reads the same way.
            </p>
          )}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto" aria-label="The file's first rows, as they will be read">
        {described.state === 'loading' ? (
          <p className="flex h-full items-center justify-center gap-2 text-[12.5px] text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" />
            Reading the table…
          </p>
        ) : described.state === 'failed' ? (
          <div className="flex items-start gap-2 p-4 text-destructive" role="alert">
            <CircleAlert className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 text-[12.5px]">
              <p className="font-medium">The table could not be read.</p>
              <p className="selectable mt-0.5 text-foreground">{described.message}</p>
            </div>
          </div>
        ) : (
          <table className="border-separate border-spacing-0 text-left">
            <thead>
              <tr>
                <th className="sticky left-0 top-0 z-20 border-b border-r border-border bg-background px-2 align-bottom text-[11px] font-medium text-faint">
                  Line
                </th>
                {names.map((name, at) => {
                  const off = creating ? !columns[at].include : destinations[at] === null
                  const label = (header ? headers[at] : '') || (header ? name : `Column ${at + 1}`)
                  return (
                    <th
                      key={at}
                      data-file-column={at}
                      className="sticky top-0 z-10 w-[190px] min-w-[190px] max-w-[190px] border-b border-r border-border bg-background p-1 align-top font-normal"
                    >
                      <div className={cn('truncate px-1.5 pb-0.5 text-[11px] font-medium', off ? 'text-faint' : 'text-muted-foreground')} title={label}>
                        {label}
                      </div>
                      {creating ? (
                        <>
                          <div className="flex items-center gap-1 pl-1">
                            <input
                              type="checkbox"
                              className="accent-[var(--foreground)]"
                              checked={columns[at].include}
                              disabled={locked}
                              aria-label={`Import ${label}`}
                              title={columns[at].include ? 'Imported. Clear to leave this column out.' : 'Left out. Check to import it.'}
                              onChange={(event) => editColumn(at, { include: event.target.checked })}
                            />
                            <CellInput
                              value={columns[at].name}
                              disabled={locked || off}
                              aria-label={`Name of the column ${label} goes into`}
                              className="font-medium"
                              onChange={(event) => editColumn(at, { name: event.target.value })}
                            />
                          </div>
                          <CellInput
                            mono
                            list="import-column-types"
                            value={columns[at].type}
                            disabled={locked || off}
                            aria-label={`Type of the column ${label} goes into`}
                            title={columns[at].type === guessed[at] ? 'Guessed from the values. Change it if it is wrong.' : `Guessed: ${guessed[at]}`}
                            onChange={(event) => editColumn(at, { type: event.target.value })}
                          />
                        </>
                      ) : (
                        <CellSelect
                          value={destinations[at] ?? ''}
                          disabled={locked}
                          aria-label={`Column of ${target.table} that ${label} goes into`}
                          className={cn(off && 'text-faint')}
                          onChange={(event) => setDestination(at, event.target.value || null)}
                        >
                          <option value="">Skip</option>
                          {writable.map((column) => (
                            <option key={column.name} value={column.name}>
                              {column.name}
                            </option>
                          ))}
                        </CellSelect>
                      )}
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody className="font-mono text-[12px]">
              {shown.map((row, index) => (
                <tr key={index}>
                  <td className="sticky left-0 z-[5] border-b border-r border-border bg-background px-2 py-1 text-right text-[11px] text-faint">
                    {data.lines[index]}
                  </td>
                  {names.map((_, at) => {
                    const value = row[at]
                    const off = creating ? !columns[at].include : destinations[at] === null
                    return (
                      <td
                        key={at}
                        className={cn(
                          'max-w-[190px] truncate border-b border-r border-border px-2 py-1',
                          off ? 'text-faint' : 'text-foreground',
                        )}
                        title={value ?? 'NULL'}
                      >
                        {value === null || value === undefined ? (
                          <span className="italic text-faint">NULL</span>
                        ) : value === '' ? (
                          <span className="italic text-faint">empty</span>
                        ) : (
                          value.replace(/\r\n|\r|\n/g, '↵')
                        )}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {data.rows.length > PREVIEW_ROWS && described.state === 'ready' && (
          <p className="sticky left-0 px-3 py-2 text-[12px] text-faint">
            The first {formatCount(PREVIEW_ROWS)} of {plural(data.rows.length, 'row')}.
          </p>
        )}
      </div>

      <div className="shrink-0 border-t border-border px-4 pt-2.5">
        {creating && (
          <div className="max-h-[132px] min-h-[44px] overflow-auto rounded-md border border-border" aria-label="The statement that makes the table">
            {refusal ? (
              <p className="selectable p-2.5 text-[12.5px]" role="status">
                {refusal}
              </p>
            ) : plan ? (
              <CodeView language="sql" value={scriptOf(plan.statements)} />
            ) : (
              <p className="p-2.5 text-[12.5px] text-faint">Working out the statement…</p>
            )}
          </div>
        )}
        {/* Once the rows are in, the table they made is there, and nothing stands in the way of what is done. */}
        {!finished &&
          mappingProblems.map((problem) => (
            <p key={problem} className="mt-2 flex items-start gap-1.5 text-[12.5px] font-medium text-destructive">
              <CircleAlert className="mt-px size-3.5 shrink-0" />
              <span className="selectable text-foreground">{problem}</span>
            </p>
          ))}
        {[...(plan?.warnings ?? []), ...engineWarnings, ...mappingNotes].map((warning) => (
          <p key={warning} className="mt-2 flex items-start gap-1.5 text-[12.5px] font-medium text-foreground">
            <TriangleAlert className="mt-px size-3.5 shrink-0" />
            <span className="selectable">{warning}</span>
          </p>
        ))}
      </div>

      <div className="flex shrink-0 items-center gap-2 px-4 pb-3.5 pt-2.5">
        <div className="min-w-0 flex-1">
          <Outcome progress={progress} creating={creating} />
        </div>
        {running ? (
          <Button size="lg" variant="danger" title="Stop the import, and take back the rows it added" onClick={() => void runner.current?.stop()}>
            Stop
          </Button>
        ) : done && finished ? (
          <>
            <Button
              size="lg"
              onClick={() => {
                const { table } = done
                newTab(connectionId, { database, title: table, table: { database, table }, run: true })
                onClose()
              }}
            >
              <Rows3 />
              Open rows
            </Button>
            <Button size="lg" variant="tint" onClick={onClose}>
              Close
            </Button>
          </>
        ) : (
          <>
            <Button size="lg" onClick={onClose}>
              Cancel
            </Button>
            <Button size="lg" variant="tint" data-import disabled={!ready} onClick={() => void start()}>
              Import {plural(data.rows.length, 'row')}
            </Button>
          </>
        )}
      </div>

      {creating && (
        <datalist id="import-column-types">
          {hints.types.map((type) => (
            <option key={type} value={type} />
          ))}
        </datalist>
      )}
    </>
  )
}

/** How the import is going, or how it went. */
function Outcome({ progress, creating }: { progress: Progress; creating: boolean }) {
  if (progress.state === 'idle') return null
  if (progress.state === 'running') {
    const { inserted, total } = progress
    return (
      <div className="flex items-center gap-2.5" role="status">
        <LoaderCircle className="size-4 shrink-0 animate-spin text-muted-foreground" />
        <div className="min-w-0">
          <p className="text-[12.5px]">
            Importing… {formatCount(inserted)} of {plural(total, 'row')}
          </p>
          <div className="mt-1 h-1 w-[240px] overflow-hidden rounded-full bg-muted">
            <div className="h-full bg-tint transition-[width]" style={{ width: `${total ? (inserted / total) * 100 : 0}%` }} />
          </div>
        </div>
      </div>
    )
  }
  const { result, table } = progress
  if (result.ok) {
    return (
      <p className="flex items-center gap-1.5 text-[12.5px] font-medium" role="status">
        <Check className="size-4 shrink-0" />
        <span className="selectable">
          Imported {plural(result.inserted, 'row')} into{creating ? ' the new table' : ''} <span className="font-mono text-[12px]">{table}</span>.
        </span>
      </p>
    )
  }
  if (result.notUndone) {
    return (
      <div className="flex items-start gap-2 text-destructive" role="alert">
        <CircleAlert className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 text-[12.5px]">
          <p className="font-medium">{result.stopped ? 'Stopped, and not all of it could be taken back.' : 'The import failed, and not all of it could be taken back.'}</p>
          <p className="selectable mt-0.5 text-foreground">{result.notUndone}</p>
          {result.message && (
            <p className="selectable mt-0.5 text-foreground">
              {result.line !== undefined && `Line ${formatCount(result.line)}: `}
              {result.message}
            </p>
          )}
        </div>
      </div>
    )
  }
  const nothing = creating ? 'Nothing was imported, and no table was left behind.' : 'Nothing was imported.'
  return (
    <div className="flex items-start gap-2 text-destructive" role="alert">
      <CircleAlert className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 text-[12.5px]">
        <p className="font-medium">{result.stopped ? `Stopped. ${nothing}` : nothing}</p>
        {!result.stopped && (
          <p className="selectable mt-0.5 text-foreground">
            {result.line !== undefined && <span className="font-medium">Line {formatCount(result.line)}: </span>}
            {result.message}
          </p>
        )}
      </div>
    </div>
  )
}
