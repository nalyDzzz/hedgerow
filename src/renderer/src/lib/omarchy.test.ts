import { describe, expect, it } from 'vitest'
import type { OmarchyTheme } from '@shared/api'
import { contrast, mix, omarchyTokens } from './omarchy'

function theme(over: Partial<OmarchyTheme['colors']> = {}, rest: Partial<OmarchyTheme> = {}): OmarchyTheme {
  return {
    mode: 'dark',
    colors: {
      background: '#1a1b26',
      foreground: '#a9b1d6',
      green: '#9ece6a',
      yellow: '#e0af68',
      orange: '#eb927b',
      blue: '#7aa2f7',
      magenta: '#ad8ee6',
      ...over,
    },
    radius: 0,
    font: null,
    ...rest,
  }
}

describe('colors', () => {
  it('mixes them', () => {
    expect(mix('#000000', '#ffffff', 0)).toBe('#000000')
    expect(mix('#000000', '#ff8000', 0.5)).toBe('#804000')
  })

  it('knows how well one stands out from another', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21)
    expect(contrast('#336699', '#336699')).toBe(1)
  })
})

describe('tokens made from a theme', () => {
  it('uses its colors as they are where they can be read', () => {
    expect(omarchyTokens(theme())).toMatchObject({
      '--background': '#1a1b26',
      '--foreground': '#a9b1d6',
      '--syn-keyword': '#ad8ee6',
      '--syn-string': '#9ece6a',
    })
  })

  it('lightens or darkens a color that cannot be read', () => {
    // As dark as the background, and in a light theme as pale as it.
    const dark = omarchyTokens(theme({ magenta: '#2a1b36' }))
    expect(contrast(dark['--syn-keyword'], '#1a1b26')).toBeGreaterThanOrEqual(4.5)
    const light = omarchyTokens(
      theme({ background: '#eff1f5', foreground: '#4c4f69', green: '#d0f0d0' }, { mode: 'light' }),
    )
    expect(contrast(light['--syn-string'], '#eff1f5')).toBeGreaterThanOrEqual(4.5)
  })

  it('leaves the colors that mean something alone', () => {
    const names = Object.keys(omarchyTokens(theme()))
    for (const name of ['--tint', '--destructive', '--warning']) expect(names).not.toContain(name)
  })

  it('is as round as the windows, as far as there is room', () => {
    const corners = (radius: number) => {
      const tokens = omarchyTokens(theme({}, { radius }))
      return [tokens['--radius-small'], tokens['--radius'], tokens['--radius-large']]
    }
    expect(corners(0)).toEqual(['0px', '0px', '0px'])
    expect(corners(6)).toEqual(['4px', '6px', '6px'])
    expect(corners(30)).toEqual(['4px', '8px', '14px'])
  })

  it('names the font only when it is known', () => {
    expect(omarchyTokens(theme())).not.toHaveProperty('--font-code')
    expect(omarchyTokens(theme({}, { font: 'CaskaydiaMono Nerd Font' }))['--font-code']).toMatch(
      /^"CaskaydiaMono Nerd Font", /,
    )
  })
})
