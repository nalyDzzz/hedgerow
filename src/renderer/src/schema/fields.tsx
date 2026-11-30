import type { InputHTMLAttributes, ReactNode, Ref, SelectHTMLAttributes } from 'react'
import { Plus, X } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/menu'
import { cn } from '@/lib/utils'

/**
 * A field that sits in a row of a table, as a cell does in a sheet: it shows
 * its edge only under the pointer or while it is typed in, so a table of them
 * reads as a table and not as a form.
 */
const cell =
  'h-7 w-full min-w-0 rounded-sm border border-transparent bg-transparent px-1.5 text-[12.5px] text-foreground outline-none ' +
  'placeholder:text-faint hover:border-border focus:border-ring focus:bg-background disabled:pointer-events-none'

export function CellInput({
  className,
  mono,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & { mono?: boolean; ref?: Ref<HTMLInputElement> }) {
  return (
    <input
      spellCheck={false}
      autoComplete="off"
      className={cn(cell, 'selectable', mono && 'font-mono text-[12px]', className)}
      {...props}
    />
  )
}

export function CellSelect({ className, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={cn(cell, 'border-border bg-background pr-0.5', className)} {...props} />
}

/** The line of labels above the rows. */
export function HeaderCell({ children, title, className }: { children?: ReactNode; title?: string; className?: string }) {
  return (
    <div
      role="columnheader"
      title={title}
      className={cn('truncate px-1.5 text-[11px] font-medium text-muted-foreground', className)}
    >
      {children}
    </div>
  )
}

export interface Choice {
  key: string
  label: string
}

interface PickerProps {
  /** What has been picked, in order. */
  chosen: Choice[]
  /** What can still be picked. */
  options: Choice[]
  onAdd(key: string): void
  /** Takes away what stands at a place in `chosen`. */
  onRemove(at: number): void
  /** Said by the button that adds, to whoever cannot see it. */
  addLabel: string
  /** Shown while nothing is picked. */
  empty: string
  disabled?: boolean
}

/**
 * Picks some of a list, in an order: the columns of an index, say. Each pick
 * is a chip that can be taken away again. To change the order, take one away
 * and add it back: it goes to the end.
 */
export function Picker({ chosen, options, onAdd, onRemove, addLabel, empty, disabled }: PickerProps) {
  return (
    <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-1 py-0.5">
      {chosen.length === 0 && <span className="px-1.5 text-[12px] text-faint">{empty}</span>}
      {chosen.map((choice, at) => (
        <span
          key={`${choice.key}:${at}`}
          className="flex h-[22px] max-w-full items-center rounded-sm border border-border bg-background pl-1.5 font-mono text-[11.5px]"
        >
          <span className="truncate">{choice.label}</span>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Take ${choice.label} out`}
            title="Take out"
            className="ml-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm text-faint hover:bg-muted hover:text-foreground disabled:pointer-events-none"
            onClick={() => onRemove(at)}
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      {!disabled && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              disabled={options.length === 0}
              aria-label={addLabel}
              title={options.length === 0 ? 'There is nothing left to add' : addLabel}
              className="flex size-[22px] shrink-0 items-center justify-center rounded-sm border border-dashed border-border-strong text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
            >
              <Plus className="size-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {options.map((option) => (
              <DropdownMenuItem key={option.key} className="font-mono text-[12px]" onSelect={() => onAdd(option.key)}>
                {option.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}
