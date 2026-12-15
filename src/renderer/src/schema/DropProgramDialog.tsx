import { useEffect, useState } from 'react'
import { CircleAlert, LoaderCircle, TriangleAlert } from 'lucide-react'
import type { ProgramRef, SchemaPlan } from '@shared/driver'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { CodeView } from '@/editor/CodeView'
import { useStore, type SchemaOutcome } from '@/store'
import { scriptOf } from './TableDialog'

type Planned = { state: 'working' } | { state: 'ready'; plan: SchemaPlan } | { state: 'refused'; message: string }

/**
 * Asks before a procedure, function, trigger or event is dropped, and shows the
 * statement that will do it. It cannot be taken back afterwards.
 */
export function DropProgramDialog({
  connectionId,
  program,
  onClose,
}: {
  connectionId: string
  program: ProgramRef
  onClose(): void
}) {
  const connection = useStore((state) => state.connections.find((each) => each.id === connectionId))
  const { planSchemaChange, applySchemaChange, cancelSchemaChange } = useStore.getState()
  const [planned, setPlanned] = useState<Planned>({ state: 'working' })
  const [running, setRunning] = useState(false)
  const [failure, setFailure] = useState<Extract<SchemaOutcome, { ok: false }> | null>(null)

  useEffect(() => {
    let late = false
    planSchemaChange(connectionId, { kind: 'dropProgram', program }).then(
      (plan) => !late && setPlanned({ state: 'ready', plan }),
      (error: unknown) =>
        !late && setPlanned({ state: 'refused', message: error instanceof Error ? error.message : String(error) }),
    )
    return () => {
      late = true
    }
    // The program is fixed for the life of the window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const plan = planned.state === 'ready' ? planned.plan : null
  const statements = plan?.statements ?? []

  const run = async () => {
    if (statements.length === 0 || running) return
    setRunning(true)
    setFailure(null)
    const outcome = await applySchemaChange(connectionId, program.database, statements)
    setRunning(false)
    if (outcome.ok) onClose()
    else setFailure(outcome)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !running && onClose()}>
      <DialogContent
        className="w-[520px] p-4"
        // Never on the button that cannot be taken back: a held Enter key must not land on it.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).querySelector<HTMLElement>('[data-cancel]')?.focus()
        }}
      >
        <DialogTitle>Drop {program.name}?</DialogTitle>
        <DialogDescription className="mt-1.5">
          The {program.kind} goes, from <span className="font-mono text-[11.5px]">{program.database}</span> on{' '}
          <span className="font-medium text-foreground">{connection?.name ?? 'this connection'}</span>.
        </DialogDescription>

        <div className="mt-3 min-h-[44px] overflow-auto rounded-md border border-border" aria-label="The statement that would run">
          {planned.state === 'refused' ? (
            <p className="selectable p-2.5 text-[12.5px]" role="status">
              {planned.message}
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
          <Button size="lg" variant="danger" disabled={statements.length === 0 || running} onClick={() => void run()}>
            {running && <LoaderCircle className="animate-spin" />}
            Drop {program.kind}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
