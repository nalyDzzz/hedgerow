import { TriangleAlert } from 'lucide-react'
import type { EveryRowChange } from '@shared/driver'
import { answerEveryRow, useRunQuestion } from '@/before-run'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { CodeView } from '@/editor/CodeView'
import { focusEditor } from '@/editor/SqlEditor'

/** `a`, `a and b`, `a, b and c`. */
function listed(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '')
}

/** What a statement does, as a question when it is the only one asked about. */
function effect(change: EveryRowChange, question: boolean): string {
  const verb = change.deletes ? (question ? 'Delete' : 'Deletes') : question ? 'Change' : 'Changes'
  return `${verb} ${change.whole ? 'every row' : 'rows'} of ${listed(change.tables)}${question ? '?' : ''}`
}

/**
 * Asks before running an UPDATE or a DELETE that nothing narrows down to some
 * rows, or a TRUNCATE. A batch is asked about once, and the answer runs all of
 * it or none of it. The safe answer has the focus, so a held Enter key does not run it.
 */
export function EveryRowDialog() {
  const question = useRunQuestion((state) => (state.question?.kind === 'every-row' ? state.question : null))
  const statements = question?.statements ?? []
  const total = question?.total ?? 0
  const only = statements.length === 1 ? statements[0] : null

  return (
    <Dialog open={question !== null} onOpenChange={(open) => !open && answerEveryRow(false)}>
      <DialogContent
        className="flex max-h-[calc(100vh-64px)] w-[600px] flex-col p-4"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).querySelector<HTMLElement>('[data-cancel]')?.focus()
        }}
        // Back to the editor the statements came from, which nothing would otherwise give the keyboard to.
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          focusEditor()
        }}
      >
        <DialogTitle>{only ? effect(only.change, true) : `Run all ${total} statements?`}</DialogTitle>
        <DialogDescription className="mt-1.5">
          {only
            ? total > 1
              ? `Statement ${only.index + 1} of the ${total} to run. ${only.change.reason}`
              : only.change.reason
            : `${statements.length} of them change every row of a table.`}{' '}
          {total > 1 && 'Cancel runs none of them. '}
          {question && (
            <>
              {total > 1 ? 'They run' : 'It runs'} on <span className="font-medium text-foreground">{question.connection}</span>
              {question.database && (
                <>
                  , in <span className="font-mono text-[11.5px]">{question.database}</span>
                </>
              )}
              .
            </>
          )}
        </DialogDescription>

        <div className="mt-3 min-h-0 space-y-3 overflow-auto" aria-label="The statements asked about">
          {statements.map(({ index, sql, change }) => (
            <div key={index}>
              {!only && (
                <p className="mb-1 flex items-start gap-1.5 text-[12.5px]">
                  <TriangleAlert className="mt-px size-3.5 shrink-0 text-destructive" />
                  <span className="selectable">
                    <span className="font-medium">
                      Statement {index + 1}. {effect(change, false)}.
                    </span>{' '}
                    <span className="text-muted-foreground">{change.reason}</span>
                  </span>
                </p>
              )}
              <div className="max-h-40 min-h-[34px] overflow-auto rounded-md border border-border">
                <CodeView language="sql" value={sql} />
              </div>
            </div>
          ))}
        </div>

        <div className="mt-4 flex justify-end gap-2">
          <Button data-cancel size="lg" onClick={() => answerEveryRow(false)}>
            Cancel
          </Button>
          <Button size="lg" variant="danger" onClick={() => answerEveryRow(true)}>
            {total > 1 ? `Run all ${total} anyway` : 'Run anyway'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
