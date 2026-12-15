import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { ChevronDown, CircleAlert, LoaderCircle, Maximize, Network, Shapes, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/menu'
import {
  HEADER,
  MARK,
  PAD,
  bounds,
  diagramOf,
  layoutDiagram,
  linkPath,
  mermaidDiagram,
  neighbours,
  rowMiddle,
  shownType,
  startingTables,
  type Measure,
  type Placed,
} from '@/lib/diagram'
import { plural } from '@/lib/format'
import { useStore } from '@/store'

/** A database with more tables than this starts from one table and its neighbours. */
const LIMIT = 60
/** Room left around the diagram when it is fitted to the window or exported. */
const MARGIN = 24
/** The most pixels a side of an exported picture may have: more than this and the browser makes none. */
const LARGEST = 16_000

export interface DiagramTarget {
  connectionId: string
  database: string
  /** The table to start from, with its neighbours. Every table of the database when absent. */
  table?: string
}

/** The font of a Tailwind class, as the page resolves it. */
function familyOf(className: string): string {
  const probe = document.createElement('span')
  probe.className = className
  document.body.append(probe)
  const family = getComputedStyle(probe).fontFamily
  probe.remove()
  return family
}

/** The fonts the boxes are drawn in, as the canvas names them. They match the classes on the text. */
function diagramFonts(): Record<Parameters<Measure>[1], string> {
  const sans = familyOf('font-sans')
  const mono = familyOf('font-mono')
  return { name: `600 12.5px ${sans}`, column: `400 12px ${sans}`, type: `400 11px ${mono}` }
}

/** The number in an attribute, 0 when it has none. */
function numberIn(element: Element, attribute: string): number {
  return Number(element.getAttribute(attribute) ?? 0) || 0
}

/** Where a `translate(x y)` moves a group to. */
function translation(element: Element): [number, number] {
  const found = /translate\(\s*([-\d.e]+)[\s,]+([-\d.e]+)\s*\)/.exec(element.getAttribute('transform') ?? '')
  return found ? [Number(found[1]), Number(found[2])] : [0, 0]
}

function paint(value: string): string | null {
  return value && value !== 'none' ? value : null
}

function dashes(value: string): number[] {
  return value && value !== 'none' ? value.split(/[\s,]+/).map((each) => parseFloat(each)).filter((each) => each > 0) : []
}

/**
 * Draws what the diagram shows onto a canvas, part by part, as the page styles
 * it. A canvas draws text in the fonts the app has loaded, which an SVG made into
 * a picture cannot reach.
 */
function drawInto(context: CanvasRenderingContext2D, svg: SVGSVGElement, parent: Element): void {
  for (const element of parent.children) {
    const style = getComputedStyle(element)
    const shape = (path: Path2D) => {
      const fill = paint(style.fill)
      if (fill) {
        context.fillStyle = fill
        context.fill(path)
      }
      const stroke = paint(style.stroke)
      if (stroke) {
        context.lineWidth = parseFloat(style.strokeWidth) || 1
        context.setLineDash(dashes(style.strokeDasharray))
        context.strokeStyle = stroke
        context.stroke(path)
      }
    }
    if (element.tagName === 'g') {
      const [x, y] = translation(element)
      context.save()
      context.translate(x, y)
      drawInto(context, svg, element)
      context.restore()
    } else if (element.tagName === 'rect') {
      const path = new Path2D()
      path.roundRect(
        numberIn(element, 'x'),
        numberIn(element, 'y'),
        numberIn(element, 'width'),
        numberIn(element, 'height'),
        numberIn(element, 'rx'),
      )
      shape(path)
    } else if (element.tagName === 'path') {
      const d = element.getAttribute('d') ?? ''
      shape(new Path2D(d))
      // The arrow at its end, pointing the way the line arrives.
      const marker = /url\((#[\w-]+)\)/.exec(element.getAttribute('marker-end') ?? '')?.[1]
      const head = marker ? svg.querySelector(`${marker} path`) : null
      const numbers = d.match(/-?\d+(?:\.\d+)?(?:e-?\d+)?/g)?.map(Number) ?? []
      if (head && numbers.length >= 4) {
        const [cx, cy, ex, ey] = numbers.slice(-4)
        const size = (parseFloat(style.strokeWidth) || 1) * 0.7
        context.save()
        context.translate(ex, ey)
        context.rotate(Math.atan2(ey - cy, ex - cx))
        context.scale(size, size)
        context.translate(-9, -5)
        context.beginPath()
        context.moveTo(0, 0)
        context.lineTo(10, 5)
        context.lineTo(0, 10)
        context.closePath()
        context.fillStyle = getComputedStyle(head).fill
        context.fill()
        context.restore()
      }
    } else if (element.tagName === 'text') {
      const anchor = style.getPropertyValue('text-anchor')
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
      context.textAlign = anchor === 'end' ? 'right' : anchor === 'middle' ? 'center' : 'left'
      // Every line of the diagram is set on its middle.
      context.textBaseline = 'middle'
      context.fillStyle = paint(style.fill) ?? '#000'
      context.fillText(element.textContent ?? '', numberIn(element, 'x'), numberIn(element, 'y'))
    }
  }
}

/** The diagram as a PNG, at twice its size so that it stays sharp, or less when that would be too big. */
async function pngOf(svg: SVGSVGElement, area: Placed, background: string): Promise<Blob> {
  const width = area.width + MARGIN * 2
  const height = area.height + MARGIN * 2
  const scale = Math.min(2, LARGEST / width, LARGEST / height)
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(width * scale)
  canvas.height = Math.ceil(height * scale)
  const context = canvas.getContext('2d')!
  context.scale(scale, scale)
  context.fillStyle = background
  context.fillRect(0, 0, width, height)
  context.translate(MARGIN - area.x, MARGIN - area.y)
  drawInto(context, svg, svg.querySelector('[data-viewport]')!)
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The picture is too big to make.'))), 'image/png'),
  )
}

/** A color as `#rrggbb`, which every program that opens an SVG reads, or `none` for a clear one. */
function hexColors(): (color: string) => string {
  const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
  return (color) => {
    context.clearRect(0, 0, 1, 1)
    context.fillStyle = '#000'
    context.fillStyle = color
    context.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data
    return a === 0 ? 'none' : `#${[r, g, b].map((each) => each.toString(16).padStart(2, '0')).join('')}`
  }
}

/**
 * The diagram as an SVG file of its own: every box, at its size, with the
 * colors and fonts of the page written into it, since its styles do not go
 * with it.
 */
function svgFile(svg: SVGSVGElement, area: Placed, background: string): string {
  const hex = hexColors()
  const copy = svg.cloneNode(true) as SVGSVGElement
  const from = [...svg.querySelectorAll('rect, path, text')]
  const to = [...copy.querySelectorAll('rect, path, text')]
  from.forEach((element, index) => {
    const style = getComputedStyle(element)
    const target = to[index]
    target.setAttribute('fill', paint(style.fill) ? hex(style.fill) : 'none')
    if (element.tagName === 'text') {
      target.setAttribute('font-family', style.fontFamily)
      target.setAttribute('font-size', style.fontSize)
      target.setAttribute('font-weight', style.fontWeight)
    } else if (paint(style.stroke)) {
      target.setAttribute('stroke', hex(style.stroke))
      target.setAttribute('stroke-width', String(parseFloat(style.strokeWidth) || 1))
      const dash = dashes(style.strokeDasharray)
      if (dash.length > 0) target.setAttribute('stroke-dasharray', dash.join(' '))
    }
  })
  for (const element of [copy, ...copy.querySelectorAll('*')]) {
    element.removeAttribute('class')
    element.removeAttribute('style')
    element.removeAttribute('role')
    for (const name of element.getAttributeNames()) if (name.startsWith('data-')) element.removeAttribute(name)
  }
  const width = Math.ceil(area.width + MARGIN * 2)
  const height = Math.ceil(area.height + MARGIN * 2)
  copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  copy.setAttribute('width', String(width))
  copy.setAttribute('height', String(height))
  copy.setAttribute('viewBox', `0 0 ${width} ${height}`)
  copy.querySelector(':scope > g')!.setAttribute('transform', `translate(${MARGIN - area.x} ${MARGIN - area.y})`)
  const fill = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
  fill.setAttribute('width', '100%')
  fill.setAttribute('height', '100%')
  fill.setAttribute('fill', hex(background))
  copy.insertBefore(fill, copy.firstChild)
  return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(copy)}\n`
}

/** Hands a file to Electron, which asks where to save it. */
function saveFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/**
 * A diagram of a database's tables and the foreign keys between them, or of one
 * table and the tables it is linked to. The boxes can be dragged, the view
 * moved and zoomed, and the diagram exported as Mermaid, PNG or SVG.
 */
export function DiagramDialog({ target, onClose }: { target: DiagramTarget; onClose(): void }) {
  const { connectionId, database, table } = target
  const schema = useStore((state) => state.live[connectionId]?.schemas[database])
  const ready = schema?.status === 'ready' ? schema : null
  const [shown, setShown] = useState<string[] | null>(null)
  const [cut, setCut] = useState(false)
  const [placed, setPlaced] = useState<Record<string, Placed>>({})
  const [view, setView] = useState({ x: 0, y: 0, k: 1 })
  const [hovered, setHovered] = useState<string | null>(null)
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null)
  const [fontsReady, setFontsReady] = useState(false)
  const svg = useRef<SVGSVGElement>(null)
  const canvas = useRef<HTMLDivElement>(null)
  /** Set when the boxes were placed anew, for the view to take them all in once they are drawn. */
  const fitNext = useRef(false)
  const fonts = useMemo(diagramFonts, [])
  const measure = useMemo<Measure>(() => {
    const context = document.createElement('canvas').getContext('2d')!
    return (text, kind) => {
      context.font = fonts[kind]
      return context.measureText(text).width
    }
  }, [fonts])

  useEffect(() => {
    if (!schema || schema.status === 'failed') void useStore.getState().loadSchema(connectionId, database)
    // Read once, when the window opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A box is as wide as its text, which is measured once the fonts have loaded.
  useEffect(() => {
    let open = true
    void Promise.all(Object.values(fonts).map((font) => document.fonts.load(font)))
      .catch(() => undefined)
      .then(() => open && setFontsReady(true))
    return () => {
      open = false
    }
  }, [fonts])

  // The tables to start with, once the database has been read.
  useEffect(() => {
    if (!ready || shown !== null) return
    const start = startingTables(ready, database, table, LIMIT)
    setShown(start.names)
    setCut(start.cut)
  }, [ready, shown, database, table])

  const diagram = useMemo(() => (ready && shown ? diagramOf(ready, database, shown) : null), [ready, shown, database])

  // Placed anew when other tables are shown.
  useEffect(() => {
    if (!diagram || !fontsReady) return
    setPlaced(layoutDiagram(diagram, measure))
    fitNext.current = true
  }, [diagram, measure, fontsReady])

  const fit = () => {
    const area = bounds(Object.values(placed))
    const box = canvas.current?.getBoundingClientRect()
    if (!box || area.width === 0) return
    const k = Math.min(1, (box.width - MARGIN * 2) / area.width, (box.height - MARGIN * 2) / area.height)
    setView({
      k,
      x: (box.width - area.width * k) / 2 - area.x * k,
      y: (box.height - area.height * k) / 2 - area.y * k,
    })
  }

  useLayoutEffect(() => {
    if (!fitNext.current || Object.keys(placed).length === 0) return
    fitNext.current = false
    fit()
    // Only when the boxes were placed anew.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placed])

  // Said for a moment. Why an export failed stays until something else is done.
  useEffect(() => {
    if (!note || note.failed) return
    const timer = setTimeout(() => setNote(null), 3000)
    return () => clearTimeout(timer)
  }, [note])

  /** Follows the pointer until the button is let go. */
  const follow = (event: PointerEvent, move: (dx: number, dy: number) => void) => {
    const startX = event.clientX
    const startY = event.clientY
    const onMove = (next: globalThis.PointerEvent) => move(next.clientX - startX, next.clientY - startY)
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const pan = (event: PointerEvent) => {
    if (event.button !== 0) return
    const start = view
    follow(event, (dx, dy) => setView({ ...start, x: start.x + dx, y: start.y + dy }))
  }

  const drag = (event: PointerEvent, name: string) => {
    if (event.button !== 0) return
    event.stopPropagation()
    const start = placed[name]
    const { k } = view
    follow(event, (dx, dy) => setPlaced((now) => ({ ...now, [name]: { ...start, x: start.x + dx / k, y: start.y + dy / k } })))
  }

  /** Zooms in or out around a point of the canvas. */
  const zoom = (clientX: number, clientY: number, factor: number) => {
    const box = canvas.current?.getBoundingClientRect()
    if (!box) return
    setView((now) => {
      const k = Math.min(2.5, Math.max(0.1, now.k * factor))
      const cx = clientX - box.left
      const cy = clientY - box.top
      return { k, x: cx - ((cx - now.x) * k) / now.k, y: cy - ((cy - now.y) * k) / now.k }
    })
  }

  const all = ready?.tables.length ?? 0
  const addNeighbours = (name: string) => {
    if (!ready) return
    const more = neighbours(ready, database, name).filter((each) => !shown?.includes(each))
    if (more.length > 0) setShown((now) => [...(now ?? []), ...more])
    else setNote({ text: `Every table ${name} is linked to is shown.`, failed: false })
  }

  const fileName = table ? `${database}-${table}` : database
  const exportAs = async (kind: 'mermaid' | 'copy-png' | 'png' | 'svg') => {
    if (!diagram || !svg.current || !canvas.current) return
    const area = bounds(Object.values(placed))
    const background = getComputedStyle(canvas.current).backgroundColor
    try {
      if (kind === 'mermaid') {
        await navigator.clipboard.writeText(mermaidDiagram(diagram))
        setNote({ text: 'Copied as Mermaid.', failed: false })
      } else if (kind === 'svg') {
        saveFile(new Blob([svgFile(svg.current, area, background)], { type: 'image/svg+xml' }), `${fileName}.svg`)
      } else {
        const png = await pngOf(svg.current, area, background)
        if (kind === 'png') saveFile(png, `${fileName}.png`)
        else {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
          setNote({ text: 'Copied as PNG.', failed: false })
        }
      }
    } catch (error) {
      setNote({ text: `Could not export the diagram. ${error instanceof Error ? error.message : String(error)}`, failed: true })
    }
  }

  const title = table ? `Diagram of ${table} and the tables linked to it` : `Diagram of ${database}`
  const links = diagram?.links ?? []
  const lit = (from: string, to: string) => hovered !== null && (from === hovered || to === hovered)

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="flex h-[calc(100vh-48px)] w-[calc(100vw-48px)] max-w-none flex-col overflow-hidden"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-border py-2 pl-4 pr-2">
          <Network className="size-4 shrink-0 text-muted-foreground" />
          <DialogTitle className="min-w-0 truncate">{title}</DialogTitle>
          {diagram && (
            <span className="shrink-0 text-[12px] text-muted-foreground">
              {plural(diagram.tables.length, 'table')}
              {diagram.tables.length < all ? ` of ${all}` : ''}, {plural(links.length, 'foreign key')}
            </span>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {note && (
              <span className={note.failed ? 'mr-2 text-[12px] text-destructive' : 'mr-2 text-[12px] text-muted-foreground'} role="status">
                {note.text}
              </span>
            )}
            {ready && diagram && diagram.tables.length < all && (
              <Button
                variant="ghost"
                onClick={() => {
                  setShown(ready.tables.map((each) => each.name))
                  setCut(false)
                }}
              >
                Show all {all} tables
              </Button>
            )}
            <Button
              variant="ghost"
              disabled={!diagram || !fontsReady}
              title="Place the tables again, as they were first placed"
              onClick={() => {
                if (!diagram) return
                fitNext.current = true
                setPlaced(layoutDiagram(diagram, measure))
              }}
            >
              <Shapes />
              Arrange
            </Button>
            <Button variant="ghost" disabled={!diagram} title="Show the whole diagram" onClick={fit}>
              <Maximize />
              Fit
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" disabled={!diagram || diagram.tables.length === 0}>
                  Export
                  <ChevronDown />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => void exportAs('mermaid')}>Copy as Mermaid</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void exportAs('copy-png')}>Copy as PNG</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => void exportAs('png')}>Save as PNG…</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void exportAs('svg')}>Save as SVG…</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button variant="ghost" size="icon" title="Close" aria-label="Close" onClick={onClose}>
              <X />
            </Button>
          </div>
        </div>

        <div ref={canvas} className="relative min-h-0 flex-1 overflow-hidden bg-card">
          {schema?.status === 'failed' ? (
            <p className="flex items-start gap-1.5 p-4 text-[12.5px] text-destructive" role="alert">
              <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
              {schema.error}
            </p>
          ) : !diagram || !fontsReady ? (
            <p className="flex items-center gap-1.5 p-4 text-[12.5px] text-muted-foreground">
              <LoaderCircle className="size-3.5 animate-spin" />
              Reading {database}…
            </p>
          ) : diagram.tables.length === 0 ? (
            <p className="p-4 text-[12.5px] text-muted-foreground">
              {table ? `${table} is not in ${database} any more.` : `${database} has no tables.`}
            </p>
          ) : (
            <svg
              ref={svg}
              role="img"
              aria-label={title}
              className="size-full touch-none select-none"
              onPointerDown={pan}
              onWheel={(event) => zoom(event.clientX, event.clientY, Math.exp(-event.deltaY * 0.0015))}
            >
              <defs>
                {(['diagram-arrow', 'diagram-arrow-lit'] as const).map((id) => (
                  <marker key={id} id={id} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
                    <path d="M0,0 L10,5 L0,10 z" className={id === 'diagram-arrow' ? 'fill-faint' : 'fill-foreground'} />
                  </marker>
                ))}
              </defs>
              <g data-viewport transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
                {links.map((link) => {
                  const from = placed[link.from]
                  const to = placed[link.to]
                  const fromTable = diagram.tables.find((each) => each.name === link.from)
                  const toTable = diagram.tables.find((each) => each.name === link.to)
                  if (!from || !to || !fromTable || !toTable) return null
                  const fromRow = Math.max(0, fromTable.columns.findIndex((each) => each.name === link.fromColumns[0]))
                  const toRow = Math.max(0, toTable.columns.findIndex((each) => each.name === link.toColumns[0]))
                  const on = lit(link.from, link.to)
                  return (
                    <path
                      key={`${link.from}\0${link.name}`}
                      d={linkPath(from, fromRow, to, toRow)}
                      className={on ? 'fill-none stroke-foreground stroke-[1.75]' : 'fill-none stroke-faint stroke-[1.25]'}
                      strokeDasharray={link.optional ? '5 4' : undefined}
                      markerEnd={on ? 'url(#diagram-arrow-lit)' : 'url(#diagram-arrow)'}
                    >
                      <title>{`${link.name}: ${link.from} (${link.fromColumns.join(', ')}) points at ${link.to} (${link.toColumns.join(', ')})`}</title>
                    </path>
                  )
                })}
                {diagram.tables.map((each) => {
                  const box = placed[each.name]
                  if (!box) return null
                  const r = 6
                  return (
                    <g
                      key={each.name}
                      transform={`translate(${box.x} ${box.y})`}
                      className="cursor-grab active:cursor-grabbing"
                      data-table={each.name}
                      onPointerDown={(event) => drag(event, each.name)}
                      onPointerEnter={() => setHovered(each.name)}
                      onPointerLeave={() => setHovered(null)}
                      onDoubleClick={() => addNeighbours(each.name)}
                    >
                      <title>{`${each.name}${each.view ? ' (view)' : ''}. Double-click to add the tables it is linked to.`}</title>
                      <rect
                        width={box.width}
                        height={box.height}
                        rx={r}
                        className={hovered === each.name ? 'fill-popover stroke-foreground' : 'fill-popover stroke-border-strong'}
                      />
                      <path
                        d={`M0.5,${r} a${r - 0.5},${r - 0.5} 0 0 1 ${r - 0.5},-${r - 0.5} h${box.width - r * 2} a${r - 0.5},${r - 0.5} 0 0 1 ${r - 0.5},${r - 0.5} v${HEADER - r} h-${box.width - 1} z`}
                        className="fill-muted"
                      />
                      <text x={PAD} y={HEADER / 2} dominantBaseline="central" className="fill-foreground font-sans text-[12.5px] font-semibold">
                        {each.name}
                      </text>
                      {each.view && (
                        <text
                          x={Math.round(PAD + measure(each.name, 'name') + 6)}
                          y={HEADER / 2}
                          dominantBaseline="central"
                          className="fill-muted-foreground font-mono text-[11px]"
                        >
                          view
                        </text>
                      )}
                      {each.columns.map((column, index) => {
                        const y = rowMiddle({ ...box, y: 0 }, index)
                        const pointsAt = links
                          .filter((link) => link.from === each.name && link.fromColumns.includes(column.name))
                          .map((link) => `, points at ${link.to} (${link.toColumns.join(', ')})`)
                        return (
                          <g key={column.name}>
                            <title>{`${column.name} ${column.type}${column.primary ? ', primary key' : ''}${column.nullable ? ', accepts NULL' : ''}${pointsAt.join('')}`}</title>
                            {(column.primary || column.foreign) && (
                              <text
                                x={PAD}
                                y={y}
                                dominantBaseline="central"
                                className={`font-mono text-[9px] font-semibold ${column.primary ? 'fill-warning' : 'fill-(--syn-type)'}`}
                              >
                                {column.primary ? 'PK' : 'FK'}
                              </text>
                            )}
                            <text x={PAD + MARK} y={y} dominantBaseline="central" className="fill-foreground font-sans text-[12px]">
                              {column.name}
                            </text>
                            <text
                              x={box.width - PAD}
                              y={y}
                              dominantBaseline="central"
                              textAnchor="end"
                              className="fill-muted-foreground font-mono text-[11px]"
                            >
                              {shownType(column.type)}
                            </text>
                          </g>
                        )
                      })}
                    </g>
                  )
                })}
              </g>
            </svg>
          )}
        </div>

        <DialogDescription className="shrink-0 border-t border-border px-4 py-1.5 text-[11.5px]">
          Drag a table to move it, or the background to look around. Scroll to zoom. Double-click a table to add the
          tables it is linked to. An arrow points at the table a key refers to, and is dashed when the key accepts NULL.
          {cut && ` ${database} has ${all} tables, so this starts from the one with the most links.`}
        </DialogDescription>
      </DialogContent>
    </Dialog>
  )
}
