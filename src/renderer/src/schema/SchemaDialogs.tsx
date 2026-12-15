import { useStore } from '@/store'
import { DiagramDialog } from './DiagramDialog'
import { DropProgramDialog } from './DropProgramDialog'
import { ImportDialog } from './ImportDialog'
import { TableActionDialog } from './TableActionDialog'
import { TableDialog } from './TableDialog'

/** The window that changes a table, when one was asked for from the tree. */
export function SchemaDialogs() {
  const dialog = useStore((state) => state.schemaDialog)
  const close = () => useStore.getState().setSchemaDialog(null)
  if (!dialog) return null
  if (dialog.kind === 'dropProgram') {
    const { connectionId, program } = dialog
    const key = JSON.stringify([connectionId, program.database, program.kind, program.name])
    return <DropProgramDialog key={key} connectionId={connectionId} program={program} onClose={close} />
  }
  if (dialog.kind === 'import') {
    const key = JSON.stringify(['import', dialog.connectionId, dialog.database, dialog.table])
    return <ImportDialog key={key} target={dialog} onClose={close} />
  }
  if (dialog.kind === 'diagram') {
    const key = JSON.stringify([dialog.connectionId, dialog.database, dialog.table ?? null])
    return <DiagramDialog key={key} target={dialog} onClose={close} />
  }
  // A window of its own for each table, so that nothing typed for one is shown for the next.
  const key = `${dialog.kind}:${dialog.connectionId}:${dialog.kind === 'create' ? dialog.database : `${dialog.table.database}.${dialog.table.table}`}`
  if (dialog.kind === 'create' || dialog.kind === 'alter') return <TableDialog key={key} target={dialog} onClose={close} />
  return <TableActionDialog key={key} action={dialog} onClose={close} />
}
