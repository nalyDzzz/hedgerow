import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StatementCheck } from '@shared/driver'
import { answerEveryRow, checkBeforeRunning, useRunQuestion, type PendingRun } from './before-run'

/** Stands in for the driver: a statement that starts with DELETE changes every row of `t`. */
const checkStatements = vi.fn(async (_driver: string, statements: string[]): Promise<StatementCheck[]> =>
  statements.map((sql) =>
    sql.startsWith('DELETE') ? { everyRow: { tables: ['t'], deletes: true, whole: true, reason: 'It has no WHERE.' } } : {},
  ),
)

Object.assign(globalThis, { window: { api: { drivers: { checkStatements } } } })

function pending(statements: string[], tabId = 'tab'): PendingRun {
  return { tabId, driver: 'mysql', connection: 'Local', database: 'shop', statements }
}

/** Waits for the question to be asked, and gives it. */
async function asked() {
  await vi.waitFor(() => expect(useRunQuestion.getState().question).not.toBeNull())
  return useRunQuestion.getState().question!
}

beforeEach(() => {
  checkStatements.mockClear()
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
    const question = await asked()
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
    await asked()
    answerEveryRow(false)
    await expect(running).resolves.toBeNull()
  })

  it('do not start again for a tab whose statements are being asked about', async () => {
    const first = checkBeforeRunning(pending(['DELETE FROM t']))
    await asked()
    await expect(checkBeforeRunning(pending(['DELETE FROM t']))).resolves.toBeNull()
    expect(checkStatements).toHaveBeenCalledTimes(1)
    answerEveryRow(true)
    await expect(first).resolves.toEqual(['DELETE FROM t'])
    // Once answered, the tab can run again.
    const again = checkBeforeRunning(pending(['DELETE FROM t']))
    await asked()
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
