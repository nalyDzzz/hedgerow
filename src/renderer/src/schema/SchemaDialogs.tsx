import { useStore } from '@/store'
import { TableActionDialog } from './TableActionDialog'
import { TableDialog } from './TableDialog'

/** The window that changes a table, when one was asked for from the tree. */
export function SchemaDialogs() {
  const dialog = useStore((state) => state.schemaDialog)
  const close = () => useStore.getState().setSchemaDialog(null)
  if (!dialog) return null
  // A window of its own for each table, so that nothing typed for one is shown for the next.
  const key = `${dialog.kind}:${dialog.connectionId}:${dialog.kind === 'create' ? dialog.database : `${dialog.table.database}.${dialog.table.table}`}`
  if (dialog.kind === 'create' || dialog.kind === 'alter') return <TableDialog key={key} target={dialog} onClose={close} />
  return <TableActionDialog key={key} action={dialog} onClose={close} />
}
