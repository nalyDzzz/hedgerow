import { useEffect, useState } from 'react'
import { ConnectionDialog } from '@/components/ConnectionDialog'
import { DiscardChangesDialog } from '@/components/DiscardChangesDialog'
import { EmptyState } from '@/components/EmptyState'
import { HistoryDialog, useHistory } from '@/components/HistoryDialog'
import { EveryRowDialog } from '@/components/EveryRowDialog'
import { ParametersDialog } from '@/components/ParametersDialog'
import { ResizeHandle } from '@/components/ResizeHandle'
import { Sidebar } from '@/components/Sidebar'
import { StatusBar } from '@/components/StatusBar'
import { TitleBar } from '@/components/TitleBar'
import { UpdateDialog } from '@/components/UpdateDialog'
import { Workspace } from '@/components/Workspace'
import { keepTabs } from '@/kept-tabs'
import { isMac, modalOpen } from '@/lib/utils'
import { SchemaDialogs } from '@/schema/SchemaDialogs'
import { useActiveConnection, useActiveTab, useStore } from '@/store'
import { useUpdates } from '@/updates'

const SIDEBAR_WIDTH_KEY = 'sidebarWidth'

/**
 * Ctrl+Alt+E, or Command+Option+E on a Mac, as in DataGrip. On Windows it is matched by the
 * letter it types, since there Ctrl+Alt is also AltGr, and AltGr+E types a letter of its own,
 * such as € or é, on many keyboards.
 */
function opensHistory(event: KeyboardEvent): boolean {
  if (!event.altKey || event.shiftKey) return false
  return isMac ? event.metaKey && event.code === 'KeyE' : event.ctrlKey && event.key.toLowerCase() === 'e'
}

export function App() {
  const tab = useActiveTab()
  const connection = useActiveConnection()
  const [sidebarWidth, setSidebarWidth] = useState(() => Number(localStorage.getItem(SIDEBAR_WIDTH_KEY)) || 260)

  useEffect(() => {
    void useStore.getState().loadConnections().then(keepTabs)
    useUpdates.getState().start()
  }, [])

  // Tint the whole window, dialogs and menus included, with the active connection's color.
  useEffect(() => {
    const root = document.documentElement
    if (connection) {
      root.style.setProperty('--conn-h', String(connection.hue))
      root.style.setProperty('--conn-c', 'var(--tint-chroma)')
    } else {
      root.style.setProperty('--conn-c', '0')
    }
  }, [connection])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (opensHistory(event) && !modalOpen()) {
        const state = useStore.getState()
        const active = state.tabs.find((t) => t.id === state.activeTabId)
        const connectionId = active?.connectionId ?? state.focusedConnectionId
        if (!connectionId) return
        event.preventDefault()
        useHistory.getState().show(connectionId)
        return
      }
      if (!(event.ctrlKey || event.metaKey) || event.altKey || modalOpen()) return
      const state = useStore.getState()
      const active = state.tabs.find((t) => t.id === state.activeTabId)
      const key = event.key.toLowerCase()

      if (key === 't') {
        const connectionId = active?.connectionId ?? state.focusedConnectionId ?? state.connections[0]?.id
        if (!connectionId) return
        event.preventDefault()
        state.newTab(connectionId, { database: active?.database })
      } else if (key === 'w' && active) {
        event.preventDefault()
        state.closeTab(active.id)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <div className="flex h-full flex-col">
      <TitleBar />
      <div className="flex min-h-0 flex-1">
        {/* In a narrow window, such as a tile beside another, the tabs keep most of the room. */}
        <div className="shrink-0" style={{ width: `min(${sidebarWidth}px, 40vw)` }}>
          <Sidebar />
        </div>
        <ResizeHandle
          axis="x"
          value={sidebarWidth}
          min={180}
          max={520}
          onChange={(width) => {
            setSidebarWidth(width)
            localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width))
          }}
        />
        <main className="min-w-0 flex-1">{tab ? <Workspace tab={tab} /> : <EmptyState />}</main>
      </div>
      <StatusBar />
      <ConnectionDialog />
      <DiscardChangesDialog />
      <EveryRowDialog />
      <ParametersDialog />
      <SchemaDialogs />
      <UpdateDialog />
      <HistoryDialog />
    </div>
  )
}
