/**
 * Which password storage Chromium uses on Linux.
 *
 * Chromium goes by the name of the desktop. On one it does not know, such as
 * Hyprland or Sway, it uses none, even with a keyring running, and a saved
 * password would then be forgotten when the app closes. GNOME Keyring,
 * KeePassXC and others all answer to the same interface, so that is what to
 * ask for everywhere except on KDE, where Chromium finds KWallet by itself.
 *
 * With no keyring running, asking for one changes nothing: there is no
 * encryption either way, and passwords are held until the app closes.
 */
export function passwordStore(platform: string, env: NodeJS.ProcessEnv, chosen: boolean): string | null {
  // Someone who starts the app with --password-store knows which they want.
  if (platform !== 'linux' || chosen) return null
  const desktops = (env.XDG_CURRENT_DESKTOP ?? '').toUpperCase().split(':')
  return desktops.includes('KDE') ? null : 'gnome-libsecret'
}
