/**
 * The app's design tokens (see styles.css) made from an Omarchy theme.
 *
 * A theme gives a background, a color for text and a few others. The surfaces
 * and lines between are mixed from the first two. Themes are made to look
 * good in a terminal, so nothing promises that a color can be read on the
 * background: one that cannot is made lighter, or darker in a light theme, until it can.
 *
 * Two things do not come from the theme, because they mean something. The
 * tint is the connection's, so the theme's accent is not used. And the colors
 * for danger and warning stay the app's own: a theme's "red" may be lime.
 */
import type { OmarchyTheme } from '@shared/api'

type Rgb = [number, number, number]

function parse(color: string): Rgb {
  return [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16)) as Rgb
}

/** `from` with `share` of the way gone to `to`, as `#rrggbb`. */
export function mix(from: string, to: string, share: number): string {
  const end = parse(to)
  return `#${parse(from)
    .map((value, index) => Math.round(value + (end[index] - value) * share).toString(16).padStart(2, '0'))
    .join('')}`
}

function luminance(color: string): number {
  const [r, g, b] = parse(color).map((value) => {
    const share = value / 255
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** The contrast between two colors as WCAG counts it, from 1 to 21. */
export function contrast(a: string, b: string): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y)
  return (high + 0.05) / (low + 0.05)
}

/** `color`, moved toward `end` no further than it takes to stand out from `background` by `least`. */
function readable(color: string, background: string, end: string, least: number): string {
  for (let share = 0; share < 1; share += 0.05) {
    const mixed = mix(color, end, share)
    if (contrast(mixed, background) >= least) return mixed
  }
  return end
}

/** Every token a theme sets, by its CSS name. */
export function omarchyTokens({ mode, colors, radius, font }: OmarchyTheme): Record<string, string> {
  const { background, foreground } = colors
  const toward = (share: number) => mix(background, foreground, share)
  const card = toward(0.04)
  const raised = toward(0.1)
  // Read on the raised surfaces as well, which are nearer to the color of text.
  const quiet = readable(toward(0.6), raised, foreground, 4.5)
  // Toward white or black rather than the color of text, which has a hue of its own and would muddy this one.
  const code = (color: string) => readable(color, background, mode === 'dark' ? '#ffffff' : '#000000', 4.5)

  return {
    '--background': background,
    '--foreground': foreground,
    '--card': card,
    '--card-foreground': foreground,
    '--popover': mode === 'dark' ? toward(0.07) : background,
    '--popover-foreground': foreground,
    '--primary': foreground,
    '--primary-foreground': background,
    '--secondary': raised,
    '--secondary-foreground': foreground,
    '--muted': raised,
    '--muted-foreground': quiet,
    '--accent': raised,
    '--accent-foreground': foreground,
    '--border': toward(0.14),
    '--border-strong': toward(0.26),
    '--input': toward(0.26),
    '--faint': readable(toward(0.45), background, foreground, 3),
    '--grid-line': toward(0.09),
    '--syn-keyword': code(colors.magenta),
    '--syn-string': code(colors.green),
    '--syn-number': code(colors.orange),
    '--syn-type': code(colors.blue),
    // Hyprland's windows can be far rounder than a button has room for.
    '--radius-small': `${Math.min(radius, 4)}px`,
    '--radius': `${Math.min(radius, 8)}px`,
    '--radius-large': `${Math.min(radius, 14)}px`,
    ...(font && { '--font-code': `${JSON.stringify(font)}, 'JetBrains Mono Variable', monospace` }),
  }
}
