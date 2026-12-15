import { create } from 'zustand'
import type { TableRef } from '@shared/driver'
import type { Arrangement } from './lib/columns'
import { useStore } from './store'

/**
 * How the columns of results were arranged: hidden, moved and pinned. It lasts
 * while the app is open.
 *
 * A table's rows keep their arrangement when the table is filtered, ordered or
 * paged, and when it is opened again, in this tab or another, because it is
 * kept for the table. A query's results keep theirs in their tab for as long as
 * a statement there returns the same columns, so running it again changes
 * nothing, and a statement with other columns starts from the result as it stands.
 */
interface ArrangementState {
  byKey: Record<string, Arrangement>
  /** Keeps an arrangement, or with undefined goes back to the result as it stands. */
  arrange(key: string, arrangement: Arrangement | undefined): void
}

export const useArrangements = create<ArrangementState>()((set) => ({
  byKey: {},
  arrange(key, arrangement) {
    set((state) => {
      const byKey = { ...state.byKey }
      if (arrangement) byKey[key] = arrangement
      else delete byKey[key]
      return { byKey }
    })
  },
}))

/**
 * The results a tab showed while it was a table's, by tab and result, with the
 * table's key. Editing the SQL makes the tab a query, but the rows on screen are
 * still the table's until something else runs, and keep its arrangement until then.
 */
const shownAsTable = new Map<string, string>()

/** Where the arrangement of a result is kept. `keys` are its columns' keys. */
export function arrangementKey(
  tab: { id: string; connectionId: string; table: TableRef | null },
  entryId: number,
  keys: string[],
): string {
  const entry = `${tab.id}\u0000${entryId}`
  if (tab.table) {
    const key = `table\u0000${tab.connectionId}\u0000${tab.table.database}\u0000${tab.table.table}`
    shownAsTable.set(entry, key)
    return key
  }
  return shownAsTable.get(entry) ?? `query\u0000${tab.id}\u0000${keys.join('\u0001')}`
}

// A closed tab takes the arrangements of its queries with it. A table's stay, for when it is opened again.
useStore.subscribe((state, before) => {
  if (state.tabs === before.tabs) return
  const open = new Set(state.tabs.map((tab) => tab.id))
  const closed = before.tabs.filter((tab) => !open.has(tab.id)).map((tab) => tab.id)
  if (closed.length === 0) return
  for (const entry of shownAsTable.keys()) {
    if (closed.some((id) => entry.startsWith(`${id}\u0000`))) shownAsTable.delete(entry)
  }
  const { byKey } = useArrangements.getState()
  const gone = Object.keys(byKey).filter((key) => closed.some((id) => key.startsWith(`query\u0000${id}\u0000`)))
  if (gone.length === 0) return
  const kept = { ...byKey }
  gone.forEach((key) => delete kept[key])
  useArrangements.setState({ byKey: kept })
})
