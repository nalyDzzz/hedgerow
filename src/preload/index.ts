import { contextBridge, ipcRenderer } from 'electron'
import { API_CHANNELS, OMARCHY_CHANNEL, type AppApi, type IpcEnvelope, type OmarchyTheme } from '@shared/api'

// Builds `window.api` from the channel list: "sessions:execute" becomes api.sessions.execute().
const desktop: AppApi['desktop'] = {
  // Asked for without a promise, so that the page has it before it draws anything. The answer is already there.
  omarchy: ipcRenderer.sendSync(OMARCHY_CHANNEL) as OmarchyTheme | null,
  onOmarchyChange: (listener) => {
    ipcRenderer.on(OMARCHY_CHANNEL, (_event, theme: OmarchyTheme) => listener(theme))
  },
}
const api: Record<string, unknown> = { platform: process.platform, desktop }

for (const channel of API_CHANNELS) {
  const [group, method] = channel.split(':')
  const target = (api[group] ??= {}) as Record<string, unknown>
  target[method] = async (...args: unknown[]) => {
    const envelope: IpcEnvelope<unknown> = await ipcRenderer.invoke(channel, ...args)
    if (envelope.ok) return envelope.value
    throw new Error(envelope.error.message)
  }
}

contextBridge.exposeInMainWorld('api', api as unknown as AppApi)
