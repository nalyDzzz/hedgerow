import { useState } from 'react'
import {
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Database,
  History,
  ListTree,
  LoaderCircle,
  Lock,
  Play,
  Plus,
  Square,
  Timer,
  Undo2,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/menu'
import {
  SqlEditor,
  explainCurrentStatement,
  focusEditor,
  runAllStatements,
  runCurrentStatement,
} from '@/editor/SqlEditor'
import { HISTORY_SHORTCUT, useHistory } from './HistoryDialog'
import { tintStyle } from '@/lib/hues'
import { MOD, cn } from '@/lib/utils'
import { ResultsPanel } from '@/results/ResultsPanel'
import { SYSTEM_DATABASES, countChanges, useReadOnly, useStore, type Tab } from '@/store'
import { AnalyzeDialog } from './AnalyzeDialog'
import { ResizeHandle } from './ResizeHandle'

function TabStrip() {
  const tabs = useStore((state) => state.tabs)
  const activeTabId = useStore((state) => state.activeTabId)
  const connections = useStore((state) => state.connections)
  const { setActiveTab, closeTab, newTab } = useStore.getState()
  const active = tabs.find((tab) => tab.id === activeTabId)

  return (
    <div className="flex h-9 shrink-0 items-end gap-px overflow-x-auto overflow-y-hidden border-b border-border bg-card pl-1.5 pr-1" role="tablist">
      {tabs.map((tab) => {
        const selected = tab.id === activeTabId
        const connection = connections.find((each) => each.id === tab.connectionId)
        const hue = connection?.hue
        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={selected}
            data-tint
            style={hue === undefined ? undefined : tintStyle(hue)}
            onMouseDown={(event) => {
              if (event.button === 0) setActiveTab(tab.id)
            }}
            onAuxClick={(event) => {
              if (event.button === 1) closeTab(tab.id)
            }}
            className={cn(
              'group relative -mb-px flex h-8 min-w-0 max-w-[220px] shrink-0 items-center gap-1.5 rounded-t-md border border-b-0 pl-2.5 pr-1 text-[12.5px]',
              selected
                ? 'border-border bg-background text-foreground'
                : 'border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground',
            )}
          >
            {selected && <span className="absolute inset-x-0 top-0 h-0.5 rounded-t-md bg-tint" />}
            {tab.running ? (
              <LoaderCircle className="size-3 shrink-0 animate-spin text-tint" />
            ) : connection?.readOnly ? (
              <Lock className="size-3 shrink-0 text-tint" aria-label="Read-only" />
            ) : (
              <span className="size-1.5 shrink-0 rounded-full bg-tint" />
            )}
            <span className="truncate">{tab.title}</span>
            {tab.results.some((entry) => countChanges(entry.staged) > 0) && (
              <span className="-ml-0.5 shrink-0 font-semibold" title="Has unsaved changes" aria-label="Has unsaved changes">
                *
              </span>
            )}
            <button
              title={`Close (${MOD}+W)`}
              aria-label={`Close ${tab.title}`}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={() => closeTab(tab.id)}
              className={cn(
                'flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground',
                !selected && 'opacity-0 group-hover:opacity-100',
              )}
            >
              <X className="size-3" />
            </button>
          </div>
        )
      })}
      {active && (
        <Button
          variant="ghost"
          size="icon-sm"
          className="mb-1 ml-1"
          title={`New query (${MOD}+T)`}
          aria-label="New query"
          onClick={() => newTab(active.connectionId, { database: active.database })}
        >
          <Plus />
        </Button>
      )}
    </div>
  )
}

function DatabasePicker({ tab }: { tab: Tab }) {
  const databases = useStore((state) => state.live[tab.connectionId]?.databases)
  const { setTabDatabase } = useStore.getState()
  const own = (databases ?? []).filter((name) => !SYSTEM_DATABASES.has(name))
  const system = (databases ?? []).filter((name) => SYSTEM_DATABASES.has(name))

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" title="Database this tab runs against" className="max-w-[220px] text-foreground">
          <Database className="text-muted-foreground" />
          <span className={cn('truncate', !tab.database && 'text-muted-foreground')}>
            {tab.database ?? 'No database'}
          </span>
          <ChevronDown className="text-faint" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" onCloseAutoFocus={(event) => (event.preventDefault(), focusEditor())}>
        {!databases?.length && <DropdownMenuLabel>Connecting…</DropdownMenuLabel>}
        {own.map((name) => (
          <DropdownMenuItem key={name} onSelect={() => void setTabDatabase(tab.id, name)}>
            <Database />
            {name}
          </DropdownMenuItem>
        ))}
        {own.length > 0 && system.length > 0 && <DropdownMenuSeparator />}
        {system.length > 0 && <DropdownMenuLabel>System</DropdownMenuLabel>}
        {system.map((name) => (
          <DropdownMenuItem key={name} onSelect={() => void setTabDatabase(tab.id, name)}>
            <Database />
            {name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Explain, with Explain Analyze a click further: it runs the statement, so it is not the one a click gives. */
function ExplainButton({ tab }: { tab: Tab }) {
  return (
    <div className="flex shrink-0 items-center">
      <Button
        variant="ghost"
        disabled={tab.running}
        className="rounded-r-none pr-1.5"
        aria-label="Explain"
        title="Show how the database would run the statement under the cursor, or the selection, without running it"
        onClick={() => (explainCurrentStatement(false), focusEditor())}
      >
        <ListTree />
        <span className="@max-xl:hidden">Explain</span>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            disabled={tab.running}
            className="w-5 rounded-l-none px-0"
            title="Explain Analyze, and more ways to explain"
            aria-label="More ways to explain"
          >
            <ChevronDown className="text-faint" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="w-[300px]"
          onCloseAutoFocus={(event) => (event.preventDefault(), focusEditor())}
        >
          <DropdownMenuItem className="h-auto items-start py-1.5" onSelect={() => explainCurrentStatement(false)}>
            <ListTree className="mt-0.5" />
            <span>
              Explain
              <span className="block text-[11.5px] text-muted-foreground">
                The plan the database would follow, with its estimates. Runs nothing.
              </span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem className="h-auto items-start py-1.5" onSelect={() => explainCurrentStatement(true)}>
            <Timer className="mt-0.5" />
            <span>
              Explain Analyze
              <span className="block text-[11.5px] text-muted-foreground">
                Runs the statement and shows how each step really went. Asks first unless it only reads.
              </span>
            </span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

/** Said where the commit mode would be chosen, on a connection that is read-only. */
const NOTHING_TO_COMMIT = 'This connection is read-only: nothing it runs changes data, so nothing is left to commit or roll back.'

/** Auto-commit or manual commit, for the tab. */
function CommitModePicker({ tab, readOnly }: { tab: Tab; readOnly: boolean }) {
  const { setCommitMode } = useStore.getState()
  const manual = !tab.autocommit
  // Turning auto-commit on would commit what is open, and nothing is committed without being asked.
  const blocked = manual && tab.transaction
  const modes = [
    {
      manual: false,
      label: 'Auto-commit',
      said: blocked
        ? 'Commit or roll back the open transaction first: turning this on would commit it.'
        : 'Each statement is committed as soon as it runs.',
      disabled: blocked,
    },
    {
      manual: true,
      label: 'Manual commit',
      said: 'What changes data, saves from the grid included, stays in a transaction until you commit or roll it back.',
      disabled: false,
    },
  ]
  const trigger = (
    <Button
      variant="ghost"
      disabled={tab.running || readOnly}
      title={readOnly ? undefined : 'How the statements in this tab are committed'}
      className={cn(manual && 'text-foreground')}
    >
      {manual ? 'Manual commit' : 'Auto-commit'}
      <ChevronDown className="text-faint" />
    </Button>
  )
  // A disabled button shows no tooltip, so the reason goes on what holds it.
  if (readOnly) return <span title={NOTHING_TO_COMMIT}>{trigger}</span>
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="w-[300px]"
        onCloseAutoFocus={(event) => (event.preventDefault(), focusEditor())}
      >
        {modes.map((mode) => (
          <DropdownMenuItem
            key={mode.label}
            className="h-auto items-start py-1.5"
            disabled={mode.disabled}
            onSelect={() => void setCommitMode(tab.id, mode.manual)}
          >
            <Check className={cn('mt-0.5', mode.manual !== manual && 'invisible')} />
            <span>
              {mode.label}
              <span className="block text-[11.5px] text-muted-foreground">{mode.said}</span>
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Commit and Rollback, while the tab is in manual commit mode or has a transaction open, and what came of the last. */
function TransactionButtons({ tab }: { tab: Tab }) {
  const { endTransaction } = useStore.getState()
  const why = tab.running
    ? 'Wait for what is running to finish.'
    : tab.transaction
      ? undefined
      : 'No transaction is open, so there is nothing to commit or roll back.'
  return (
    <span className="flex shrink-0 items-center gap-1" title={why}>
      <Button
        variant="outline"
        disabled={why !== undefined}
        title="Keep what the open transaction changed"
        onClick={() => (void endTransaction(tab.id, 'commit'), focusEditor())}
      >
        <Check />
        Commit
      </Button>
      <Button
        variant="outline"
        disabled={why !== undefined}
        title="Take back what the open transaction changed"
        onClick={() => (void endTransaction(tab.id, 'rollback'), focusEditor())}
      >
        <Undo2 />
        Rollback
      </Button>
    </span>
  )
}

function Toolbar({ tab }: { tab: Tab }) {
  const { cancel } = useStore.getState()
  const readOnly = useReadOnly(tab.connectionId)
  const manual = !tab.autocommit
  // On a read-only connection nothing is left to commit, so there is nothing to offer.
  const buttons = !readOnly && (manual || tab.transaction)
  const note = tab.transactionNote
  return (
    <div className="flex h-10 shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border bg-background px-2 [scrollbar-width:none]">
      {tab.running ? (
        <Button variant="danger" onClick={() => void cancel(tab.id)} disabled={tab.cancelRequested}>
          <Square />
          {tab.cancelRequested ? 'Stopping…' : 'Stop'}
        </Button>
      ) : (
        <Button
          variant="tint"
          title={`Run the statement under the cursor, or the selection (${MOD}+Enter)`}
          onClick={() => (runCurrentStatement(), focusEditor())}
        >
          <Play />
          Run
        </Button>
      )}
      <Button
        variant="ghost"
        disabled={tab.running}
        title={`Run every statement in this tab (${MOD}+Shift+Enter)`}
        onClick={() => (runAllStatements(), focusEditor())}
      >
        Run all
      </Button>
      <ExplainButton tab={tab} />
      <div className="mx-1 h-4 w-px bg-border" />
      <DatabasePicker tab={tab} />
      <CommitModePicker tab={tab} readOnly={readOnly} />
      {tab.transaction && (
        <span
          role="status"
          className="ml-1 shrink-0 rounded-sm border border-border-strong px-1.5 py-0.5 text-[11.5px] font-medium text-foreground"
          title={
            `This tab has a transaction open. ${buttons ? 'Commit' : 'COMMIT'} keeps what it changed and ` +
            `${buttons ? 'Rollback' : 'ROLLBACK'} takes it back. ` +
            (manual
              ? "In manual commit mode, reading a table opens one too, and a change to that table's structure " +
                'from elsewhere waits until it ends. '
              : '') +
            'Closing the tab, disconnecting or quitting rolls it back.'
          }
        >
          Transaction open
        </span>
      )}
      {buttons && <TransactionButtons tab={tab} />}
      {note && (note.failed || !tab.transaction) && (
        <span
          role="status"
          className={cn('flex min-w-0 items-center gap-1 text-[12px]', note.failed ? 'text-destructive' : 'text-muted-foreground')}
          title={note.text}
        >
          {note.failed ? <CircleAlert className="size-3.5 shrink-0" /> : <CircleCheck className="size-3.5 shrink-0 text-tint" />}
          <span className="truncate">{note.text}</span>
        </span>
      )}
      <div className="flex-1" />
      <Button
        variant="ghost"
        aria-label="History"
        title={`The statements run on this connection (${HISTORY_SHORTCUT})`}
        onClick={() => useHistory.getState().show(tab.connectionId)}
      >
        <History />
        <span className="@max-xl:hidden">History</span>
      </Button>
    </div>
  )
}

const EDITOR_HEIGHT_KEY = 'editorHeight'

/** The least height of the editor, and what the rest of the window keeps for itself, results included. */
const EDITOR_MIN = 80
const EDITOR_SPARES = 260

export function Workspace({ tab }: { tab: Tab }) {
  const [editorHeight, setEditorHeight] = useState(() => Number(localStorage.getItem(EDITOR_HEIGHT_KEY)) || 240)

  return (
    <div className="@container flex h-full min-w-0 flex-col">
      <TabStrip />
      <Toolbar tab={tab} />
      {/* In a short window, such as a tile above another, the results keep some of the room. */}
      <div
        className="shrink-0"
        style={{ height: `min(${editorHeight}px, max(${EDITOR_MIN}px, 100vh - ${EDITOR_SPARES}px))` }}
      >
        <SqlEditor tab={tab} />
      </div>
      <ResizeHandle
        axis="y"
        min={EDITOR_MIN}
        onChange={(dragged) => {
          const height = Math.min(dragged, Math.max(EDITOR_MIN, window.innerHeight - EDITOR_SPARES))
          setEditorHeight(height)
          localStorage.setItem(EDITOR_HEIGHT_KEY, String(height))
        }}
      />
      <div className="min-h-0 flex-1">
        <ResultsPanel tab={tab} />
      </div>
      <AnalyzeDialog />
    </div>
  )
}
