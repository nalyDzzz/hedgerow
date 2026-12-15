/**
 * Procedures, functions, triggers and events as the schema tree shows them, and
 * the text of a tab opened on the statements the driver wrote for one.
 */
import type { ProgramInfo, ProgramKind, ProgramScript } from '@shared/driver'

/** The groups of a database's programs, in the order the tree shows them. */
export const PROGRAM_GROUPS: readonly { kind: ProgramKind; label: string }[] = [
  { kind: 'procedure', label: 'Procedures' },
  { kind: 'function', label: 'Functions' },
  { kind: 'trigger', label: 'Triggers' },
  { kind: 'event', label: 'Events' },
]

const GROUP_ORDER: Record<ProgramKind, number> = { procedure: 0, function: 1, trigger: 2, event: 3 }

/** Programs in the order the tree shows them: group by group, and within a group as the driver gave them. */
export function treeProgramOrder<T extends { kind: ProgramKind }>(programs: readonly T[]): T[] {
  return programs
    .map((program, at) => ({ program, at }))
    .sort((a, b) => GROUP_ORDER[a.program.kind] - GROUP_ORDER[b.program.kind] || a.at - b.at)
    .map(({ program }) => program)
}

/** What the tree shows beside a program's name. */
export function programDetail(program: ProgramInfo): string {
  switch (program.kind) {
    case 'procedure':
      return `(${program.parameters.map((parameter) => parameter.name).join(', ')})`
    case 'function':
      return program.returns ?? ''
    case 'trigger':
      return `${program.timing} ${program.event} on ${program.table}`
    case 'event':
      return program.enabled ? program.schedule : 'switched off'
  }
}

/** A program described in full, for the tooltip on its row. */
export function programSummary(program: ProgramInfo): string {
  switch (program.kind) {
    case 'procedure':
    case 'function': {
      const parameters = program.parameters.map((parameter) =>
        // A function's parameters only take a value in, so saying so would be noise.
        program.kind === 'function'
          ? `${parameter.name} ${parameter.dataType}`
          : `${parameter.mode.toUpperCase()} ${parameter.name} ${parameter.dataType}`,
      )
      const returns = program.returns ? ` RETURNS ${program.returns}` : ''
      return `${program.name}(${parameters.join(', ')})${returns}${program.comment ? `\n${program.comment}` : ''}`
    }
    case 'trigger':
      return `${program.name}: runs ${program.timing} each ${program.event} of a row in ${program.table}`
    case 'event':
      return `${program.name}: runs ${program.schedule}${program.enabled ? '' : ', but is switched off'}${program.comment ? `\n${program.comment}` : ''}`
  }
}

/** Text as SQL comment lines no wider than `width`, broken between words. */
export function commentLines(text: string, width = 100): string {
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = '--'
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line.length > 2 && line.length + 1 + word.length > width) {
        lines.push(line)
        line = '--'
      }
      line += ` ${word}`
    }
    lines.push(line)
  }
  return lines.join('\n')
}

/**
 * The text of a tab opened on a program's statements: what to know before
 * running them, as comments, and then the statements, each ended by a
 * semicolon. `runAll` is the key that runs every statement of a tab.
 */
export function programTabText(script: ProgramScript, runAll: string): string {
  const notes = [...script.notes]
  if (script.statements.length > 1) notes.push(`Run all (${runAll}) runs them in order.`)
  const statements = script.statements.map((statement) => `${statement};`).join('\n\n')
  return notes.length > 0 ? `${commentLines(notes.join('\n'))}\n\n${statements}\n` : `${statements}\n`
}
