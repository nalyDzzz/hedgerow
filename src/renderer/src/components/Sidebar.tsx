import { useDeferredValue, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Braces,
  CalendarClock,
  ChevronRight,
  Database,
  Eraser,
  Eye,
  FileCode,
  FileUp,
  KeyRound,
  LoaderCircle,
  Lock,
  Network,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Rows3,
  Search,
  SquareFunction,
  SquareTerminal,
  Table2,
  TableProperties,
  TextCursorInput,
  Trash2,
  Unplug,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react'
import type { SavedConnection } from '@shared/api'
import type { ProgramInfo, ProgramKind, TableInfo } from '@shared/driver'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/menu'
import {
  foundCount,
  foundKey,
  matchAt,
  nodeKey,
  searchTree,
  treeOrder,
  type FoundConnection,
  type FoundDatabase,
} from '@/lib/find-in-tree'
import { plural } from '@/lib/format'
import { PROGRAM_GROUPS, programDetail, programSummary } from '@/lib/programs'
import { tintStyle } from '@/lib/hues'
import { MOD, cn, isMac, modalOpen, shortcut } from '@/lib/utils'
import { READ_ONLY_NOTE, SYSTEM_DATABASES, useReadOnly, useStore, type LiveConnection } from '@/store'

/** Up to this many databases that have not been read are read as soon as a search needs them. More wait to be asked for. */
const READ_FOR_SEARCH = 20

const PROGRAM_ICONS: Record<ProgramKind, LucideIcon> = {
  procedure: Braces,
  function: SquareFunction,
  trigger: Zap,
  event: CalendarClock,
}

/** The element id of a row in the tree, so that the search box can point at the row it is on. */
const rowId = (key: string) => `tree-row-${encodeURIComponent(key)}`

const NOTHING_OPENED: ReadonlySet<string> = new Set()

/** A name with the part that was searched for picked out. */
function Highlight({ name, find }: { name: string; find: string }) {
  const at = matchAt(name, find.trim())
  if (at < 0) return <>{name}</>
  const end = at + find.trim().length
  return (
    <>
      {name.slice(0, at)}
      <mark className="bg-transparent font-semibold text-foreground underline decoration-tint decoration-2 underline-offset-[3px]">
        {name.slice(at, end)}
      </mark>
      {name.slice(end)}
    </>
  )
}

/**
 * Menu items that would change the database. On a read-only connection they stay
 * in the menu, so that it keeps its shape, but cannot be chosen, and pointing at
 * them says why. A disabled item takes no pointer, so the reason is on a wrapper.
 */
function Changes({ readOnly, children }: { readOnly: boolean; children: ReactNode }) {
  return readOnly ? <div title={READ_ONLY_NOTE}>{children}</div> : <>{children}</>
}

interface TreeRowProps {
  depth: number
  /** Omit for a leaf. */
  expanded?: boolean
  icon?: ReactNode
  label: ReactNode
  trailing?: ReactNode
  title?: string
  dimmed?: boolean
  /** The connection the window is working in. */
  current?: boolean
  /** The row last clicked in the tree. */
  selected?: boolean
  /** The row's key in the tree. It gives the row an id, so the search box can point at it and scroll it into view. */
  node?: string
  /** Opens or closes the row's children. The chevron always does this. */
  onToggle?(): void
  onClick?(): void
  /**
   * The row's own action, such as opening a table. A row that has one is opened and
   * closed with its chevron only: if a click on the row did it too, both clicks of a
   * double-click would, and the children would flash open and shut.
   */
  onDoubleClick?(): void
}

function TreeRow({
  depth,
  expanded,
  icon,
  label,
  trailing,
  title,
  dimmed,
  current,
  selected,
  node,
  onToggle,
  onClick,
  onDoubleClick,
}: TreeRowProps) {
  return (
    <div
      role="treeitem"
      aria-expanded={expanded}
      aria-selected={selected || current}
      id={node ? rowId(node) : undefined}
      title={title}
      onClick={() => {
        onClick?.()
        if (!onDoubleClick) onToggle?.()
      }}
      onDoubleClick={onDoubleClick}
      style={{ paddingLeft: 6 + depth * 14 }}
      className={cn(
        'group/row flex h-[26px] items-center gap-1.5 pr-1.5 text-[12.5px] hover:bg-muted',
        current && 'bg-muted',
        selected && 'bg-tint-soft hover:bg-tint-soft',
        dimmed && 'text-muted-foreground',
      )}
    >
      {expanded === undefined ? (
        <span className="size-3 shrink-0" />
      ) : (
        // Wider than the arrow it shows, so it is easy to hit; the margins keep the row's spacing.
        // Hidden from assistive technology because the row itself says whether it is expanded.
        <span
          aria-hidden="true"
          data-chevron
          className="-mx-1 flex h-full w-5 shrink-0 items-center justify-center text-faint hover:text-foreground"
          onClick={(event) => {
            event.stopPropagation()
            onToggle?.()
          }}
          // Two quick clicks on the arrow open and close the row. They are not the row's double-click.
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <ChevronRight className={cn('size-3 transition-transform', expanded && 'rotate-90')} />
        </span>
      )}
      {icon}
      <span className="min-w-[40%] flex-1 truncate">{label}</span>
      {trailing}
    </div>
  )
}

function Note({ depth, children, tone }: { depth: number; children: ReactNode; tone?: 'error' }) {
  return (
    <div
      style={{ paddingLeft: 6 + depth * 14 + 18 }}
      className={cn(
        'selectable py-1 pr-2 text-[12px] leading-snug',
        tone === 'error' ? 'text-destructive' : 'text-faint',
      )}
    >
      {children}
    </div>
  )
}

function TableNode({
  connectionId,
  database,
  table,
  find,
}: {
  connectionId: string
  database: string
  table: TableInfo
  /** What the tree is being searched for. Empty when it is not. */
  find: string
}) {
  const key = nodeKey.table(connectionId, database, table.name)
  const expanded = useStore((state) => Boolean(state.expanded[key]))
  const selected = useStore((state) => state.selectedNode === key)
  const { toggleNode, selectNode, newTab, setSchemaDialog } = useStore.getState()
  const readOnly = useReadOnly(connectionId)
  const view = table.type === 'view'
  const Icon = view ? Eye : Table2
  const ref = { database, table: table.name }
  // What the server keeps for itself is looked at here, and changed with a statement by someone who means to.
  const system = SYSTEM_DATABASES.has(database)
  // Nor is anything changed through a read-only connection.
  const fixed = system || readOnly
  const open = () => {
    // Found by a search, it is where the tree shows it once the search is cleared.
    if (find) {
      toggleNode(nodeKey.connection(connectionId), true)
      toggleNode(nodeKey.database(connectionId, database), true)
    }
    newTab(connectionId, { database, title: table.name, table: ref, run: true })
  }

  return (
    <>
      <ContextMenu onOpenChange={(shown) => shown && selectNode(key)}>
        <ContextMenuTrigger asChild>
          <div>
            <TreeRow
              depth={2}
              expanded={expanded}
              icon={<Icon className="size-3.5 shrink-0 text-muted-foreground" />}
              label={<Highlight name={table.name} find={find} />}
              title={`${table.name} (${table.type}). Double-click to open its rows, right-click for more.`}
              selected={selected}
              node={key}
              onToggle={() => toggleNode(key)}
              onClick={() => selectNode(key)}
              onDoubleClick={open}
            />
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={open}>
            <Rows3 />
            Open rows
          </ContextMenuItem>
          {!view && (
            <ContextMenuItem onSelect={() => setSchemaDialog({ kind: 'diagram', connectionId, database: ref.database, table: ref.table })}>
              <Network />
              Show diagram
            </ContextMenuItem>
          )}
          <ContextMenuSeparator />
          <Changes readOnly={readOnly}>
            {!view && (
              <ContextMenuItem disabled={fixed} onSelect={() => setSchemaDialog({ kind: 'alter', connectionId, table: ref })}>
                <TableProperties />
                Modify table…
              </ContextMenuItem>
            )}
            <ContextMenuItem disabled={fixed} onSelect={() => setSchemaDialog({ kind: 'rename', connectionId, table: ref, view })}>
              <TextCursorInput />
              Rename…
            </ContextMenuItem>
            {!view && (
              <ContextMenuItem
                disabled={fixed}
                onSelect={() => setSchemaDialog({ kind: 'import', connectionId, database, table: table.name })}
              >
                <FileUp />
                Import CSV…
              </ContextMenuItem>
            )}
          </Changes>
          <ContextMenuSeparator />
          <Changes readOnly={readOnly}>
            {!view && (
              <ContextMenuItem
                destructive
                disabled={fixed}
                onSelect={() => setSchemaDialog({ kind: 'truncate', connectionId, table: ref, view })}
              >
                <Eraser />
                Truncate…
              </ContextMenuItem>
            )}
            <ContextMenuItem destructive disabled={fixed} onSelect={() => setSchemaDialog({ kind: 'drop', connectionId, table: ref, view })}>
              <Trash2 />
              {view ? 'Drop view…' : 'Drop table…'}
            </ContextMenuItem>
          </Changes>
        </ContextMenuContent>
      </ContextMenu>
      {expanded &&
        table.columns.map((column) => (
          <TreeRow
            key={column.name}
            depth={3}
            icon={
              column.key === 'primary' ? (
                <KeyRound className="size-3 shrink-0 text-tint" aria-label="Primary key" />
              ) : (
                <span className="size-3 shrink-0" />
              )
            }
            label={column.name}
            title={`${column.name} ${column.dataType}${column.nullable ? '' : ' NOT NULL'}`}
            trailing={<span className="min-w-0 truncate font-mono text-[10.5px] text-faint">{column.dataType}</span>}
          />
        ))}
    </>
  )
}

function ProgramNode({
  connectionId,
  database,
  program,
  find,
}: {
  connectionId: string
  database: string
  program: ProgramInfo
  find: string
}) {
  const key = nodeKey.program(connectionId, database, program.kind, program.name)
  const selected = useStore((state) => state.selectedNode === key)
  const { toggleNode, selectNode, openProgram, setSchemaDialog } = useStore.getState()
  const readOnly = useReadOnly(connectionId)
  const ref = { database, kind: program.kind, name: program.name }
  const Icon = PROGRAM_ICONS[program.kind]
  const runs = program.kind === 'procedure' || program.kind === 'function'
  const off = program.kind === 'event' && !program.enabled
  const open = (purpose: 'source' | 'call') => {
    // Found by a search, it is where the tree shows it once the search is cleared.
    if (find) {
      toggleNode(nodeKey.connection(connectionId), true)
      toggleNode(nodeKey.database(connectionId, database), true)
      toggleNode(nodeKey.group(connectionId, database, program.kind), true)
    }
    void openProgram(connectionId, ref, purpose)
  }

  return (
    <ContextMenu onOpenChange={(shown) => shown && selectNode(key)}>
      <ContextMenuTrigger asChild>
        <div>
          <TreeRow
            depth={3}
            icon={<Icon className="size-3.5 shrink-0 text-muted-foreground" />}
            label={
              // The name matters more than what is said beside it, which the tooltip says in full,
              // so the detail gives up its room first.
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="max-w-full shrink-0 truncate">
                  <Highlight name={program.name} find={find} />
                </span>
                <span className="ml-auto min-w-0 truncate font-mono text-[10.5px] text-faint">
                  {programDetail(program)}
                </span>
              </span>
            }
            title={`${programSummary(program)}\nDouble-click to open its definition, right-click for more.`}
            dimmed={off}
            selected={selected}
            node={key}
            onClick={() => selectNode(key)}
            onDoubleClick={() => open('source')}
          />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => open('source')}>
          <FileCode />
          Open definition
        </ContextMenuItem>
        {runs && (
          <ContextMenuItem onSelect={() => open('call')}>
            <Play />
            Run…
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <Changes readOnly={readOnly}>
          <ContextMenuItem
            destructive
            disabled={SYSTEM_DATABASES.has(database) || readOnly}
            onSelect={() => setSchemaDialog({ kind: 'dropProgram', connectionId, program: ref })}
          >
            <Trash2 />
            Drop {program.kind}…
          </ContextMenuItem>
        </Changes>
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** The procedures of a database, or its functions, triggers or events, under a row of their own. */
function ProgramGroup({
  connectionId,
  database,
  kind,
  label,
  programs,
  find,
  held,
}: {
  connectionId: string
  database: string
  kind: ProgramKind
  label: string
  programs: ProgramInfo[]
  find: string
  /** True while a search shows what it found in the group. It stays open, and shows only those. */
  held: boolean
}) {
  const key = nodeKey.group(connectionId, database, kind)
  const stored = useStore((state) => Boolean(state.expanded[key]))
  const selected = useStore((state) => state.selectedNode === key)
  const { toggleNode, selectNode } = useStore.getState()
  const expanded = held || stored
  const Icon = PROGRAM_ICONS[kind]

  return (
    <>
      <TreeRow
        depth={2}
        expanded={expanded}
        icon={<Icon className="size-3.5 shrink-0 text-muted-foreground" />}
        label={label}
        trailing={<span className="text-[10.5px] tabular-nums text-faint">{programs.length}</span>}
        title={`${label} of ${database}`}
        selected={selected}
        node={key}
        onToggle={held ? undefined : () => toggleNode(key)}
        onClick={() => selectNode(key)}
      />
      {expanded &&
        programs.map((program) => (
          <ProgramNode
            key={program.name}
            connectionId={connectionId}
            database={database}
            program={program}
            find={find}
          />
        ))}
    </>
  )
}

function DatabaseNode({
  connectionId,
  database,
  live,
  find,
  found,
  openedInFind,
  onToggleInFind,
}: {
  connectionId: string
  database: string
  live: LiveConnection
  find: string
  /** What a search found in this database. Absent when the tree is not being searched. */
  found?: FoundDatabase
  /** The databases opened during this search, by key. */
  openedInFind: ReadonlySet<string>
  onToggleInFind(key: string): void
}) {
  const key = nodeKey.database(connectionId, database)
  const stored = useStore((state) => Boolean(state.expanded[key]))
  const selected = useStore((state) => state.selectedNode === key)
  const { toggleNode, selectNode, loadSchema, newTab, setSchemaDialog } = useStore.getState()
  const readOnly = useReadOnly(connectionId)
  const schema = live.schemas[database]
  // What a search found is shown open, and only that. A database found by its own name alone starts
  // closed, whatever it was before the search, and opening it shows all it holds until the search ends.
  const narrowed = found !== undefined && (found.tables.length > 0 || found.programs.length > 0)
  const expanded = narrowed || (found ? openedInFind.has(key) : stored)
  const shown = useMemo(() => (narrowed ? new Set(found.tables) : null), [narrowed, found])
  const tables = shown ? (schema?.tables ?? []).filter((table) => shown.has(table.name)) : schema?.tables
  const programs = useMemo(() => {
    const all = schema?.programs ?? []
    if (!narrowed) return all
    const wanted = new Set(found.programs.map(({ kind, name }) => JSON.stringify([kind, name])))
    return all.filter(({ kind, name }) => wanted.has(JSON.stringify([kind, name])))
  }, [schema?.programs, narrowed, found])

  return (
    <>
      <ContextMenu onOpenChange={(shown) => shown && selectNode(key)}>
        <ContextMenuTrigger asChild>
          <div>
            <TreeRow
              depth={1}
              expanded={expanded}
              dimmed={SYSTEM_DATABASES.has(database)}
              icon={<Database className="size-3.5 shrink-0 text-muted-foreground" />}
              label={<Highlight name={database} find={find} />}
              trailing={
                schema?.status === 'loading' ? <LoaderCircle className="size-3 animate-spin text-faint" /> : undefined
              }
              title={`${database}. Double-click for a new query on it, right-click for more.`}
              selected={selected}
              node={key}
              onToggle={
                narrowed
                  ? undefined
                  : () => {
                      if (found) onToggleInFind(key)
                      else toggleNode(key)
                      if (!expanded) void loadSchema(connectionId, database)
                    }
              }
              onClick={() => selectNode(key)}
              onDoubleClick={() => newTab(connectionId, { database })}
            />
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => newTab(connectionId, { database })}>
            <SquareTerminal />
            New query
          </ContextMenuItem>
          <Changes readOnly={readOnly}>
            <ContextMenuItem
              disabled={SYSTEM_DATABASES.has(database) || readOnly}
              onSelect={() => setSchemaDialog({ kind: 'create', connectionId, database })}
            >
              <Table2 />
              New table…
            </ContextMenuItem>
            <ContextMenuItem
              disabled={SYSTEM_DATABASES.has(database) || readOnly}
              onSelect={() => setSchemaDialog({ kind: 'import', connectionId, database, table: null })}
            >
              <FileUp />
              Import CSV…
            </ContextMenuItem>
          </Changes>
          <ContextMenuItem onSelect={() => setSchemaDialog({ kind: 'diagram', connectionId, database })}>
            <Network />
            Show diagram
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => void loadSchema(connectionId, database, true)}>
            <RefreshCw />
            Refresh
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      {expanded && !narrowed && schema?.status === 'failed' && (
        <Note depth={2} tone="error">
          {schema.error}
        </Note>
      )}
      {expanded && !narrowed && schema?.status === 'ready' && schema.tables.length === 0 && (
        <Note depth={2}>No tables yet.</Note>
      )}
      {expanded &&
        tables?.map((table) => (
          <TableNode key={table.name} connectionId={connectionId} database={database} table={table} find={find} />
        ))}
      {expanded &&
        PROGRAM_GROUPS.map(({ kind, label }) => {
          const members = programs.filter((program) => program.kind === kind)
          // A group with nothing in it is left out, as a database without tables has no table rows.
          if (members.length === 0) return null
          return (
            <ProgramGroup
              key={kind}
              connectionId={connectionId}
              database={database}
              kind={kind}
              label={label}
              programs={members}
              find={find}
              held={narrowed}
            />
          )
        })}
    </>
  )
}

function ConnectionNode({
  connection,
  onDelete,
  find,
  found,
  openedInFind,
  onToggleInFind,
}: {
  connection: SavedConnection
  onDelete(): void
  find: string
  /** What a search found on this connection. Absent when the tree is not being searched. */
  found?: FoundConnection
  openedInFind: ReadonlySet<string>
  onToggleInFind(key: string): void
}) {
  const key = nodeKey.connection(connection.id)
  const live = useStore((state) => state.live[connection.id]) as LiveConnection | undefined
  const expanded = useStore((state) => Boolean(state.expanded[key]))
  const focused = useStore((state) => state.focusedConnectionId === connection.id)
  const { connect, disconnect, refreshConnection, toggleNode, selectNode, focusConnection, newTab, setDialog } =
    useStore.getState()
  const disconnected = !live || live.status === 'failed'
  // While a search shows what it found here, the connection stays open: its chevron has nothing to close.
  const held = found !== undefined && live?.status === 'connected'

  const databases = found ? [...found.databases.keys()] : treeOrder(live?.databases ?? [])
  // Not read yet, and not being read: a search has not looked at their tables.
  const unread = found ? found.unread.filter((database) => !found.reading.includes(database)) : []

  return (
    <div data-tint style={tintStyle(connection.hue)}>
      <ContextMenu onOpenChange={(open) => open && focusConnection(connection.id)}>
        <ContextMenuTrigger asChild>
          <div>
            <TreeRow
              depth={0}
              expanded={(expanded || held) && live?.status === 'connected'}
              current={focused}
              icon={
                live?.status === 'connecting' ? (
                  <LoaderCircle className="size-3 shrink-0 animate-spin text-tint" />
                ) : (
                  <span
                    className={cn(
                      'mx-[3px] size-2 shrink-0 rounded-full',
                      live?.status === 'connected' ? 'bg-tint' : 'border-[1.5px] border-tint',
                    )}
                    aria-label={live?.status === 'connected' ? 'Connected' : 'Not connected'}
                  />
                )
              }
              label={
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-medium">{connection.name}</span>
                  {connection.readOnly && <Lock className="size-3 shrink-0 text-tint" aria-label="Read-only" />}
                </span>
              }
              title={`${connection.user}@${connection.host}:${connection.port}${connection.readOnly ? ' · read-only' : ''}`}
              trailing={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-5 opacity-0 group-hover/row:opacity-100"
                  title="New query"
                  aria-label={`New query on ${connection.name}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    newTab(connection.id)
                  }}
                  // Otherwise two quick clicks here would open a third tab as the row's double-click.
                  onDoubleClick={(event) => event.stopPropagation()}
                >
                  <Plus />
                </Button>
              }
              onToggle={
                held
                  ? undefined
                  : () => {
                      if (disconnected) void connect(connection.id)
                      else toggleNode(key)
                    }
              }
              onClick={() => {
                focusConnection(connection.id)
                selectNode(key)
                // Connecting shows the databases once, however many clicks follow.
                if (disconnected) void connect(connection.id)
              }}
              onDoubleClick={() => newTab(connection.id)}
            />
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => newTab(connection.id)}>
            <SquareTerminal />
            New query
          </ContextMenuItem>
          <ContextMenuItem disabled={live?.status !== 'connected'} onSelect={() => void refreshConnection(connection.id)}>
            <RefreshCw />
            Refresh
          </ContextMenuItem>
          <ContextMenuItem disabled={!live} onSelect={() => void disconnect(connection.id)}>
            <Unplug />
            Disconnect
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => setDialog({ mode: 'edit', connection })}>
            <Pencil />
            Edit connection
          </ContextMenuItem>
          <ContextMenuItem destructive onSelect={onDelete}>
            <Trash2 />
            Delete connection
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      {live?.status === 'failed' && (
        <Note depth={0} tone="error">
          {live.error}
          <button className="ml-1.5 underline underline-offset-2" onClick={() => void connect(connection.id)}>
            Try again
          </button>
        </Note>
      )}
      {(expanded || held) &&
        live?.status === 'connected' &&
        databases.map((database) => (
          <DatabaseNode
            key={database}
            connectionId={connection.id}
            database={database}
            live={live}
            find={find}
            found={found?.databases.get(database)}
            openedInFind={openedInFind}
            onToggleInFind={onToggleInFind}
          />
        ))}
      {found && found.reading.length > 0 && (
        <Note depth={1}>
          <span className="flex items-center gap-1.5">
            <LoaderCircle className="size-3 shrink-0 animate-spin" />
            Reading the tables of {plural(found.reading.length, 'more database')}…
          </span>
        </Note>
      )}
      {found && unread.length > 0 && found.reading.length === 0 && (
        <Note depth={1}>
          The tables of {plural(unread.length, 'database')} {unread.length === 1 ? 'has' : 'have'} not been read, so{' '}
          {unread.length === 1 ? 'it was' : 'they were'} not searched.{' '}
          <button
            className="underline underline-offset-2 hover:text-foreground"
            onClick={() => unread.forEach((database) => void useStore.getState().loadSchema(connection.id, database))}
          >
            Read {unread.length === 1 ? 'it' : 'them'}
          </button>
        </Note>
      )}
    </div>
  )
}

export function Sidebar() {
  const connections = useStore((state) => state.connections)
  const loaded = useStore((state) => state.loaded)
  const live = useStore((state) => state.live)
  const { setDialog, removeConnection, selectNode, loadSchema } = useStore.getState()
  const [deleting, setDeleting] = useState<SavedConnection | null>(null)
  const [findText, setFindText] = useState('')
  // Typing stays quick in a large tree: the rows catch up a moment later.
  const find = useDeferredValue(findText).trim()
  const findBox = useRef<HTMLInputElement>(null)
  const treeId = useId()
  const [openedInFind, setOpenedInFind] = useState(NOTHING_OPENED)
  const searchFor = (text: string) =>
    searchTree(connections.map((connection) => ({ id: connection.id, live: live[connection.id] })), text)
  const search = useMemo(() => searchFor(find), [connections, live, find])
  /** What is typed, searched for now: the tree may not have caught up with it yet, and keys go by what is typed. */
  const latestSearch = () => {
    const typed = findText.trim()
    return typed === find ? search : searchFor(typed)
  }
  /**
   * The table or program the arrow keys are on: the one selected in the tree, when it
   * is among those found, and otherwise the first. It is the tree's selection and
   * nothing else, so there is no second piece of state to keep in step with it.
   */
  const selectedNode = useStore((state) => state.selectedNode)
  const currentAt = Math.max(0, search.items.findIndex((item) => foundKey(item) === selectedNode))
  const currentKey = search.items[currentAt] ? foundKey(search.items[currentAt]) : null

  // A search that leaves the selection out selects the first thing it found. Either way the tree keeps it in view.
  useEffect(() => {
    if (!find || !currentKey) return
    if (useStore.getState().selectedNode !== currentKey) selectNode(currentKey)
    document.getElementById(rowId(currentKey))?.scrollIntoView({ block: 'nearest' })
  }, [find, currentKey, selectNode])

  // A search reads the tables of the databases it needs, when there are not too many of them.
  useEffect(() => {
    if (!find) return
    for (const connection of connections) {
      const state = live[connection.id]
      if (state?.status !== 'connected') continue
      // Never read, as opposed to read and failed: those are read again only when asked.
      const waiting = state.databases.filter((database) => !SYSTEM_DATABASES.has(database) && !state.schemas[database])
      if (waiting.length > 0 && waiting.length <= READ_FOR_SEARCH) {
        for (const database of waiting) void loadSchema(connection.id, database)
      }
    }
  }, [find, connections, live, loadSchema])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = isMac ? event.metaKey : event.ctrlKey
      if (!mod || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'p' || modalOpen()) return
      event.preventDefault()
      findBox.current?.focus()
      findBox.current?.select()
    }
    // Caught on the way down, before anything focused can keep it, such as a cell being edited in the grid.
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  const clearFind = () => {
    setFindText('')
    setOpenedInFind(NOTHING_OPENED)
  }
  const toggleInFind = (key: string) =>
    setOpenedInFind((opened) => {
      const next = new Set(opened)
      if (!next.delete(key)) next.add(key)
      return next
    })

  /** Moves to the next thing found, or the one before, from the one selected or else the first. */
  const step = (by: 1 | -1) => {
    const { items } = latestSearch()
    if (items.length === 0) return
    const selected = useStore.getState().selectedNode
    const at = Math.max(0, items.findIndex((item) => foundKey(item) === selected))
    selectNode(foundKey(items[(at + by + items.length) % items.length]))
  }
  /** Opens what the arrow keys are on: a table's rows, or a program's definition. */
  const openCurrent = () => {
    const { items } = latestSearch()
    const selected = useStore.getState().selectedNode
    const target = items.find((item) => foundKey(item) === selected) ?? items[0]
    if (!target) return
    const { connectionId, database, kind, name } = target
    const { toggleNode, newTab, openProgram } = useStore.getState()
    toggleNode(nodeKey.connection(connectionId), true)
    toggleNode(nodeKey.database(connectionId, database), true)
    if (kind === 'table') {
      newTab(connectionId, { database, title: name, table: { database, table: name }, run: true })
    } else {
      toggleNode(nodeKey.group(connectionId, database, kind), true)
      void openProgram(connectionId, { database, kind, name }, 'source')
    }
  }
  const searched = connections.some((connection) => live[connection.id]?.status === 'connected')

  // Built again only when the search or the connections change, not for each key typed before the search catches up.
  const tree = useMemo(
    () =>
      connections.map((connection) => {
        const found = find ? search.connections.get(connection.id) : undefined
        const status = live[connection.id]?.status
        // A search shows the connections it found something in, or could not search all of. One that is
        // connecting or failed stays, with its error and Try again, and when none is open all of them
        // stay, so that one can be opened to be searched.
        if (find && !found && status === 'connected') return null
        if (find && !found && status === undefined && searched) return null
        return (
          <ConnectionNode
            key={connection.id}
            connection={connection}
            onDelete={() => setDeleting(connection)}
            find={find}
            found={found}
            openedInFind={openedInFind}
            onToggleInFind={toggleInFind}
          />
        )
      }),
    [connections, live, find, search, searched, openedInFind],
  )
  const foundIn = [...search.connections.values()]
  const summary =
    search.items.length > 0
      ? `${foundCount(search.items)}. ↑ ↓ to pick one, Enter to open it.`
      : !searched
        ? 'Open a connection to search its tables and routines.'
        : foundIn.some((each) => each.reading.length > 0)
          ? 'Reading tables to search them…'
          : foundIn.some((each) => each.unread.length > 0)
            ? 'No table or routine names hold that in the databases read so far.'
            : foundIn.some((each) => each.databases.size > 0)
              ? 'No table or routine names hold that, only database names.'
              : 'No table or routine names hold that.'

  return (
    <nav className="flex h-full min-w-0 flex-col bg-card" aria-label="Connections">
      <div className="flex h-9 shrink-0 items-center justify-between pl-3 pr-1.5">
        <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">Connections</span>
        <Button
          variant="ghost"
          size="icon-sm"
          title="New connection"
          aria-label="New connection"
          onClick={() => setDialog({ mode: 'new' })}
        >
          <Plus />
        </Button>
      </div>

      {connections.length > 0 && (
        <div className="shrink-0 px-2 pb-1.5">
          <div
            className={cn(
              'flex h-7 items-center gap-1.5 rounded-md border bg-background pl-2 focus-within:border-ring',
              findText ? 'border-border-strong' : 'border-border',
            )}
          >
            <Search className={cn('size-3.5 shrink-0', findText ? 'text-foreground' : 'text-faint')} />
            <input
              ref={findBox}
              value={findText}
              spellCheck={false}
              aria-label="Find a table or routine"
              aria-controls={treeId}
              // Focus stays here while the arrow keys move through what was found, so this says which one they are on.
              aria-activedescendant={find && currentKey ? rowId(currentKey) : undefined}
              placeholder={`Find a table or routine (${shortcut(MOD, 'P')})`}
              className="selectable h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-foreground outline-none placeholder:text-faint"
              onChange={(event) => {
                setFindText(event.target.value)
                if (!event.target.value.trim()) setOpenedInFind(NOTHING_OPENED)
              }}
              onKeyDown={(event) => {
                // Enter here picks a word in an input method's list. It is not for the tree.
                if (event.nativeEvent.isComposing) return
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  step(event.key === 'ArrowDown' ? 1 : -1)
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  openCurrent()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  if (findText) clearFind()
                  else event.currentTarget.blur()
                }
              }}
            />
            {findText && (
              <button
                type="button"
                title="Show the whole tree again"
                aria-label="Show the whole tree again"
                className="mr-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={() => {
                  clearFind()
                  findBox.current?.focus()
                }}
              >
                <X className="size-3" />
              </button>
            )}
          </div>
          {find && (
            <p className="px-1 pt-1 text-[11.5px] leading-snug text-faint" role="status">
              {summary}
            </p>
          )}
        </div>
      )}

      <div id={treeId} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-2" role="tree">
        {loaded && connections.length === 0 && (
          <p className="px-3 py-1 text-[12px] leading-snug text-faint">
            Nothing saved yet. Add a connection to browse its databases here.
          </p>
        )}
        {tree}
      </div>

      <Dialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <DialogContent className="w-[380px] p-4">
          <DialogTitle>Delete “{deleting?.name}”?</DialogTitle>
          <DialogDescription className="mt-1.5">
            This removes the saved connection and its password from this computer, and closes its query tabs. The
            database itself is not touched.
          </DialogDescription>
          <div className="mt-4 flex justify-end gap-2">
            <DialogClose asChild>
              <Button size="lg">Cancel</Button>
            </DialogClose>
            <Button
              size="lg"
              variant="danger"
              onClick={() => {
                if (deleting) void removeConnection(deleting.id)
                setDeleting(null)
              }}
            >
              Delete connection
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </nav>
  )
}
