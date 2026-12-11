/**
 * Where each button of the pager goes. A page is the rows from an offset on, as
 * many as the row limit allows, so pages are counted in rows and not by number:
 * the limit can change between one page and the next.
 */

export interface PageAt {
  /** How many rows of the result come before the first one on screen. */
  offset: number
  /** How many rows are on screen. */
  shown: number
  /** True when more rows follow them. */
  truncated: boolean
  /** The row limit, which is how many rows a page holds. */
  limit: number
  /** How many rows the statement returns in all, when that is known. */
  total?: number
}

export interface PageTargets {
  /** Null where there is nowhere to go. */
  first: number | null
  previous: number | null
  next: number | null
  /**
   * The offset of the last page. Null when the result has no rows past this page.
   * `undefined` when there are, but how many is not known yet: they have to be counted first.
   */
  last: number | null | undefined
}

/**
 * Where the last page starts once the total is known. Pages are lined up with
 * the one on screen, so that going back from the last page lands on pages
 * already seen, even after the limit changed.
 */
export function lastPage(offset: number, limit: number, total: number): number {
  if (total <= 0 || limit <= 0) return 0
  if (total > offset) return offset + Math.floor((total - 1 - offset) / limit) * limit
  // Fewer rows than this page starts at, as when rows were deleted since: count from the top.
  return Math.floor((total - 1) / limit) * limit
}

export function pageTargets({ offset, shown, truncated, limit, total }: PageAt): PageTargets {
  const back = offset > 0
  const last = total === undefined ? undefined : lastPage(offset, limit, total)
  return {
    first: back ? 0 : null,
    previous: back ? Math.max(0, offset - limit) : null,
    next: truncated ? offset + shown : null,
    // A page that starts where the last one does but was cut short, as when the limit was raised since, is read again in full.
    last: total === undefined ? (truncated ? undefined : null) : last !== offset || truncated ? last! : null,
  }
}

/** True when a result is one page of several, and so needs the pager. */
export function isPaged({ offset, truncated }: Pick<PageAt, 'offset' | 'truncated'>): boolean {
  return truncated || offset > 0
}
