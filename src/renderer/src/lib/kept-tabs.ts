import type { KeptTab, KeptTabs } from '@shared/api'

/**
 * The tabs that are open, as they are kept while the app is closed: what each was set to run, and nothing it
 * holds. The values given for parameters are not kept either: nothing typed into that window is written to disk.
 */
export function snapshotTabs(tabs: readonly KeptTab[], activeTabId: string | null): KeptTabs {
  return {
    tabs: tabs.map(({ id, connectionId, title, database, sql, rowLimit }) => ({
      id,
      connectionId,
      title,
      database,
      sql,
      ...(rowLimit === undefined ? {} : { rowLimit }),
    })),
    activeTabId: tabs.some((tab) => tab.id === activeTabId) ? activeTabId : null,
  }
}

/**
 * The kept tabs that can come back: those whose connection is still saved. When the
 * tab that was showing cannot, the one after it shows instead, as when it is closed.
 */
export function restorableTabs(kept: KeptTabs, connectionIds: ReadonlySet<string>): KeptTabs {
  const seen = new Set<string>()
  const restorable = (tab: KeptTab) => {
    if (seen.has(tab.id)) return false
    seen.add(tab.id)
    return connectionIds.has(tab.connectionId)
  }
  const tabs: KeptTab[] = []
  let activeTabId: string | null = null
  let afterActive = false
  for (const tab of kept.tabs) {
    if (tab.id === kept.activeTabId) afterActive = true
    if (!restorable(tab)) continue
    tabs.push(tab)
    if (afterActive && activeTabId === null) activeTabId = tab.id
  }
  return { tabs, activeTabId: activeTabId ?? tabs.at(-1)?.id ?? null }
}

/** The row limit a kept tab comes back with: the one it was kept with, if that is still one to choose, or else `fallback`. */
export function keptRowLimit(tab: KeptTab, choices: readonly number[], fallback: number): number {
  return tab.rowLimit !== undefined && choices.includes(tab.rowLimit) ? tab.rowLimit : fallback
}

/** The highest number in a title such as "Query 3", so that a new tab can count on from it. 0 when there is none. */
export function lastQueryNumber(titles: readonly string[]): number {
  let last = 0
  for (const title of titles) {
    const number = /^Query (\d+)$/.exec(title)?.[1]
    if (number) last = Math.max(last, Number(number))
  }
  return last
}
