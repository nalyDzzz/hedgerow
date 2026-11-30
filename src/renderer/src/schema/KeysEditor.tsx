import { ArrowRight, Plus, Trash2, Undo2 } from 'lucide-react'
import type { DesignHints, IndexKind, ReferenceAction, TableInfo } from '@shared/driver'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { nextId, partLabel, type ForeignKeyDraft, type IndexDraft, type TableDraft } from './drafts'
import { CellInput, CellSelect, HeaderCell, Picker, type Choice } from './fields'

const KIND_LABELS: Record<IndexKind, string> = {
  primary: 'Primary key',
  unique: 'Unique',
  index: 'Index',
  fulltext: 'Full text',
  spatial: 'Spatial',
}

/** The columns that can still be picked: the ones that stay, and are not picked already. */
function columnChoices(draft: TableDraft, taken: number[]): Choice[] {
  return draft.columns
    .filter((column) => !column.dropped && !taken.includes(column.id))
    .map((column) => ({ key: String(column.id), label: column.name.trim() || 'unnamed' }))
}

/** The button at the end of a row: marks what the table has to be dropped, or removes what was only just added. */
function RemoveButton({
  isNew,
  dropped,
  what,
  disabled,
  onClick,
}: {
  isNew: boolean
  dropped: boolean
  what: string
  disabled: boolean
  onClick(): void
}) {
  if (dropped) {
    return (
      <Button size="sm" variant="ghost" disabled={disabled} title={`Keep ${what} after all`} onClick={onClick}>
        <Undo2 />
        Keep
      </Button>
    )
  }
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      disabled={disabled}
      title={isNew ? `Remove ${what}` : `Drop ${what}`}
      aria-label={isNew ? `Remove ${what}` : `Drop ${what}`}
      onClick={onClick}
    >
      <Trash2 />
    </Button>
  )
}

/** Marks an item the table has, or takes one out that was only added here. */
function removed<T extends { id: number; was?: string; dropped: boolean }>(list: T[], id: number): T[] {
  return list.flatMap((item) => {
    if (item.id !== id) return [item]
    return item.was === undefined ? [] : [{ ...item, dropped: !item.dropped }]
  })
}

const INDEX_GRID = 'grid grid-cols-[124px_minmax(140px,1fr)_minmax(220px,2fr)_70px] items-center gap-x-1.5'

interface EditorProps {
  draft: TableDraft
  hints: DesignHints
  disabled: boolean
  onChange(draft: TableDraft): void
}

/** The primary key and the indexes of a table. */
export function IndexesEditor({ draft, hints, disabled, onChange }: EditorProps) {
  const patch = (id: number, change: Partial<IndexDraft>) =>
    onChange({ ...draft, indexes: draft.indexes.map((index) => (index.id === id ? { ...index, ...change } : index)) })
  const hasPrimary = draft.indexes.some((index) => index.kind === 'primary' && !index.dropped)

  return (
    <div role="table" aria-label="Indexes" className="min-w-[640px]">
      <div role="row" className={cn(INDEX_GRID, 'sticky top-0 z-10 h-7 border-b border-border bg-popover px-3')}>
        <HeaderCell>Kind</HeaderCell>
        <HeaderCell>Name</HeaderCell>
        <HeaderCell title="In the order the index holds them">Columns</HeaderCell>
        <HeaderCell />
      </div>
      {draft.indexes.length === 0 && (
        <p className="px-4 py-3 text-[12.5px] text-faint">This table has no primary key and no indexes.</p>
      )}
      {draft.indexes.map((index) => {
        const what = index.kind === 'primary' ? 'the primary key' : index.name.trim() ? index.name.trim() : 'this index'
        const off = disabled || index.dropped
        const taken = index.parts.flatMap((part) => ('column' in part ? [part.column] : []))
        return (
          <div
            key={index.id}
            role="row"
            data-index={index.kind === 'primary' ? 'PRIMARY' : index.name}
            data-dropped={index.dropped || undefined}
            className={cn(
              INDEX_GRID,
              'min-h-9 border-b border-border/60 px-3',
              index.was === undefined && 'shadow-[inset_3px_0_0_var(--foreground)]',
              index.dropped && 'bg-muted/50 text-faint [&_input]:text-faint [&_input]:line-through [&_span]:line-through',
            )}
          >
            <CellSelect
              value={index.kind}
              disabled={off}
              aria-label={`Kind of ${what}`}
              onChange={(event) => {
                const kind = event.target.value as IndexKind
                patch(index.id, { kind, ...(kind === 'primary' ? { name: '' } : {}) })
              }}
            >
              {/* A table has one primary key, so it is only offered where there is none yet. */}
              {(index.kind === 'primary' || !hasPrimary) && <option value="primary">{KIND_LABELS.primary}</option>}
              {hints.indexKinds.map((kind) => (
                <option key={kind} value={kind}>
                  {KIND_LABELS[kind]}
                </option>
              ))}
            </CellSelect>
            {index.kind === 'primary' ? (
              <span className="px-1.5 text-[12px] text-faint">has no name of its own</span>
            ) : (
              <CellInput
                value={index.name}
                disabled={off}
                aria-label={`Name of ${what}`}
                placeholder="named by the database"
                onChange={(event) => patch(index.id, { name: event.target.value })}
              />
            )}
            <Picker
              chosen={index.parts.map((part, at) => ({ key: String(at), label: partLabel(part, draft.columns) }))}
              options={columnChoices(draft, taken)}
              addLabel={`Add a column to ${what}`}
              empty="no columns yet"
              disabled={off}
              onAdd={(key) => patch(index.id, { parts: [...index.parts, { column: Number(key) }] })}
              onRemove={(at) => patch(index.id, { parts: index.parts.filter((_, each) => each !== at) })}
            />
            <div className="flex justify-end">
              <RemoveButton
                isNew={index.was === undefined}
                dropped={index.dropped}
                what={what}
                disabled={disabled}
                onClick={() => onChange({ ...draft, indexes: removed(draft.indexes, index.id) })}
              />
            </div>
          </div>
        )
      })}
      <div className="px-2 py-1.5">
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled}
          onClick={() =>
            onChange({
              ...draft,
              indexes: [...draft.indexes, { id: nextId(), name: '', kind: 'index', parts: [], extra: '', dropped: false }],
            })
          }
        >
          <Plus />
          Add index
        </Button>
      </div>
    </div>
  )
}

const ACTION_LABELS: Record<ReferenceAction, string> = {
  'NO ACTION': 'refuse it',
  RESTRICT: 'refuse it (RESTRICT)',
  CASCADE: 'do the same here (CASCADE)',
  'SET NULL': 'set NULL here',
  'SET DEFAULT': 'set the default here',
}

interface ForeignKeysEditorProps extends EditorProps {
  /** The database the table is in, where the tables it can point at are looked for. */
  database: string
  /** The tables of that database, as far as they are known. */
  tables: TableInfo[]
}

/** The foreign keys of a table: which of its columns point at which columns of another. */
export function ForeignKeysEditor({ draft, hints, disabled, database, tables, onChange }: ForeignKeysEditorProps) {
  const patch = (id: number, change: Partial<ForeignKeyDraft>) =>
    onChange({ ...draft, foreignKeys: draft.foreignKeys.map((key) => (key.id === id ? { ...key, ...change } : key)) })
  const targets = tables.filter((table) => table.type === 'table')

  return (
    <div aria-label="Foreign keys" className="min-w-[760px]">
      {draft.foreignKeys.length === 0 && (
        <p className="px-4 py-3 text-[12.5px] text-faint">
          This table has no foreign keys. One makes a column hold only values that exist in a column of another table.
        </p>
      )}
      {draft.foreignKeys.map((key) => {
        const what = key.name.trim() || 'this foreign key'
        const off = disabled || key.dropped
        const elsewhere = key.database.toLowerCase() !== database.toLowerCase()
        const target = elsewhere ? undefined : targets.find((table) => table.name.toLowerCase() === key.table.toLowerCase())
        // Chosen by name, and the list has every table of this database. One in another database is shown as it is.
        const value = elsewhere ? `${key.database}.${key.table}` : (target?.name ?? key.table)
        const actions = [...new Set([...hints.referenceActions, key.onDelete, key.onUpdate])]
        return (
          <div
            key={key.id}
            data-foreign-key={key.name}
            data-dropped={key.dropped || undefined}
            className={cn(
              'border-b border-border/60 px-3 py-2',
              key.was === undefined && 'shadow-[inset_3px_0_0_var(--foreground)]',
              key.dropped && 'bg-muted/50 text-faint [&_input]:text-faint [&_input]:line-through [&_span]:line-through',
            )}
          >
            <div className="flex items-center gap-2">
              <div className="w-[200px] shrink-0">
                <CellInput
                  value={key.name}
                  disabled={off}
                  aria-label={`Name of ${what}`}
                  placeholder="named by the database"
                  className="border-border font-medium"
                  onChange={(event) => patch(key.id, { name: event.target.value })}
                />
              </div>
              <div className="min-w-0 flex-1">
                <Picker
                  chosen={key.columns.map((column) => ({
                    key: String(column),
                    label: draft.columns.find((each) => each.id === column)?.name.trim() || 'unnamed',
                  }))}
                  options={columnChoices(draft, key.columns)}
                  addLabel={`Add a column of this table to ${what}`}
                  empty="columns of this table"
                  disabled={off}
                  onAdd={(column) => patch(key.id, { columns: [...key.columns, Number(column)] })}
                  onRemove={(at) => patch(key.id, { columns: key.columns.filter((_, each) => each !== at) })}
                />
              </div>
              <ArrowRight className="size-3.5 shrink-0 text-faint" aria-label="points at" />
              <div className="w-[170px] shrink-0">
                <CellSelect
                  value={value}
                  disabled={off}
                  aria-label={`The table ${what} points at`}
                  onChange={(event) => {
                    const chosen = targets.find((table) => table.name === event.target.value)
                    if (!chosen) return
                    // Most keys point at the other table's primary key, so that is where it starts.
                    const primary = chosen.columns.filter((column) => column.key === 'primary').map((column) => column.name)
                    patch(key.id, { database, table: chosen.name, referenced: primary })
                  }}
                >
                  {!target && <option value={value}>{key.table ? value : 'choose a table'}</option>}
                  {targets.map((table) => (
                    <option key={table.name} value={table.name}>
                      {table.name}
                    </option>
                  ))}
                </CellSelect>
              </div>
              <div className="min-w-0 flex-1">
                <Picker
                  chosen={key.referenced.map((name) => ({ key: name, label: name }))}
                  options={(target?.columns ?? [])
                    .filter((column) => !key.referenced.includes(column.name))
                    .map((column) => ({ key: column.name, label: column.name }))}
                  addLabel={`Add the column of ${key.table || 'the other table'} that ${what} points at`}
                  empty={key.table ? `columns of ${key.table}` : 'its columns'}
                  disabled={off || elsewhere}
                  onAdd={(name) => patch(key.id, { referenced: [...key.referenced, name] })}
                  onRemove={(at) => patch(key.id, { referenced: key.referenced.filter((_, each) => each !== at) })}
                />
              </div>
              <RemoveButton
                isNew={key.was === undefined}
                dropped={key.dropped}
                what={what}
                disabled={disabled}
                onClick={() => onChange({ ...draft, foreignKeys: removed(draft.foreignKeys, key.id) })}
              />
            </div>
            <div className="mt-1 flex items-center gap-2 pl-1 text-[12px] text-muted-foreground">
              <label className="flex items-center gap-1.5">
                When the row pointed at is deleted
                <CellSelect
                  value={key.onDelete}
                  disabled={off}
                  className="h-6 w-auto text-[12px]"
                  onChange={(event) => patch(key.id, { onDelete: event.target.value as ReferenceAction })}
                >
                  {actions.map((action) => (
                    <option key={action} value={action}>
                      {ACTION_LABELS[action]}
                    </option>
                  ))}
                </CellSelect>
              </label>
              <label className="ml-3 flex items-center gap-1.5">
                When its key changes
                <CellSelect
                  value={key.onUpdate}
                  disabled={off}
                  className="h-6 w-auto text-[12px]"
                  onChange={(event) => patch(key.id, { onUpdate: event.target.value as ReferenceAction })}
                >
                  {actions.map((action) => (
                    <option key={action} value={action}>
                      {ACTION_LABELS[action]}
                    </option>
                  ))}
                </CellSelect>
              </label>
            </div>
          </div>
        )
      })}
      <div className="px-2 py-1.5">
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled}
          onClick={() =>
            onChange({
              ...draft,
              foreignKeys: [
                ...draft.foreignKeys,
                {
                  id: nextId(),
                  name: '',
                  columns: [],
                  database,
                  table: '',
                  referenced: [],
                  onDelete: hints.referenceActions[0],
                  onUpdate: hints.referenceActions[0],
                  dropped: false,
                },
              ],
            })
          }
        >
          <Plus />
          Add foreign key
        </Button>
      </div>
    </div>
  )
}
