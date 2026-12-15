import { restorableTabs, snapshotTabs } from './lib/kept-tabs'
import { useStore } from './store'

const api = window.api

/** How long after a change to the tabs they are kept. Typing goes on meanwhile, and is kept with them. */
const KEEP_AFTER = 500

let started = false
/** The tabs as they were last kept, so that a change that leaves them the same writes nothing. */
let lastKept = ''
let waiting: ReturnType<typeof setTimeout> | null = null
/** Tabs that came back and have not been shown yet. Their connection is opened when they are. */
const notShownYet = new Set<string>()

function keepNow(): void {
  if (waiting !== null) clearTimeout(waiting)
  waiting = null
  const { tabs, activeTabId } = useStore.getState()
  const kept = snapshotTabs(tabs, activeTabId)
  const text = JSON.stringify(kept)
  if (text === lastKept) return
  lastKept = text
  // Not kept, so the next change tries again.
  api.tabs.keep(kept).catch(() => {
    if (lastKept === text) lastKept = ''
  })
}

/** Connects a tab that came back the first time it shows, as a new tab connects when it is opened. */
function showing(tabId: string | null): void {
  if (tabId === null || !notShownYet.delete(tabId)) return
  const state = useStore.getState()
  const tab = state.tabs.find((each) => each.id === tabId)
  if (!tab) return
  void state.connect(tab.connectionId).then(() => {
    if (tab.database) void useStore.getState().loadSchema(tab.connectionId, tab.database)
  })
}

/**
 * Brings back the tabs that were open when the app last closed, then keeps the open
 * tabs a moment after each change, and again as the window closes. Call once, after
 * the saved connections are loaded: a tab whose connection was deleted is left out.
 */
export async function keepTabs(): Promise<void> {
  if (started) return
  started = true
  try {
    const loaded = await api.tabs.load()
    const kept = restorableTabs(loaded, new Set(useStore.getState().connections.map((connection) => connection.id)))
    for (const tab of kept.tabs) notShownYet.add(tab.id)
    useStore.getState().restoreTabs(kept)
    // What was kept is on disk. Anything the restore left out goes at the first keep below.
    lastKept = JSON.stringify(loaded)
  } catch {
    // Nothing could be read, so there is nothing to bring back. What is on disk is left as it is until a tab changes.
    lastKept = JSON.stringify(snapshotTabs([], null))
  }

  useStore.subscribe((state, before) => {
    if (state.activeTabId !== before.activeTabId) showing(state.activeTabId)
    if ((state.tabs !== before.tabs || state.activeTabId !== before.activeTabId) && waiting === null) {
      waiting = setTimeout(keepNow, KEEP_AFTER)
    }
  })
  showing(useStore.getState().activeTabId)
  keepNow()
  // Closing the window cannot wait for the timer. The call is on its way before the page goes.
  window.addEventListener('pagehide', () => keepNow())
}
