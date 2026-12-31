/** Following the desktop's theme, in a made-up home folder and with a made-up Hyprland. */
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OmarchyTheme } from '@shared/api'
import { hyprlandFolder, Omarchy, readPalette } from './omarchy'

const DARK = 'mode = "dark"\nbackground = "#1a1b26"\nforeground = "#a9b1d6"\nmagenta = "#ad8ee6"\n'
const LIGHT = 'mode = "light"\nbackground = "#eff1f5"\nforeground = "#4c4f69"\n'

describe('reading a palette', () => {
  it('takes values quoted or bare, with a comment after them', () => {
    const palette = readPalette(
      `# A theme\nmode = 'light'\nbackground = "#EFF1F5" # paper\nforeground = #4c4f69\ngreen='#40a02b'\n[other]\n`,
    )
    expect(palette).toMatchObject({
      mode: 'light',
      colors: { background: '#eff1f5', foreground: '#4c4f69', green: '#40a02b' },
    })
  })

  it('takes the names a terminal has for colors, and prefers the theme\'s own', () => {
    const palette = readPalette('color0 = "#000000"\nbackground = "#0e091d"\ncolor7 = "#14b9b5"\ncolor5 = "#9147a8"\n')
    expect(palette?.colors).toMatchObject({ background: '#0e091d', foreground: '#14b9b5', magenta: '#9147a8' })
  })

  it('falls back to yellow for orange, and to the color of text for the rest', () => {
    const colors = readPalette('background = "#000000"\nforeground = "#ffffff"\nyellow = "#e0af68"')?.colors
    expect(colors).toMatchObject({ orange: '#e0af68', blue: '#ffffff' })
  })

  it('goes by the background when nothing says whether the theme is light', () => {
    expect(readPalette('background = "#ffffff"\nforeground = "#000000"')?.mode).toBe('light')
    expect(readPalette('background = "#000000"\nforeground = "#ffffff"')?.mode).toBe('dark')
    expect(readPalette('background = "#777777"\nforeground = "#000000"', true)?.mode).toBe('light')
    expect(readPalette('theme_type = "dark"\nbackground = "#ffffff"\nforeground = "#000000"', true)?.mode).toBe('dark')
  })

  it('is nothing without a background and a foreground', () => {
    expect(readPalette('')).toBeNull()
    expect(readPalette('background = "#000000"')).toBeNull()
    expect(readPalette('background = "rgb(0, 0, 0)"\nforeground = "#ffffff"')).toBeNull()
  })
})

describe('finding Hyprland', () => {
  it('needs both parts of the way to its sockets', () => {
    expect(hyprlandFolder({ XDG_RUNTIME_DIR: '/run/user/1', HYPRLAND_INSTANCE_SIGNATURE: 'abc' })).toBe(
      join('/run/user/1', 'hypr', 'abc'),
    )
    expect(hyprlandFolder({ XDG_RUNTIME_DIR: '/run/user/1' })).toBeNull()
  })
})

// The sockets are Unix ones, and the desktop is a Linux one.
describe.runIf(process.platform === 'linux')('following the theme', () => {
  let home: string
  let current: string
  let omarchy: Omarchy | null
  let font: string
  let rounding: number
  let servers: Server[]
  let listeners: Socket[]
  const onChange = vi.fn<(theme: OmarchyTheme) => void>()

  /** Puts a theme in place as `omarchy theme set` does: made beside the old one, which it then replaces. */
  function setTheme(colors: string) {
    mkdirSync(join(current, 'next-theme'), { recursive: true })
    writeFileSync(join(current, 'next-theme/colors.toml'), colors)
    rmSync(join(current, 'theme'), { recursive: true, force: true })
    renameSync(join(current, 'next-theme'), join(current, 'theme'))
  }

  function follow(hyprland: string | null = null): Omarchy {
    omarchy = new Omarchy({ home, hyprland, font: async () => font, onChange })
    return omarchy
  }

  async function runHyprland(): Promise<string> {
    const folder = join(home, 'hypr')
    mkdirSync(folder)
    const answers = createServer((socket) => {
      socket.on('data', (asked) => {
        expect(asked.toString()).toBe('j/getoption decoration:rounding')
        socket.end(`{"option": "decoration:rounding", "int": ${rounding}, "set": true }`)
      })
    })
    const events = createServer((socket) => void listeners.push(socket))
    servers = [answers, events]
    await new Promise<void>((resolve) => answers.listen(join(folder, '.socket.sock'), resolve))
    await new Promise<void>((resolve) => events.listen(join(folder, '.socket2.sock'), resolve))
    return folder
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'hedgerow-omarchy-'))
    current = join(home, '.local/state/omarchy/current')
    omarchy = null
    font = 'JetBrainsMono Nerd Font'
    rounding = 0
    servers = []
    listeners = []
    onChange.mockClear()
  })

  afterEach(() => {
    omarchy?.close()
    for (const socket of listeners) socket.destroy()
    for (const server of servers) server.close()
    rmSync(home, { recursive: true, force: true })
  })

  it('has no theme on another desktop', async () => {
    const other = follow()
    await other.start()
    expect(other.theme()).toBeNull()
  })

  it('has the whole theme once it has started', async () => {
    setTheme(DARK)
    rounding = 6
    const followed = follow(await runHyprland())
    await followed.start()
    expect(followed.theme()).toMatchObject({
      mode: 'dark',
      colors: { background: '#1a1b26', magenta: '#ad8ee6' },
      radius: 6,
      font: 'JetBrainsMono Nerd Font',
    })
  })

  it('has square corners when Hyprland cannot be reached', async () => {
    setTheme(DARK)
    const followed = follow(join(home, 'gone'))
    await followed.start()
    expect(followed.theme()?.radius).toBe(0)
  })

  it('says when the theme is replaced, each time', async () => {
    setTheme(DARK)
    await follow().start()
    setTheme(LIGHT)
    await vi.waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'light' })))
    setTheme(DARK)
    await vi.waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'dark' })))
  })

  it('keeps the theme it has while there is none to read', async () => {
    setTheme(DARK)
    const followed = follow()
    await followed.start()
    rmSync(join(current, 'theme'), { recursive: true })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(followed.theme()?.mode).toBe('dark')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('asks for the corners again when Hyprland has read its settings, and says so only when they changed', async () => {
    setTheme(DARK)
    await follow(await runHyprland()).start()
    await vi.waitFor(() => expect(listeners).toHaveLength(1))
    listeners[0].write('workspace>>2\nconfigrel')
    rounding = 12
    listeners[0].write('oaded>>\n')
    await vi.waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ radius: 12 })))
    listeners[0].write('configreloaded>>\n')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('takes on another font when one is set', async () => {
    setTheme(DARK)
    mkdirSync(join(home, '.config/fontconfig'), { recursive: true })
    await follow().start()
    font = 'CaskaydiaMono Nerd Font'
    writeFileSync(join(home, '.config/fontconfig/fonts.conf'), '<fontconfig/>')
    await vi.waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ font: 'CaskaydiaMono Nerd Font' })),
    )
  })
})
