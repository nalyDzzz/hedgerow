import { describe, expect, it } from 'vitest'
import { passwordStore } from './keyring'

const on = (desktop?: string, platform = 'linux', chosen = false) =>
  passwordStore(platform, { XDG_CURRENT_DESKTOP: desktop }, chosen)

describe('which password storage to ask for', () => {
  it('is the keyring on a desktop Chromium does not know', () => {
    expect(on('Hyprland')).toBe('gnome-libsecret')
    expect(on('sway:wlroots')).toBe('gnome-libsecret')
    expect(on(undefined)).toBe('gnome-libsecret')
  })

  it('is left to Chromium on KDE, which has its own', () => {
    expect(on('KDE')).toBeNull()
  })

  it('is left alone when it was chosen, and on other systems', () => {
    expect(on('Hyprland', 'linux', true)).toBeNull()
    expect(on(undefined, 'win32')).toBeNull()
    expect(on(undefined, 'darwin')).toBeNull()
  })
})
