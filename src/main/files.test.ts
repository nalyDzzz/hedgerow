import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Files, fileName, readWhole, writeWhole } from './files'

let folder: string

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'hedgerow-files-'))
})

afterEach(async () => {
  await rm(folder, { recursive: true, force: true })
})

/** Files with stand-ins for the system's windows: each answers a call with the next of `answers`. */
function files(answers: (string | null)[]) {
  /** What each window was opened with. */
  const asked: { title?: string; defaultPath?: string; filters?: Electron.FileFilter[]; properties?: string[] }[] = []
  const shown: string[] = []
  const made = new Files({
    dialog: {
      showSaveDialog: (async (...args: unknown[]) => {
        asked.push(args.at(-1) as (typeof asked)[number])
        const answer = answers.shift() ?? null
        return { canceled: answer === null, filePath: answer ?? '' }
      }) as never,
      showOpenDialog: (async (...args: unknown[]) => {
        asked.push(args.at(-1) as (typeof asked)[number])
        const answer = answers.shift() ?? null
        return { canceled: answer === null, filePaths: answer === null ? [] : [answer] }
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

describe('opening a file', () => {
  const asking = { title: 'Import a CSV file', kinds: [{ name: 'CSV', extensions: ['csv', 'tsv'] }] }

  it('reads the file the person chose, whole, as bytes', async () => {
    const path = join(folder, 'people.csv')
    await writeFile(path, Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a]))
    const { made, asked } = files([path])
    const opened = await made.open(asking)
    expect(opened).toMatchObject({ path, name: 'people.csv' })
    expect([...opened!.bytes]).toEqual([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a])
    expect(asked[0]).toMatchObject({ title: 'Import a CSV file', properties: ['openFile'] })
    expect(asked[0].filters?.at(-1)).toEqual({ name: 'All files', extensions: ['*'] })
  })

  it('reads nothing when no file was chosen', async () => {
    expect(await files([null]).made.open(asking)).toBeNull()
  })

  it('starts in the folder a file was last saved to or opened from', async () => {
    const path = join(folder, 'saved.csv')
    const { made, asked } = files([path, null])
    await made.saveText(request, 'x')
    await made.open(asking)
    expect(asked[1].defaultPath).toBe(folder)
  })

  it('says why a file cannot be read, and refuses one too large to read whole', async () => {
    await expect(readWhole(join(folder, 'gone.csv'))).rejects.toThrow(/^gone\.csv could not be read\./)
    const path = join(folder, 'big.csv')
    await writeFile(path, Buffer.alloc(3 * 1024 * 1024))
    await expect(readWhole(path, 2 * 1024 * 1024)).rejects.toThrow(
      'big.csv is 3 MB. Hedgerow reads a file whole, and takes files of up to 2 MB.',
    )
  })
})
