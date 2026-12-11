import { describe, expect, it } from 'vitest'
import { isPaged, lastPage, pageTargets } from './pages'

describe('the pager', () => {
  it('only goes forward from the first page, and needs a count to reach the last', () => {
    expect(pageTargets({ offset: 0, shown: 1000, truncated: true, limit: 1000 })).toEqual({
      first: null,
      previous: null,
      next: 1000,
      last: undefined,
    })
  })

  it('goes every way from a page in the middle once the total is known', () => {
    expect(pageTargets({ offset: 1000, shown: 1000, truncated: true, limit: 1000, total: 4500 })).toEqual({
      first: 0,
      previous: 0,
      next: 2000,
      last: 4000,
    })
  })

  it('goes nowhere further from the last page', () => {
    expect(pageTargets({ offset: 2000, shown: 500, truncated: false, limit: 1000 })).toEqual({
      first: 0,
      previous: 1000,
      next: null,
      last: null,
    })
    expect(pageTargets({ offset: 2000, shown: 500, truncated: false, limit: 1000, total: 2500 }).last).toBeNull()
  })

  it('steps back by the limit in force, and not past the first row', () => {
    expect(pageTargets({ offset: 300, shown: 500, truncated: true, limit: 500 }).previous).toBe(0)
  })

  it('is only needed for a result of more than one page', () => {
    expect(isPaged({ offset: 0, truncated: false })).toBe(false)
    expect(isPaged({ offset: 0, truncated: true })).toBe(true)
    expect(isPaged({ offset: 500, truncated: false })).toBe(true)
  })
})

describe('the last page', () => {
  it('starts at a multiple of the limit', () => {
    expect(lastPage(0, 1000, 2500)).toBe(2000)
    expect(lastPage(0, 1000, 2000)).toBe(1000)
    expect(lastPage(0, 500, 500)).toBe(0)
  })

  it('lines up with the page on screen after the limit changed', () => {
    // Pages of 1,000 were read up to 1,000; then the limit went to 5,000.
    expect(lastPage(1000, 5000, 12_000)).toBe(11_000)
  })

  it('counts from the top when there are fewer rows than the page starts at', () => {
    expect(lastPage(3000, 1000, 2500)).toBe(2000)
    expect(lastPage(3000, 1000, 0)).toBe(0)
  })
})
