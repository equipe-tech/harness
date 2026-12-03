import { isUtf8 } from 'node:buffer'
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'

import type { PatchHunk } from '../codex-patch/patch-parser.ts'
import { patchText } from '../codex-patch/patch-text.ts'
import { fileErrorMessage } from '../file-error.ts'
import {
  checkMovePermissions,
  fileKey,
  inspect,
  maxPatchFileBytes,
  maxPatchPlanBytes,
  missing,
  readOriginal,
} from './patch-entry.ts'
import type {
  DiskEntry,
  FileMetadata,
  Identity,
  Missing,
  Original,
  PatchPlan,
} from './patch-entry.ts'

type Edit =
  | Missing
  | { readonly kind: 'directory' }
  | {
      readonly kind: 'text'
      readonly contents: string
      readonly mode: number | undefined
      readonly owner: FileMetadata | undefined
    }

type Entry = DiskEntry | Edit

type Located = { readonly path: string; readonly entry: Entry }

const absolutePath = (cwd: string, path: string) =>
  isAbsolute(path) ? path : `${cwd}${sep}${path}`

const validFile = ({ path, entry }: Located) => {
  if (entry.kind === 'directory' || entry.kind === 'special') {
    throw new Error(`${path} is not a regular file.`)
  }
}

const isDotComponent = (name: string) => name === '.' || name === '..'

class PatchOverlay {
  readonly lockKeys = new Set<string>()
  private readonly originals = new Map<string, DiskEntry>()
  private readonly edits = new Map<string, Edit>()
  private readonly inodeEdits = new Map<string, string>()
  private readonly parents = new Map<string, Identity>()
  private readonly snapshots = new Map<string, Buffer>()
  private bytesLeft = maxPatchPlanBytes
  private editBytes = 0

  private async original(path: string): Promise<DiskEntry> {
    const known = this.originals.get(path)

    if (known) {
      return known
    }

    const entry = await inspect(path)

    this.originals.set(path, entry)

    return entry
  }

  remember({ path, entry }: Located) {
    this.lockKeys.add(path)

    if (entry.kind === 'file') {
      this.lockKeys.add(fileKey(entry.identity))
    }
  }

  async locate(
    path: string,
    follow: boolean,
    parents: 'create' | 'inspect' | 'lock' = 'inspect',
    links = 0,
  ): Promise<Located> {
    if (Buffer.byteLength(path) > 4096) {
      throw new Error('Patch path exceeds 4096 bytes.')
    }

    const parent = dirname(path)

    const result =
      parent === path
        ? await this.locateEntry(path)
        : await this.locateChild(parent, basename(path), parents, links)

    const { entry } = result

    if (entry.kind === 'link') {
      this.remember(result)
    }

    if (!follow || entry.kind !== 'link') {
      return result
    }

    if (links >= 40) {
      throw new Error(`Too many symbolic links while resolving ${path}.`)
    }

    return this.locate(absolutePath(dirname(result.path), entry.target), true, parents, links + 1)
  }

  private async locateEntry(path: string): Promise<Located> {
    const edited = this.edits.get(path)

    if (edited) {
      return { path, entry: edited }
    }

    const entry = await this.original(path)

    if (entry.kind !== 'file' && entry.kind !== 'directory') {
      return { path, entry }
    }

    const canonical = await realpath(path)

    this.originals.set(canonical, entry)

    return { path: canonical, entry: this.edits.get(canonical) ?? entry }
  }

  private async locateChild(
    parent: string,
    name: string,
    parents: 'create' | 'inspect' | 'lock',
    links: number,
  ): Promise<Located> {
    const directory = await this.locate(parent, true, parents, links)

    const path = join(directory.path, name)

    if (directory.entry.kind === 'directory') {
      if ('identity' in directory.entry) {
        this.parents.set(directory.path, directory.entry.identity)
      }
    } else if (!this.prepareParent(directory, parents)) {
      return { path, entry: missing }
    }

    if (this.edits.get(directory.path)?.kind === 'directory' && !isDotComponent(name)) {
      return { path, entry: this.edits.get(path) ?? missing }
    }

    return this.locateEntry(path)
  }

  private prepareParent({ path, entry }: Located, parents: 'create' | 'inspect' | 'lock') {
    if (parents === 'lock') {
      return false
    }

    if (entry.kind !== 'missing') {
      throw new Error(`Parent path is not a directory: ${path}`)
    }

    if (parents === 'create') {
      this.setEdit(path, { kind: 'directory' })
    }

    return true
  }

  private mode(path: string) {
    const original = this.originals.get(path)

    return original?.kind === 'file' ? original.identity.mode : undefined
  }

  private setEdit(path: string, edit: Edit) {
    const nextBytes = edit.kind === 'text' ? Buffer.byteLength(edit.contents) : 0
    const limit = Math.min(maxPatchFileBytes, maxPatchPlanBytes - this.editBytes)

    if (nextBytes > limit) {
      throw new Error(
        `Patch byte budget exceeded writing ${path} (limit ${limit} bytes). Split the patch or use a smaller file.`,
      )
    }

    this.editBytes += nextBytes

    this.edits.set(path, edit)
  }

  private setText(
    target: Located,
    contents: string,
    mode = this.mode(target.path),
    owner?: FileMetadata,
  ) {
    this.remember(target)

    const original = this.originals.get(target.path)

    if (original?.kind === 'file' && target.entry.kind !== 'missing') {
      this.inodeEdits.set(fileKey(original.identity), contents)
    }

    this.setEdit(target.path, { kind: 'text', contents, mode, owner })
  }

  async write(path: string, contents: string) {
    const target = await this.locate(path, true, 'create')

    validFile(target)

    this.setText(target, contents)
  }

  private async findRemoval(path: string) {
    try {
      const target = await this.locate(path, false)

      validFile(target)

      if (target.entry.kind === 'missing') {
        throw new Error('No such file or directory')
      }

      this.remember(target)

      return target
    } catch (error) {
      throw new Error(`Failed to delete file ${path}`, { cause: error })
    }
  }

  async remove(path: string) {
    this.setEdit((await this.findRemoval(path)).path, missing)
  }

  private async move(
    path: string,
    destination: string,
    moveTo: string,
    source: Located,
    contents: string,
  ) {
    const removal = await this.findRemoval(path)

    const target = await this.locate(destination, true, 'create')

    validFile(target)

    if (
      removal.path === target.path ||
      removal.path === (await this.locate(destination, false)).path
    ) {
      throw new Error(`Move destination is the source: ${moveTo}`)
    }

    this.setEdit(removal.path, missing)

    const remainingTarget = await this.locate(destination, true)

    if (remainingTarget.path !== target.path) {
      throw new Error(`Move would remove its own destination: ${moveTo}`)
    }

    this.writeMove(source, target, moveTo, contents)
  }

  private writeMove(source: Located, target: Located, moveTo: string, contents: string) {
    const sourceMode = source.entry.kind === 'text' ? source.entry.mode : this.mode(source.path)
    const from = this.originals.get(source.path)
    const to = this.originals.get(target.path)

    const owner =
      (source.entry.kind === 'text' ? source.entry.owner : undefined) ??
      (from?.kind === 'file' ? from.identity : undefined)

    checkMovePermissions(moveTo, sourceMode, owner, to)

    this.setText(target, contents, this.mode(target.path) ?? sourceMode, owner)
  }

  async update(
    path: string,
    { chunks, moveTo }: Extract<PatchHunk, { kind: 'update' }>,
    cwd: string,
    signal: AbortSignal,
  ) {
    const { source, contents } = await this.readUpdate(path, signal)

    const edited = patchText(contents, chunks, path)

    if (moveTo === undefined) {
      if (source.entry.kind === 'text') {
        this.setText(source, edited, source.entry.mode, source.entry.owner)
      } else {
        this.setText(source, edited)
      }
    } else {
      await this.move(path, absolutePath(cwd, moveTo), moveTo, source, edited)
    }
  }

  private async readUpdate(path: string, signal: AbortSignal) {
    try {
      const source = await this.locate(path, true)

      const original = this.originals.get(source.path)

      const inodeEdit =
        original?.kind === 'file' ? this.inodeEdits.get(fileKey(original.identity)) : undefined

      const { entry } = source

      if (entry.kind === 'text') {
        return { source, contents: inodeEdit ?? entry.contents }
      }

      if (entry.kind !== 'file') {
        throw new Error(
          entry.kind === 'missing'
            ? 'No such file or directory (os error 2)'
            : 'not a regular file',
        )
      }

      if (inodeEdit !== undefined) {
        return { source, contents: inodeEdit }
      }

      const originalBytes = await this.snapshot(source.path, entry.identity, signal)

      if (!isUtf8(originalBytes)) {
        throw new Error('stream did not contain valid UTF-8')
      }

      return { source, contents: originalBytes.toString('utf8') }
    } catch (error) {
      throw new Error(`Failed to read file to update ${path}: ${fileErrorMessage(error)}`, {
        cause: error,
      })
    }
  }

  private async snapshot(path: string, identity: FileMetadata, signal: AbortSignal) {
    const key = fileKey(identity)
    const cached = this.snapshots.get(key)

    if (cached) {
      return cached
    }

    const bytes = await readOriginal(
      path,
      identity,
      Math.min(maxPatchFileBytes, this.bytesLeft),
      signal,
    )

    this.bytesLeft -= bytes.length

    this.snapshots.set(key, bytes)

    return bytes
  }

  private textBytes(path: string, contents: string) {
    const length = Buffer.byteLength(contents)
    const limit = Math.min(maxPatchFileBytes, this.bytesLeft)

    if (length > limit) {
      throw new Error(
        `Patch byte budget exceeded writing ${path} (limit ${limit} bytes). Split the patch or use a smaller file.`,
      )
    }

    this.bytesLeft -= length

    return Buffer.from(contents)
  }

  private async capture(path: string, signal: AbortSignal): Promise<Original> {
    const entry = this.originals.get(path) ?? missing

    if (entry.kind === 'directory' || entry.kind === 'special') {
      throw new Error(`Cannot patch ${path}`)
    }

    this.remember({ path, entry })

    return entry.kind === 'file'
      ? { ...entry, bytes: await this.snapshot(path, entry.identity, signal) }
      : entry
  }

  async toPlan(signal: AbortSignal): Promise<PatchPlan> {
    const changes: Array<PatchPlan['changes'][number]> = []
    const written = new Set<string>()

    for (const [path, edit] of this.edits) {
      signal.throwIfAborted()

      const before = await this.capture(path, signal)

      if (edit.kind !== 'text') {
        if (edit.kind === 'directory' || before.kind !== 'missing') {
          changes.push({ path, before, after: edit })
        }

        continue
      }

      const key = before.kind === 'file' ? fileKey(before.identity) : path

      if (written.has(key)) {
        continue
      }

      written.add(key)

      changes.push({
        path,
        before,
        after: {
          kind: 'text',
          bytes: this.textBytes(path, this.inodeEdits.get(key) ?? edit.contents),
          mode: edit.mode,
          owner: edit.owner,
        },
      })
    }

    return { changes, parents: this.parents, lockKeys: this.lockKeys }
  }
}

export const patchLockKeys = async (hunks: ReadonlyArray<PatchHunk>, cwd: string) => {
  const overlay = new PatchOverlay()

  for (const hunk of hunks) {
    const path = absolutePath(cwd, hunk.path)

    overlay.remember(await overlay.locate(path, hunk.kind !== 'delete', 'lock'))

    if (hunk.kind === 'update' && hunk.moveTo !== undefined) {
      overlay.remember(await overlay.locate(path, false, 'lock'))

      overlay.remember(await overlay.locate(absolutePath(cwd, hunk.moveTo), true, 'lock'))
    }
  }

  return [...overlay.lockKeys]
}

export const planPatch = async (
  hunks: ReadonlyArray<PatchHunk>,
  cwd: string,
  signal: AbortSignal,
) => {
  const overlay = new PatchOverlay()

  for (const hunk of hunks) {
    signal.throwIfAborted()

    const path = absolutePath(cwd, hunk.path)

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

  return overlay.toPlan(signal)
}
