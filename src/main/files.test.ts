import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Files, fileName, writeWhole } from './files'

let folder: string

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'hedgerow-files-'))
})

afterEach(async () => {
  await rm(folder, { recursive: true, force: true })
})

/** Files with stand-ins for the system's windows: the save window answers each call with the next of `answers`. */
function files(answers: (string | null)[]) {
  const asked: Electron.SaveDialogOptions[] = []
  const shown: string[] = []
  const made = new Files({
    dialog: {
      showSaveDialog: (async (...args: unknown[]) => {
        asked.push(args.at(-1) as Electron.SaveDialogOptions)
        const answer = answers.shift() ?? null
        return { canceled: answer === null, filePath: answer ?? '' }
      }) as never,
    },
    shell: { showItemInFolder: (path: string) => void shown.push(path) },
    window: () => null,
  })
  return { made, asked, shown }
}

const request = { title: 'Export rows as CSV', name: 'orders.csv', kinds: [{ name: 'CSV', extensions: ['csv'] }] }

describe('a file name offered to the save window', () => {
  it('leaves out what no system takes in a name', () => {
    expect(fileName('a/b\\c:d*e?f"g<h>i|j.csv')).toBe('a_b_c_d_e_f_g_h_i_j.csv')
    expect(fileName('tab\there.json')).toBe('tab_here.json')
  })

  it('does not end in a dot or a space, and is never empty', () => {
    expect(fileName('result. ')).toBe('result')
    expect(fileName('   ')).toBe('file')
  })
})

describe('saving text', () => {
  it('writes the text where the person chose, as UTF-8, and says what was written', async () => {
    const path = join(folder, 'chosen.csv')
    const { made, asked } = files([path])
    const saved = await made.saveText(request, 'id,name\r\n1,Zoë\r\n')
    expect(saved).toEqual({ path, name: 'chosen.csv', bytes: 17 })
    expect(await readFile(path, 'utf8')).toBe('id,name\r\n1,Zoë\r\n')
    expect(asked[0]).toMatchObject({
      title: 'Export rows as CSV',
      defaultPath: 'orders.csv',
      filters: [
        { name: 'CSV', extensions: ['csv'] },
        { name: 'All files', extensions: ['*'] },
      ],
    })
    expect(asked[0].properties).toContain('showOverwriteConfirmation')
  })

  it('writes nothing when no place was chosen', async () => {
    const { made } = files([null])
    expect(await made.saveText(request, 'x')).toBeNull()
    expect(await readdir(folder)).toEqual([])
  })

  it('starts the next save window in the folder used last', async () => {
    const { made, asked } = files([join(folder, 'one.csv'), null])
    await made.saveText(request, 'x')
    await made.saveText({ ...request, name: 'two.csv' }, 'x')
    expect(asked[1].defaultPath).toBe(join(folder, 'two.csv'))
  })

  it('replaces a file that was there', async () => {
    const path = join(folder, 'old.csv')
    await writeFile(path, 'before')
    await files([path]).made.saveText(request, 'after')
    expect(await readFile(path, 'utf8')).toBe('after')
    expect(await readdir(folder)).toEqual(['old.csv'])
  })

  it('shows only a file it saved', async () => {
    const path = join(folder, 'shown.csv')
    const { made, shown } = files([path])
    expect(() => made.show(path)).toThrow('Only a file Hedgerow saved can be shown.')
    await made.saveText(request, 'x')
    made.show(path)
    expect(shown).toEqual([path])
  })
})

describe('writing a file whole', () => {
  it('leaves nothing behind and the old file as it was when it cannot be written', async () => {
    // A folder by that name cannot be replaced by a file.
    const path = join(folder, 'taken')
    await writeFile(join(folder, 'kept.txt'), 'kept')
    await mkdir(path)
    await expect(writeWhole(path, 'text')).rejects.toThrow(/^taken could not be written/)
    expect((await readdir(folder)).sort()).toEqual(['kept.txt', 'taken'])
  })
})
