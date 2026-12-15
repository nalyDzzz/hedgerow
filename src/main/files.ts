/**
 * Files the person chooses, through the system's own windows for saving and
 * opening. The UI has no access to the file system: it asks here, and only ever
 * gets to write where the person said to, or read what they picked.
 *
 * Choosing a place and writing to it are kept apart, so that something which
 * writes a file bit by bit, such as a copy of a whole database, can ask where
 * with the first and write there in its own way.
 *
 * Nothing here imports Electron: its windows are handed in, so this can be
 * tested with stand-ins for them.
 */
import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { BrowserWindow, Dialog, Shell } from 'electron'
import type { FileKind, OpenedFile, OpenFileRequest, SavedFile, SaveFileRequest } from '@shared/api'

/**
 * The largest file that is read whole. What is read goes to the window, which
 * takes it apart and holds every row of it, so a file much larger than this
 * would take a great deal of memory there.
 */
export const LARGEST_OPENED = 100 * 1024 * 1024

/** Characters that no system takes in a file name, and control characters. */
const NOT_IN_NAMES = /[<>:"/\\|?*\u0000-\u001f]/g

/** A name the system's save window can offer as it is. */
export function fileName(name: string): string {
  const cleaned = name.replace(NOT_IN_NAMES, '_').trim()
  // Windows takes a name that ends in a dot or a space as a different one.
  return cleaned.replace(/[. ]+$/, '') || 'file'
}

/** The kinds as the system's windows list them, with every file offered last. */
function filters(kinds: FileKind[]): Electron.FileFilter[] {
  return [...kinds, { name: 'All files', extensions: ['*'] }]
}

interface FilesContext {
  dialog: Pick<Dialog, 'showSaveDialog' | 'showOpenDialog'>
  shell: Pick<Shell, 'showItemInFolder'>
  /** The window the system's windows belong to, when there is one. */
  window(): BrowserWindow | null
}

export class Files {
  /** The folder a file was last saved to or opened from, where the next window starts. */
  private folder: string | null = null
  /** Files saved here, which the file manager may be asked to show. Nothing else can be. */
  private readonly saved = new Set<string>()

  constructor(private readonly context: FilesContext) {}

  /**
   * Asks where to save a file, starting in the folder used last, with `name`
   * offered. The system's window asks before a file that is there is replaced.
   * Null when no place was chosen.
   */
  async chooseSaveLocation(request: SaveFileRequest): Promise<string | null> {
    const name = fileName(request.name)
    const options: Electron.SaveDialogOptions = {
      title: request.title,
      defaultPath: this.folder ? join(this.folder, name) : name,
      filters: filters(request.kinds),
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    }
    const { dialog } = this.context
    const window = this.context.window()
    const chosen = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options))
    if (chosen.canceled || !chosen.filePath) return null
    this.folder = dirname(chosen.filePath)
    return chosen.filePath
  }

  /** Asks where to save a file and writes `text` there as UTF-8, whole or not at all. Null when no place was chosen. */
  async saveText(request: SaveFileRequest, text: string): Promise<SavedFile | null> {
    const path = await this.chooseSaveLocation(request)
    if (!path) return null
    await writeWhole(path, text)
    this.saved.add(path)
    return { path, name: basename(path), bytes: (await stat(path)).size }
  }

  /** Asks for a file to open, starting in the folder used last. Null when none was chosen. */
  async chooseFile(request: OpenFileRequest): Promise<string | null> {
    const options: Electron.OpenDialogOptions = {
      title: request.title,
      ...(this.folder ? { defaultPath: this.folder } : {}),
      filters: filters(request.kinds),
      properties: ['openFile'],
    }
    const { dialog } = this.context
    const window = this.context.window()
    const chosen = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
    const path = chosen.filePaths[0]
    if (chosen.canceled || !path) return null
    this.folder = dirname(path)
    return path
  }

  /**
   * Asks for a file and reads it whole, as bytes: what they mean is for whoever
   * asked to work out. Null when no file was chosen. Rejects, saying why, for a
   * file that cannot be read or is larger than `LARGEST_OPENED`.
   */
  async open(request: OpenFileRequest): Promise<OpenedFile | null> {
    const path = await this.chooseFile(request)
    if (!path) return null
    return readWhole(path)
  }

  /** Shows a file saved here in the system's file manager, selected. */
  show(path: string): void {
    if (!this.saved.has(path)) throw new Error('Only a file Hedgerow saved can be shown.')
    this.context.shell.showItemInFolder(path)
  }
}

/**
 * Writes a file whole or not at all. The data goes to a file of its own beside
 * it first, which then takes the name: if writing fails part of the way, a file
 * that was there before is left as it was, and nothing half written is.
 */
export async function writeWhole(path: string, data: string | Uint8Array): Promise<void> {
  const part = join(dirname(path), `.${basename(path)}.${randomUUID().slice(0, 8)}.part`)
  try {
    await writeFile(part, data)
    await rename(part, path)
  } catch (error) {
    await rm(part, { force: true }).catch(() => {})
    throw new Error(writeProblem(basename(path), error))
  }
}

/** A file's bytes, unless it is too large to be read whole. */
export async function readWhole(path: string, largest = LARGEST_OPENED): Promise<OpenedFile> {
  const name = basename(path)
  try {
    const { size } = await stat(path)
    if (size > largest) {
      throw new Error(
        `${name} is ${megabytes(size)}. Hedgerow reads a file whole, and takes files of up to ${megabytes(largest)}.`,
      )
    }
    const data = await readFile(path)
    return { path, name, bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === undefined) throw error
    throw new Error(`${name} could not be read. ${(error as Error).message}`)
  }
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)} MB`
}

/** Why a file could not be written, in a sentence fit to show a person as-is. */
function writeProblem(name: string, error: unknown): string {
  switch ((error as NodeJS.ErrnoException).code) {
    case 'EBUSY':
    case 'EPERM':
    case 'EACCES':
      return `${name} could not be written. Another program may have it open, or the folder may not let files be saved in it.`
    case 'ENOSPC':
      return `${name} could not be written, because the disk is full.`
    default:
      return `${name} could not be written. ${(error as Error).message}`
  }
}
