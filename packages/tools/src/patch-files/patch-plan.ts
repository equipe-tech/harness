import { isUtf8 } from 'node:buffer'
import { lstat, readFile, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

import type { PatchHunk } from '../codex-patch/patch-parser.ts'
import { patchText } from '../codex-patch/patch-text.ts'
import { fileErrorMessage, hasFileErrorCode } from '../file-error.ts'

type Missing = { readonly kind: 'missing' }

type Directory = { readonly kind: 'directory' }

type DiskEntry =
  | Missing
  | Directory
  | { readonly kind: 'special' }
  | { readonly kind: 'link'; readonly target: string }
  | { readonly kind: 'file'; readonly mode: number }

type Edit =
  | Missing
  | Directory
  | { readonly kind: 'text'; readonly contents: string; readonly mode: number | undefined }

type Entry = DiskEntry | Edit

export type FileChange =
  | { readonly kind: 'delete'; readonly path: string }
  | {
      readonly kind: 'write'
      readonly path: string
      readonly contents: string
      readonly mode: number | undefined
      readonly existed: boolean
    }

export type PatchPlan = {
  readonly directories: ReadonlyMap<string, boolean>
  readonly changes: ReadonlyArray<FileChange>
}

const missing: Missing = { kind: 'missing' }

const inspect = async (path: string): Promise<DiskEntry> => {
  const info = await lstat(path).catch((error: unknown) => {
    if (!hasFileErrorCode(error, 'ENOENT')) {
      throw error
    }

    return undefined
  })

  if (!info) {
    return missing
  }

  if (info.isDirectory()) {
    return { kind: 'directory' }
  }

  if (info.isFile()) {
    return { kind: 'file', mode: info.mode & 0o777 }
  }

  if (info.isSymbolicLink()) {
    return { kind: 'link', target: await readlink(path) }
  }

  return { kind: 'special' }
}

const canonicalExistingPath = (path: string) =>
  realpath(path).catch((error: unknown) => {
    if (hasFileErrorCode(error, 'ENOENT')) {
      return path
    }

    throw error
  })

const validFile = (path: string, entry: Entry) => {
  if (entry.kind === 'directory' || entry.kind === 'special') {
    throw new Error(`${path} is not a regular file.`)
  }
}

const originalText = async (path: string, signal: AbortSignal) => {
  const bytes = await readFile(path, { signal })

  if (!isUtf8(bytes)) {
    throw new Error('stream did not contain valid UTF-8')
  }

  return bytes.toString('utf8')
}

class PatchOverlay {
  private readonly originals = new Map<string, DiskEntry>()
  private readonly edits = new Map<string, Edit>()

  private async original(path: string): Promise<DiskEntry> {
    const known = this.originals.get(path)

    if (known) {
      return known
    }

    const entry = await inspect(path)

    this.originals.set(path, entry)

    return entry
  }

  async locate(
    path: string,
    follow: boolean,
    parents: 'create' | 'inspect' | 'lock' = 'inspect',
    links = 0,
  ): Promise<{ path: string; entry: Entry }> {
    const parent = dirname(path)

    const result =
      parent === path
        ? await this.locateEntry(path)
        : await this.locateChild(parent, basename(path), parents, links)

    const { entry } = result

    if (follow && entry.kind === 'link') {
      if (links >= 40) {
        throw new Error(`Too many symbolic links while resolving ${path}.`)
      }

      return this.locate(resolve(dirname(result.path), entry.target), true, parents, links + 1)
    }

    return result
  }

  private async locateEntry(path: string): Promise<{ path: string; entry: Entry }> {
    const edited = this.edits.get(path)

    if (edited) {
      return { path, entry: edited }
    }

    const entry = await this.original(path)

    if (entry.kind !== 'file' && entry.kind !== 'directory') {
      return { path, entry }
    }

    const canonical = await canonicalExistingPath(path)

    this.originals.set(canonical, entry)

    return { path: canonical, entry: this.edits.get(canonical) ?? entry }
  }

  private async locateChild(
    parent: string,
    name: string,
    parents: 'create' | 'inspect' | 'lock',
    links: number,
  ) {
    const directory = await this.locate(parent, true, parents, links)

    const path = join(directory.path, name)

    if (directory.entry.kind !== 'directory') {
      if (parents === 'lock') {
        return { path, entry: missing }
      }

      if (directory.entry.kind !== 'missing') {
        throw new Error(`Parent path is not a directory: ${directory.path}`)
      }

      if (parents === 'create') {
        this.edits.set(directory.path, { kind: 'directory' })
      }
    }

    if (this.edits.get(directory.path)?.kind === 'directory') {
      return { path, entry: this.edits.get(path) ?? missing }
    }

    return this.locateEntry(path)
  }

  async write(path: string, contents: string) {
    const target = await this.locate(path, true, 'create')

    validFile(target.path, target.entry)

    const mode =
      target.entry.kind === 'file' || target.entry.kind === 'text' ? target.entry.mode : undefined

    this.edits.set(target.path, { kind: 'text', contents, mode })
  }

  async remove(path: string) {
    try {
      const target = await this.locate(path, false)

      validFile(target.path, target.entry)

      if (target.entry.kind === 'missing') {
        throw new Error('No such file or directory')
      }

      this.edits.set(target.path, missing)
    } catch (error) {
      throw new Error(`Failed to delete file ${path}`, { cause: error })
    }
  }

  async update(
    path: string,
    { chunks, moveTo }: Extract<PatchHunk, { kind: 'update' }>,
    cwd: string,
    signal: AbortSignal,
  ) {
    const { target, contents, mode } = await this.readUpdate(path, signal)

    const edited = patchText(contents, chunks, path)

    if (moveTo === undefined) {
      this.edits.set(target, { kind: 'text', contents: edited, mode })

      return
    }

    const destination = resolve(cwd, moveTo)

    if ((await this.locate(path, false)).path === (await this.locate(destination, false)).path) {
      throw new Error(`Move destination is the source: ${moveTo}`)
    }

    await this.write(destination, edited)

    await this.remove(path)
  }

  private async readUpdate(path: string, signal: AbortSignal) {
    try {
      const target = await this.locate(path, true)

      const { entry } = target

      if (entry.kind === 'text') {
        return { target: target.path, contents: entry.contents, mode: entry.mode }
      }

      if (entry.kind === 'file') {
        return {
          target: target.path,
          contents: await originalText(target.path, signal),
          mode: entry.mode,
        }
      }

      throw new Error(
        entry.kind === 'missing' ? 'No such file or directory (os error 2)' : 'not a regular file',
      )
    } catch (error) {
      throw new Error(`Failed to read file to update ${path}: ${fileErrorMessage(error)}`, {
        cause: error,
      })
    }
  }

  toPlan(): PatchPlan {
    const directories = new Map<string, boolean>()
    const changes: Array<FileChange> = []

    for (const [path, entry] of this.edits) {
      const existed = (this.originals.get(path) ?? missing).kind !== 'missing'

      switch (entry.kind) {
        case 'directory':
          directories.set(path, existed)

          break
        case 'text':
          changes.push({ kind: 'write', path, contents: entry.contents, mode: entry.mode, existed })

          break
        case 'missing':
          if (existed) {
            changes.push({ kind: 'delete', path })
          }

          break
      }
    }

    return { directories, changes }
  }
}

export const patchPaths = (hunks: ReadonlyArray<PatchHunk>, cwd: string) =>
  hunks.flatMap((hunk) =>
    hunk.kind === 'update' && hunk.moveTo !== undefined
      ? [resolve(cwd, hunk.path), resolve(cwd, hunk.moveTo)]
      : [resolve(cwd, hunk.path)],
  )

export const patchLockKeys = async (paths: ReadonlyArray<string>) => {
  const overlay = new PatchOverlay()
  const keys = new Set(paths)

  for (const path of paths) {
    keys.add((await overlay.locate(path, false, 'lock')).path)

    keys.add((await overlay.locate(path, true, 'lock')).path)
  }

  return [...keys].sort()
}

export const planPatch = async (
  hunks: ReadonlyArray<PatchHunk>,
  cwd: string,
  signal: AbortSignal,
) => {
  const overlay = new PatchOverlay()

  for (const hunk of hunks) {
    signal.throwIfAborted()

    const path = resolve(cwd, hunk.path)

    switch (hunk.kind) {
      case 'add':
        await overlay.write(path, hunk.contents)

        break
      case 'delete':
        await overlay.remove(path)

        break
      case 'update':
        await overlay.update(path, hunk, cwd, signal)

        break
    }
  }

  return overlay.toPlan()
}
