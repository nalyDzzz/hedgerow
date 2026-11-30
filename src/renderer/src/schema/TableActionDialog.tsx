import { useEffect, useState } from 'react'
import { CircleAlert, LoaderCircle, TriangleAlert } from 'lucide-react'
import type { SchemaChange, SchemaPlan, TableRef } from '@shared/driver'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Input, Label } from '@/components/ui/input'
import { CodeView } from '@/editor/CodeView'
import { useStore, type SchemaOutcome } from '@/store'
import { scriptOf } from './TableDialog'

export interface TableAction {
  kind: 'rename' | 'truncate' | 'drop'
  connectionId: string
  table: TableRef
  view: boolean
}

type Planned = { state: 'working' } | { state: 'ready'; plan: SchemaPlan; of: string } | { state: 'refused'; message: string }

/**
 * Asks before a table is renamed, emptied or dropped, and shows the statement
 * that will do it. None of the three can be taken back afterwards.
 */
export function TableActionDialog({ action, onClose }: { action: TableAction; onClose(): void }) {
  const { kind, connectionId, table, view } = action
  const connection = useStore((state) => state.connections.find((each) => each.id === connectionId))
  const { planSchemaChange, applySchemaChange, cancelSchemaChange } = useStore.getState()
  const [name, setName] = useState(table.table)
  const [planned, setPlanned] = useState<Planned>({ state: 'working' })
  const [running, setRunning] = useState(false)
  const [failure, setFailure] = useState<Extract<SchemaOutcome, { ok: false }> | null>(null)
  const noun = view ? 'view' : 'table'

  useEffect(() => {
    const change: SchemaChange =
      kind === 'rename' ? { kind, table, to: name } : kind === 'truncate' ? { kind, table } : { kind, table, view }
    let late = false
    setPlanned({ state: 'working' })
    const timer = setTimeout(
      () => {
        planSchemaChange(connectionId, change).then(
          (plan) => !late && setPlanned({ state: 'ready', plan, of: name }),
          (error: unknown) =>
            !late && setPlanned({ state: 'refused', message: error instanceof Error ? error.message : String(error) }),
        )
      },
      // Only a name is typed, and only typing needs to be waited out.
      kind === 'rename' ? 150 : 0,
    )
    return () => {
      late = true
      clearTimeout(timer)
    }
    // The action is fixed for the life of the window. Only the name changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name])

  const plan = planned.state === 'ready' && planned.of === name ? planned.plan : null
  const statements = plan?.statements ?? []

  const run = async () => {
    if (statements.length === 0 || running) return
    setRunning(true)
    setFailure(null)
    const outcome = await applySchemaChange(connectionId, table.database, statements)
    setRunning(false)
    if (outcome.ok) onClose()
    else setFailure(outcome)
  }

  const title = kind === 'rename' ? `Rename ${table.table}` : kind === 'truncate' ? `Delete every row of ${table.table}?` : `Drop ${table.table}?`
  const confirm = kind === 'rename' ? 'Rename' : kind === 'truncate' ? 'Delete every row' : `Drop ${noun}`

  return (
    <Dialog open onOpenChange={(open) => !open && !running && onClose()}>
      <DialogContent
        className="w-[520px] p-4"
        // Never on the button that cannot be taken back: a held Enter key must not land on it.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          const window = event.currentTarget as HTMLElement
          const field = window.querySelector<HTMLInputElement>('#new-table-name')
          if (field) {
            field.focus()
            field.select()
          } else window.querySelector<HTMLElement>('[data-cancel]')?.focus()
        }}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault()
            if (kind === 'rename') void run()
          }}
        >
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="mt-1.5">
            {kind === 'rename' && `The ${noun} keeps its rows and gets another name, `}
            {kind === 'truncate' && 'The table stays, with its columns and keys, and holds nothing, '}
            {kind === 'drop' && (view ? 'The view goes. The tables it reads are not touched, ' : 'The table goes, with its rows, its indexes and its triggers, ')}
            in <span className="font-mono text-[11.5px]">{table.database}</span> on{' '}
            <span className="font-medium text-foreground">{connection?.name ?? 'this connection'}</span>.
          </DialogDescription>

          {kind === 'rename' && (
            <div className="mt-3">
              <Label htmlFor="new-table-name">New name</Label>
              <Input id="new-table-name" value={name} disabled={running} onChange={(event) => setName(event.target.value)} />
            </div>
          )}

          <div className="mt-3 min-h-[44px] overflow-auto rounded-md border border-border" aria-label="The statement that would run">
            {planned.state === 'refused' ? (
              <p className="selectable p-2.5 text-[12.5px]" role="status">
                {planned.message}
              </p>
            ) : plan && statements.length === 0 ? (
              <p className="p-2.5 text-[12.5px] text-faint" role="status">
                That is the name it has.
              </p>
            ) : (
              <CodeView language="sql" value={scriptOf(statements)} />
            )}
          </div>

          {plan?.warnings.map((warning) => (
            <p key={warning} className="mt-2.5 flex items-start gap-1.5 text-[12.5px] font-medium text-foreground">
              <TriangleAlert className="mt-px size-3.5 shrink-0" />
              <span className="selectable">{warning}</span>
            </p>
          ))}

          {failure && (
            <div className="mt-3 flex items-start gap-2 text-destructive" role="alert">
              <CircleAlert className="mt-0.5 size-4 shrink-0" />
              <div className="min-w-0 text-[12.5px]">
                <p className="font-medium">
                  {failure.code === 'ER_QUERY_INTERRUPTED' ? 'Stopped. Nothing was changed.' : 'Nothing was changed.'}
                </p>
                {failure.code !== 'ER_QUERY_INTERRUPTED' && <p className="selectable mt-0.5">{failure.message}</p>}
              </div>
            </div>
          )}

          <div className="mt-4 flex justify-end gap-2">
            {running ? (
              <Button size="lg" title="Interrupt it. Nothing will have been changed." onClick={() => void cancelSchemaChange()}>
                Stop
              </Button>
            ) : (
              <Button data-cancel size="lg" onClick={onClose}>
                Cancel
              </Button>
            )}
            <Button
              size="lg"
              type={kind === 'rename' ? 'submit' : 'button'}
              variant={kind === 'rename' ? 'tint' : 'danger'}
              disabled={statements.length === 0 || running}
              onClick={kind === 'rename' ? undefined : () => void run()}
            >
              {running && <LoaderCircle className="animate-spin" />}
              {confirm}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
