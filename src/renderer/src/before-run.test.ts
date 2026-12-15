import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ParameterValue, StatementCheck } from '@shared/driver'
import {
  answerEveryRow,
  answerParameters,
  checkBeforeRunning,
  useRunQuestion,
  type PendingRun,
  type RunQuestion,
} from './before-run'

/** Stands in for the driver: a statement that starts with DELETE changes every row of `t`. */
const checkStatements = vi.fn(async (_driver: string, statements: string[]): Promise<StatementCheck[]> =>
  statements.map((sql) =>
    sql.startsWith('DELETE') ? { everyRow: { tables: ['t'], deletes: true, whole: true, reason: 'It has no WHERE.' } } : {},
  ),
)

/** Stands in for the driver's parameters: ${name} anywhere, filled in with the value's text as it is. */
const findParameters = vi.fn(async (_driver: string, statements: string[]) => [
  ...new Set(statements.flatMap((sql) => [...sql.matchAll(/\$\{(\w+)\}/g)].map((found) => found[1]))),
])
const fillParameters = vi.fn(async (_driver: string, statements: string[], values: Record<string, ParameterValue>) =>
  statements.map((sql) => sql.replace(/\$\{(\w+)\}/g, (_, name: string) => values[name].text)),
)

Object.assign(globalThis, { window: { api: { drivers: { checkStatements, findParameters, fillParameters } } } })

const remember = vi.fn()
/** Stands in for opening the tab's session, which reads a backslash literally. */
const openSession = vi.fn(async () => false)

function pending(
  statements: string[],
  tabId = 'tab',
  parameters: Record<string, ParameterValue> = {},
  purpose?: PendingRun['purpose'],
): PendingRun {
  return {
    tabId,
    ...(purpose ? { purpose } : {}),
    driver: 'mysql',
    connection: 'Local',
    database: 'shop',
    statements,
    backslashEscapes: true,
    openSession,
    parameters,
    remember,
  }
}

/** Waits for a question of a kind to be asked, and gives it. */
function asked<Kind extends RunQuestion['kind']>(kind: Kind): Promise<Extract<RunQuestion, { kind: Kind }>> {
  return vi.waitFor(() => {
    const question = useRunQuestion.getState().question
    if (question?.kind !== kind) throw new Error(`No question about ${kind} yet`)
    return question as Extract<RunQuestion, { kind: Kind }>
  })
}

beforeEach(() => {
  checkStatements.mockClear()
  findParameters.mockClear()
  remember.mockClear()
})

describe('the checks before statements run', () => {
  it('let statements through without a question when none changes every row', async () => {
    const statements = ['SELECT 1', 'UPDATE t SET a = 1 WHERE id = 1']
    await expect(checkBeforeRunning(pending(statements))).resolves.toEqual(statements)
    expect(useRunQuestion.getState().question).toBeNull()
  })

  it('ask once for a batch, about only the statements that change every row, and run all of it on yes', async () => {
    const statements = ['SELECT 1', 'DELETE FROM t', 'SELECT 2', 'DELETE FROM t']
    const running = checkBeforeRunning(pending(statements))
    const question = await asked('every-row')
    expect(question).toMatchObject({ kind: 'every-row', connection: 'Local', database: 'shop', total: 4 })
    expect(question.statements.map(({ index, sql }) => [index, sql])).toEqual([
      [1, 'DELETE FROM t'],
      [3, 'DELETE FROM t'],
    ])
    answerEveryRow(true)
    await expect(running).resolves.toEqual(statements)
    expect(useRunQuestion.getState().question).toBeNull()
    expect(checkStatements).toHaveBeenCalledTimes(1)
  })

  it('run none of it on no', async () => {
    const running = checkBeforeRunning(pending(['SELECT 1', 'DELETE FROM t']))
    await asked('every-row')
    answerEveryRow(false)
    await expect(running).resolves.toBeNull()
  })

  it('do not start again for a tab whose statements are being asked about', async () => {
    const first = checkBeforeRunning(pending(['DELETE FROM t']))
    await asked('every-row')
    await expect(checkBeforeRunning(pending(['DELETE FROM t']))).resolves.toBeNull()
    expect(checkStatements).toHaveBeenCalledTimes(1)
    answerEveryRow(true)
    await expect(first).resolves.toEqual(['DELETE FROM t'])
    // Once answered, the tab can run again.
    const again = checkBeforeRunning(pending(['DELETE FROM t']))
    await asked('every-row')
    answerEveryRow(false)
    await expect(again).resolves.toBeNull()
  })

  it('hold the statements back when a check cannot be made', async () => {
    checkStatements.mockRejectedValueOnce(new Error('The driver host stopped.'))
    await expect(checkBeforeRunning(pending(['DELETE FROM t']))).rejects.toThrow('The driver host stopped.')
    expect(useRunQuestion.getState().question).toBeNull()
    // And the tab is not left waiting for it.
    await expect(checkBeforeRunning(pending(['SELECT 1']))).resolves.toEqual(['SELECT 1'])
  })
})

describe('parameters before statements run', () => {
  const value = (text: string): ParameterValue => ({ text, kind: 'number' })

  it('are asked for once for a batch, offering the values the tab last used, and their statements run', async () => {
    const statements = ['SELECT * FROM t WHERE a = ${a}', 'SELECT * FROM u WHERE a = ${a} AND b = ${b}']
    const running = checkBeforeRunning(pending(statements, 'tab', { a: value('1'), other: value('9') }))
    const question = await asked('parameters')
    expect(question).toMatchObject({ kind: 'parameters', names: ['a', 'b'], statements, backslashEscapes: true })
    expect(question.values.a).toEqual(value('1'))
    const values = { a: value('2'), b: value('3') }
    answerParameters({ values, statements: ['SELECT * FROM t WHERE a = 2', 'SELECT * FROM u WHERE a = 2 AND b = 3'] })
    await expect(running).resolves.toEqual(['SELECT * FROM t WHERE a = 2', 'SELECT * FROM u WHERE a = 2 AND b = 3'])
    expect(remember).toHaveBeenCalledWith(values)
  })

  it('are filled in before the question about every row, which reads the statement that will be sent', async () => {
    const running = checkBeforeRunning(pending(['${verb} FROM t']))
    await asked('parameters')
    answerParameters({ values: { verb: { text: 'DELETE', kind: 'sql' } }, statements: ['DELETE FROM t'] })
    const question = await asked('every-row')
    expect(question.statements[0].sql).toBe('DELETE FROM t')
    expect(checkStatements).toHaveBeenCalledWith('mysql', ['DELETE FROM t'])
    answerEveryRow(false)
    await expect(running).resolves.toBeNull()
  })

  it('run nothing, and remember nothing, when the question is cancelled', async () => {
    const running = checkBeforeRunning(pending(['DELETE FROM t WHERE id = ${id}']))
    await asked('parameters')
    answerParameters(null)
    await expect(running).resolves.toBeNull()
    expect(remember).not.toHaveBeenCalled()
    expect(checkStatements).not.toHaveBeenCalled()
  })

  it('are not asked for when there are none', async () => {
    await expect(checkBeforeRunning(pending(['SELECT 1']))).resolves.toEqual(['SELECT 1'])
    expect(findParameters).toHaveBeenCalledTimes(1)
    expect(useRunQuestion.getState().question).toBeNull()
  })

  it('are asked for before a plan too, and the question says what the statement is for', async () => {
    for (const purpose of ['explain', 'analyze'] as const) {
      const running = checkBeforeRunning(pending(['DELETE FROM t WHERE id = ${id}'], 'tab', {}, purpose))
      const question = await asked('parameters')
      expect(question.purpose).toBe(purpose)
      answerParameters({ values: { id: value('7') }, statements: ['DELETE FROM t WHERE id = 7'] })
      await expect(running).resolves.toEqual(['DELETE FROM t WHERE id = 7'])
    }
    const running = checkBeforeRunning(pending(['SELECT ${id}']))
    expect((await asked('parameters')).purpose).toBe('run')
    answerParameters(null)
    await running
  })
})

describe('the checks before a plan', () => {
  it('do not ask about every row: Explain runs nothing, and Explain Analyze asks a question of its own', async () => {
    for (const purpose of ['explain', 'analyze'] as const) {
      await expect(checkBeforeRunning(pending(['DELETE FROM t'], 'tab', {}, purpose))).resolves.toEqual(['DELETE FROM t'])
    }
    expect(checkStatements).not.toHaveBeenCalled()
    expect(useRunQuestion.getState().question).toBeNull()
  })

  it('hold back a statement whose values are not one statement for each', async () => {
    const running = checkBeforeRunning(pending(['SELECT ${a}']))
    await asked('parameters')
    answerParameters({ values: { a: { text: '1', kind: 'number' } }, statements: ['SELECT 1', 'SELECT 2'] })
    await expect(running).rejects.toThrow('A check gave back a different number of statements.')
  })
})

describe('parameters before any session has said how it reads a backslash', () => {
  const unknown = (statements: string[]): PendingRun => ({ ...pending(statements), backslashEscapes: null })

  it('open the session first, and are found and written the way it reads one', async () => {
    const running = checkBeforeRunning(unknown(['SELECT * FROM files WHERE path = ${path}']))
    const question = await asked('parameters')
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(question.backslashEscapes).toBe(false)
    expect(findParameters).toHaveBeenLastCalledWith('mysql', ['SELECT * FROM files WHERE path = ${path}'], false)
    answerParameters(null)
    await running
  })

  it('open no session for statements that have no parameters', async () => {
    await expect(checkBeforeRunning(unknown(['SELECT 1']))).resolves.toEqual(['SELECT 1'])
    expect(openSession).not.toHaveBeenCalled()
    // Read both ways, so that a quote only one of them closes cannot hide a parameter.
    expect(findParameters).toHaveBeenCalledWith('mysql', ['SELECT 1'], true)
    expect(findParameters).toHaveBeenCalledWith('mysql', ['SELECT 1'], false)
  })

  it('run nothing when the session cannot be opened', async () => {
    openSession.mockRejectedValueOnce(new Error('The server is not there.'))
    await expect(checkBeforeRunning(unknown(['SELECT ${a}']))).rejects.toThrow('The server is not there.')
    expect(useRunQuestion.getState().question).toBeNull()
  })

  it('do not open a second session for a second Run while the first is opening it', async () => {
    let opened: (reading: boolean) => void = () => {}
    openSession.mockImplementationOnce(() => new Promise((resolve) => (opened = resolve)))
    const first = checkBeforeRunning(unknown(['SELECT ${a}']))
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledTimes(1))
    await expect(checkBeforeRunning(unknown(['SELECT ${a}']))).resolves.toBeNull()
    opened(true)
    expect((await asked('parameters')).backslashEscapes).toBe(true)
    answerParameters(null)
    await first
    expect(openSession).toHaveBeenCalledTimes(1)
  })
})
