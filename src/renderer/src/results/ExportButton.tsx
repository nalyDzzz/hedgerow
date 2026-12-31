import { useRef, useState } from 'react'
import { Download, Info } from 'lucide-react'
import type { SavedFile } from '@shared/api'
import type { RowsResult, TableRef } from '@shared/driver'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/menu'
import {
  EXPORT_FORMATS,
  beforeExport,
  exportFormat,
  exportName,
  fileText,
  type ExportFormat,
  type ExportSituation,
} from '@/lib/export'
import { rowsAsText } from '@/lib/extract'
import { plural } from '@/lib/format'

/** Rows written in a format, waiting for a yes before the person is asked where to save them. */
interface Pending {
  format: ExportFormat
  text: string
  notes: string[]
  /**
   * The file's name and how many rows it holds, from the result the rows were
   * written from. By the time the person says yes, the panel may show another.
   */
  name: string
  rows: number
}

/**
 * Saves the rows of a result to a file, in a format chosen from its menu. Every
 * row that was loaded goes in, with every column in the order of the result,
 * written as Copy as writes them. When the file would leave something out, such
 * as rows past the limit, the person is told first.
 */
export function ExportButton({
  result,
  table,
  situation,
  disabled,
  writeSql,
  onSaved,
  onFailed,
}: {
  result: RowsResult
  /** The table the tab shows, which the file is named after. */
  table: TableRef | null
  /** What there is to know about the rows on screen, besides the result itself. */
  situation: Omit<ExportSituation, 'result' | 'format'>
  disabled: boolean
  /** Has the driver write the rows as INSERT statements. */
  writeSql(result: RowsResult): Promise<string>
  onSaved(file: SavedFile, said: string): void
  onFailed(said: string): void
}) {
  const [pending, setPending] = useState<Pending | null>(null)
  /** What had the keyboard when the menu opened, which gets it back afterwards. */
  const keyboardBefore = useRef<HTMLElement | null>(null)

  const giveKeyboardBack = (event: Event) => {
    const before = keyboardBefore.current
    if (!before || before === document.body || !before.isConnected) return
    event.preventDefault()
    before.focus({ preventScroll: true })
  }

  const save = async ({ format, text, name, rows }: Pending) => {
    const { label, noun, kind } = exportFormat(format)
    try {
      const file = await window.api.files.saveText({ title: `Export rows as ${label}`, name, kinds: [kind] }, fileText(text))
      if (file) onSaved(file, `Exported ${plural(rows, 'row')} as ${noun} to`)
    } catch (error) {
      onFailed(`Could not export as ${noun}. ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const choose = async (format: ExportFormat) => {
    try {
      // Written before anything is asked, so that rows which cannot be written in this format are said to be first.
      const text = format === 'insert' ? await writeSql(result) : rowsAsText(format, result.columns, result.rows)
      const made: Pending = {
        format,
        text,
        notes: beforeExport({ ...situation, result, format }),
        name: exportName(format, result.columns, table),
        rows: result.rows.length,
      }
      if (made.notes.length > 0) setPending(made)
      else await save(made)
    } catch (error) {
      const { noun } = exportFormat(format)
      onFailed(`Could not export as ${noun}. ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return (
    <>
      <DropdownMenu
        onOpenChange={(open) => {
          // Asked before the menu takes the keyboard, and a click on the button does not take it.
          if (open) keyboardBefore.current = document.activeElement as HTMLElement | null
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0"
            disabled={disabled}
            aria-label="Export"
            title="Save these rows to a file"
          >
            <Download />
            <span className="@max-2xl:hidden">Export</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          // Not while the question below opens: it takes the keyboard, and hands it back itself.
          onCloseAutoFocus={(event) => (pending ? event.preventDefault() : giveKeyboardBack(event))}
        >
          {EXPORT_FORMATS.map(({ format, label }) => (
            <DropdownMenuItem key={format} onSelect={() => void choose(format)}>
              {label}…
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
        <DialogContent
          className="w-[520px] p-4"
          // Nothing is lost by going on, and the save window that follows can still be cancelled.
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            ;(event.currentTarget as HTMLElement).querySelector<HTMLElement>('[data-export]')?.focus()
          }}
          onCloseAutoFocus={giveKeyboardBack}
        >
          {pending && (
            <>
              <DialogTitle>
                Export {plural(pending.rows, 'row')} as {exportFormat(pending.format).noun}?
              </DialogTitle>
              <DialogDescription className="mt-1.5">Before you choose where to save them:</DialogDescription>
              <ul className="mt-3 space-y-2">
                {pending.notes.map((note) => (
                  <li key={note} className="flex items-start gap-1.5 text-[12.5px]">
                    <Info className="mt-px size-3.5 shrink-0 text-muted-foreground" />
                    <span className="selectable">{note}</span>
                  </li>
                ))}
              </ul>
              <div className="mt-4 flex justify-end gap-2">
                <Button size="lg" onClick={() => setPending(null)}>
                  Cancel
                </Button>
                <Button
                  data-export
                  size="lg"
                  variant="tint"
                  onClick={() => {
                    setPending(null)
                    void save(pending)
                  }}
                >
                  Export…
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
