/**
 * Omarchy, the Linux desktop: its theme, followed while the app runs.
 *
 * Omarchy gives every app the same few things to go by, and this reads them:
 *
 * - The palette, in `colors.toml` in a folder that is replaced when the theme changes.
 * - How round windows are, which Hyprland answers on a socket, and says when it may have changed.
 * - The monospace font, which `omarchy font set` writes into fontconfig's settings.
 *
 * Everything is only read. On any other desktop the folder is not there, and
 * nothing here does anything. Nothing here imports Electron, so it can be
 * tested with a made-up home folder.
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { join } from 'node:path'
import type { OmarchyColor, OmarchyTheme } from '@shared/api'

/**
 * The other names a color goes by, in the order Omarchy itself tries them (`omarchy-theme-color`).
 * A theme made for an older version names its colors as a terminal does.
 */
const COLOR_NAMES: Record<OmarchyColor, string[]> = {
  background: ['background', 'bg', 'color0'],
  foreground: ['foreground', 'fg', 'color7'],
  green: ['green', 'color2'],
  yellow: ['yellow', 'color3'],
  orange: ['orange', 'yellow', 'color3'],
  blue: ['blue', 'color4'],
  magenta: ['magenta', 'color5', 'purple'],
}

type Palette = Pick<OmarchyTheme, 'mode' | 'colors'>

/**
 * The colors in a `colors.toml`, and whether they make a light or a dark theme. Values may be quoted or
 * bare, with a comment after them. `lightMark` is whether the theme has the file that used to mark a light one.
 * Null without a background and a foreground, which everything else is made from.
 */
export function readPalette(text: string, lightMark = false): Palette | null {
  const values = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_-]+)\s*=\s*(["']?)(#[0-9a-fA-F]{6}|light|dark)\2\s*(?:#.*)?$/.exec(line)
    if (match) values.set(match[1], match[3].toLowerCase())
  }

  const colors: Partial<Record<OmarchyColor, string>> = {}
  for (const [color, names] of Object.entries(COLOR_NAMES) as [OmarchyColor, string[]][]) {
    colors[color] = names.map((name) => values.get(name)).find((value) => value?.startsWith('#'))
  }
  const { background, foreground } = colors
  if (!background || !foreground) return null

  const said = values.get('mode') ?? values.get('theme_type')
  const brightness = [1, 3, 5].reduce((sum, at) => sum + Number.parseInt(background.slice(at, at + 2), 16), 0)
  const light = said ? said === 'light' : lightMark || brightness > 382
  // A color the theme leaves out is drawn as text.
  const complete = Object.fromEntries(
    Object.keys(COLOR_NAMES).map((color) => [color, colors[color as OmarchyColor] ?? foreground]),
  ) as Record<OmarchyColor, string>
  return { mode: light ? 'light' : 'dark', colors: complete }
}

/** Asks Hyprland how round its windows are, in pixels. Null when it does not say. */
function askRounding(socketFolder: string): Promise<number | null> {
  return new Promise((resolve) => {
    let answer = ''
    const socket = createConnection(join(socketFolder, '.socket.sock'))
    const finish = () => {
      socket.destroy()
      const found = /"int":\s*(\d+)/.exec(answer)
      resolve(found ? Number(found[1]) : null)
    }
    socket.setTimeout(500, finish)
    socket.on('connect', () => socket.write('j/getoption decoration:rounding'))
    socket.on('data', (data) => (answer += data.toString()))
    socket.on('end', finish)
    socket.on('error', finish)
  })
}

/** The font fontconfig gives for "monospace". Null when it cannot be asked. */
function askFont(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('fc-match', ['-f', '%{family[0]}', 'monospace'], { timeout: 1000 }, (error, stdout) =>
      resolve(error ? null : stdout.trim() || null),
    )
  })
}

export interface OmarchyContext {
  home: string
  /** The folder of the running Hyprland's sockets, when there is one. */
  hyprland: string | null
  font?: () => Promise<string | null>
  /** Called with the theme whenever something in it changed. */
  onChange(theme: OmarchyTheme): void
}

/** Where the running Hyprland keeps its sockets, going by the environment it starts programs with. */
export function hyprlandFolder(env: NodeJS.ProcessEnv): string | null {
  const { XDG_RUNTIME_DIR: runtime, HYPRLAND_INSTANCE_SIGNATURE: instance } = env
  return runtime && instance ? join(runtime, 'hypr', instance) : null
}

export class Omarchy {
  private readonly folder: string
  private palette: Palette | null = null
  private radius = 0
  private font: string | null = null
  private readonly watchers: FSWatcher[] = []
  private events: Socket | null = null
  private closed = false

  constructor(private readonly context: OmarchyContext) {
    this.folder = join(context.home, '.local/state/omarchy/current')
  }

  /** The theme as it was last read, or null on another desktop. */
  theme(): OmarchyTheme | null {
    return this.palette && { ...this.palette, radius: this.radius, font: this.font }
  }

  /** Reads the theme and starts following it. Resolves once `theme()` is complete, and never rejects. */
  async start(): Promise<void> {
    this.readColors()
    if (!this.palette) return

    // Changing the theme replaces the folder inside this one, so this is the one to watch.
    this.follow(this.folder, () => this.update(() => this.readColors()))
    this.follow(join(this.context.home, '.config/fontconfig'), () => this.update(() => this.readFont()))
    this.listenToHyprland()
    await Promise.all([this.readFont(), this.readRounding()])
  }

  close(): void {
    this.closed = true
    for (const watcher of this.watchers) watcher.close()
    this.events?.destroy()
  }

  private async update(read: () => void | Promise<void>): Promise<void> {
    const before = JSON.stringify(this.theme())
    await read()
    const theme = this.theme()
    if (!this.closed && theme && JSON.stringify(theme) !== before) this.context.onChange(theme)
  }

  /** Between the old theme going and the new one arriving there is nothing to read, and the old one stays. */
  private readColors(): void {
    const theme = join(this.folder, 'theme')
    try {
      const text = readFileSync(join(theme, 'colors.toml'), 'utf8')
      this.palette = readPalette(text, existsSync(join(theme, 'light.mode'))) ?? this.palette
    } catch {
      // Not Omarchy, or a theme halfway through being replaced.
    }
  }

  private async readFont(): Promise<void> {
    this.font = (await (this.context.font ?? askFont)()) ?? this.font
  }

  private async readRounding(): Promise<void> {
    if (this.context.hyprland) this.radius = (await askRounding(this.context.hyprland)) ?? this.radius
  }

  /** Calls `changed` a moment after something in a folder did: one change is several events. */
  private follow(folder: string, changed: () => void): void {
    try {
      let timer: NodeJS.Timeout | undefined
      const watcher = watch(folder, () => {
        clearTimeout(timer)
        timer = setTimeout(changed, 80)
      })
      watcher.on('error', () => watcher.close())
      this.watchers.push(watcher)
    } catch {
      // There is no such folder to follow.
    }
  }

  /** Hyprland says on a second socket when it has read its settings again, which changing the theme makes it do. */
  private listenToHyprland(): void {
    if (!this.context.hyprland) return
    const events = createConnection(join(this.context.hyprland, '.socket2.sock'))
    let rest = ''
    events.on('data', (data) => {
      const lines = (rest + data.toString()).split('\n')
      rest = lines.pop() ?? ''
      if (lines.some((line) => line.startsWith('configreloaded>>'))) void this.update(() => this.readRounding())
    })
    // Without it the corners stay as they were when the app started.
    events.on('error', () => events.destroy())
    this.events = events
  }
}
