import type { OmarchyTheme, ThemeMode } from '@shared/api'
import { omarchyTokens } from './omarchy'

const STORAGE_KEY = 'theme'
const systemDark = window.matchMedia('(prefers-color-scheme: dark)')

/** The desktop's own theme, on Omarchy. Matching the system then means its colors too, not only light or dark. */
let omarchy: OmarchyTheme | null = window.api.desktop.omarchy
export const onOmarchy = omarchy !== null

/** The tokens the desktop's theme has set, to be cleared when it is no longer followed. */
let set: string[] = []

export function getThemeMode(): ThemeMode {
  const stored = localStorage.getItem(STORAGE_KEY)
  return stored === 'light' || stored === 'dark' ? stored : 'system'
}

export function applyTheme(mode: ThemeMode): void {
  const followed = mode === 'system' ? omarchy : null
  const resolved = followed?.mode ?? (mode === 'system' ? (systemDark.matches ? 'dark' : 'light') : mode)
  const root = document.documentElement
  root.dataset.theme = resolved

  for (const name of set) root.style.removeProperty(name)
  const tokens = Object.entries(followed ? omarchyTokens(followed) : {})
  for (const [name, value] of tokens) root.style.setProperty(name, value)
  set = tokens.map(([name]) => name)

  // Native window buttons are drawn by the OS, so tell it which colors to use.
  const css = getComputedStyle(root)
  void window.api.window.setTheme(followed?.mode ?? mode, {
    window: css.getPropertyValue('--background').trim(),
    titleBar: css.getPropertyValue('--card').trim(),
    symbols: css.getPropertyValue('--foreground').trim(),
  })
}

export function setThemeMode(mode: ThemeMode): void {
  localStorage.setItem(STORAGE_KEY, mode)
  applyTheme(mode)
}

systemDark.addEventListener('change', () => {
  if (getThemeMode() === 'system') applyTheme('system')
})

window.api.desktop.onOmarchyChange((theme) => {
  omarchy = theme
  if (getThemeMode() !== 'system') return
  applyTheme('system')
  // The editor measures its letters again when the window changes size, and the font may have changed.
  window.dispatchEvent(new Event('resize'))
})
