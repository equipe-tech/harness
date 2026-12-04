import { realpath } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'

import type { PatchHunk } from '../codex-patch/patch-parser.ts'
import { makePatchMatcher } from '../codex-patch/patch-text.ts'
import { fileErrorMessage } from '../file-error.ts'
import { filePath } from '../file-path.ts'
import {
  fileKey,
  inspect,
  maxPatchFileBytes,
  maxPatchPlanBytes,
  missing,
  readOriginal,
} from './patch-entry.ts'
import type { DiskEntry, FileMetadata, Identity, PatchPlan, PatchStep } from './patch-entry.ts'

type File = {
  readonly kind: 'file'
  readonly original: { readonly identity: FileMetadata } | undefined
  snapshot?: Buffer
  text?: string
  writeAt?: number
}

type Entry =
  | Exclude<DiskEntry, { readonly kind: 'file' }>
  | File
  | { readonly kind: 'new-directory' }

type Located = { readonly path: string; readonly entry: Entry }

const isDirectory = (entry: Entry) => entry.kind === 'directory' || entry.kind === 'new-directory'

type PlanStep =
  | Extract<PatchStep, { kind: 'directory' | 'move' | 'remove' }>
  | { readonly kind: 'create' | 'write'; readonly path: string; readonly file: File }

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const decodeUtf8 = (bytes: Uint8Array | undefined) => {
  if (!bytes) {
    throw new Error('stream did not contain valid UTF-8')
  }

  try {
    return utf8.decode(bytes)
  } catch (error) {
    throw new Error('stream did not contain valid UTF-8', { cause: error })
  }
}

const requireFilePath = (path: string) => {
  if (path.endsWith(sep) || basename(path) === '.' || basename(path) === '..') {
    throw new Error(`Patch file path requires a directory: ${path}`)
  }
}

class PatchOverlay {
  private readonly originals = new Map<string, Entry>()
  private readonly paths = new Map<string, Entry>()
  private readonly inodes = new Map<string, File>()
  private readonly parents = new Map<string, Identity>()
  private readonly steps: Array<PlanStep> = []
  readonly keys = new Set<string>()
  private readonly patchText = makePatchMatcher()
  private retainedBytes = 0

  constructor(private readonly signal: AbortSignal) {}

  private async original(path: string): Promise<Entry> {
    const known = this.originals.get(path)

    if (known) {
      return known
    }

    const disk = await inspect(path)

    const entry = disk.kind === 'file' ? this.inode(disk.identity) : disk

    this.originals.set(path, entry)

    return entry
  }

  private inode(identity: FileMetadata): File {
    const key = fileKey(identity)
    const entry = this.inodes.get(key) ?? { kind: 'file', original: { identity } }

    this.inodes.set(key, entry)

    return entry
  }

  private lock({ path, entry }: Located) {
    this.keys.add(path)

    if (entry.kind === 'file' && entry.original) {
      this.keys.add(fileKey(entry.original.identity))
    }
  }

  async discover(path: string, follow: boolean) {
    this.keys.add(path)

    const found = await this.locate(path, follow).catch(() => undefined)

    if (found) {
      this.lock(found)
    }
  }

  private async locate(path: string, follow: boolean, create = false, links = 0): Promise<Located> {
    if (Buffer.byteLength(path) > 4096) {
      throw new Error('Patch path exceeds 4096 bytes.')
    }

    const parent = dirname(path)

    const found =
      parent === path
        ? await this.lookup(path)
        : await this.child(parent, basename(path), create, links)

    if (found.entry.kind !== 'link') {
      return found
    }

    this.lock(found)

    if (!follow) {
      return found
    }

    if (links >= 40) {
      throw new Error(`Too many symbolic links while resolving ${path}.`)
    }

    const target = filePath(dirname(found.path), found.entry.target)

    const resolved = await this.locate(target, true, create, links + 1)

    if (target.endsWith(sep) && !isDirectory(resolved.entry)) {
      throw new Error(`Symbolic link target requires a directory: ${target}`)
    }

    return resolved
  }

  private async lookup(path: string): Promise<Located> {
    const edited = this.paths.get(path)

    if (edited) {
      return { path, entry: edited }
    }

    const entry = await this.original(path)

    if (entry.kind !== 'file' && entry.kind !== 'directory') {
      return { path, entry }
    }

    const canonical = await realpath(path)

    this.originals.set(canonical, entry)

    return { path: canonical, entry: this.paths.get(canonical) ?? entry }
  }

  private async child(
    parent: string,
    name: string,
    create: boolean,
    links: number,
  ): Promise<Located> {
    const directory = await this.locate(parent, true, create, links)

    const path = join(directory.path, name)

    switch (directory.entry.kind) {
      case 'directory':
        this.parents.set(directory.path, directory.entry.identity)

        break
      case 'new-directory':
        break
      case 'missing':
        if (!create) {
          return { path, entry: missing }
        }

        this.paths.set(directory.path, { kind: 'new-directory' })

        this.keys.add(directory.path)

        this.steps.push({ kind: 'directory', path: directory.path })

        break
      default:
        throw new Error(`Parent path is not a directory: ${directory.path}`)
    }

    if (this.paths.get(directory.path)?.kind === 'new-directory' && name !== '..' && name !== '.') {
      return { path, entry: this.paths.get(path) ?? missing }
    }

    return this.lookup(path)
  }

  private charge(path: string, bytes: number, replaced = 0) {
    const retained = this.retainedBytes - replaced + bytes

    if (bytes > maxPatchFileBytes || retained > maxPatchPlanBytes) {
      throw new Error(
        `Patch byte budget exceeded writing ${path}. Split the patch or use a smaller file.`,
      )
    }

    this.retainedBytes = retained
  }

  private setText(path: string, file: File, contents: string) {
    this.charge(path, Buffer.byteLength(contents), Buffer.byteLength(file.text ?? ''))

    file.text = contents

    if (file.original) {
      file.writeAt = this.steps.length

      this.steps.push({ kind: 'write', path, file })
    }
  }

  async write(path: string, contents: string) {
    requireFilePath(path)

    const found = await this.locate(path, true, true)

    this.lock(found)

    if (found.entry.kind === 'file') {
      await this.snapshot(found.path, found.entry)

      this.setText(found.path, found.entry, contents)

      return
    }

    if (found.entry.kind !== 'missing') {
      throw new Error(`${path} is not a regular file.`)
    }

    const file: File = { kind: 'file', original: undefined }

    this.setText(found.path, file, contents)

    this.paths.set(found.path, file)

    this.steps.push({ kind: 'create', path: found.path, file })
  }

  async remove(path: string) {
    try {
      requireFilePath(path)

      const found = await this.locate(path, false)

      const { entry } = found

      if (entry.kind !== 'file' && entry.kind !== 'link') {
        throw new Error(`${path} is not a regular file or link.`)
      }

      this.lock(found)

      this.paths.set(found.path, missing)

      this.steps.push({
        kind: 'remove',
        path: found.path,
        original: entry.kind === 'link' ? entry.identity : entry.original?.identity,
      })

      if (entry.kind === 'file' && !entry.original) {
        this.setText(found.path, entry, '')
      }
    } catch (error) {
      throw new Error(`Failed to delete file ${path}`, { cause: error })
    }
  }

  private async move(
    path: string,
    source: Located & { readonly entry: File },
    destination: string,
    cwd: string,
    edited: string,
  ) {
    requireFilePath(destination)

    const originalEntry = await this.locate(path, false)

    const target = await this.locate(filePath(cwd, destination), false, true)

    if (target.path === source.path || target.path === originalEntry.path) {
      throw new Error(`Move destination is the source: ${destination}`)
    }

    if (target.entry.kind !== 'missing') {
      throw new Error(`Move destination already exists: ${destination}`)
    }

    if (originalEntry.entry.kind !== 'file') {
      throw new Error(`Move source must be a regular file, not a symbolic link: ${path}`)
    }

    this.lock(target)

    this.paths.set(source.path, missing)

    this.paths.set(target.path, source.entry)

    this.steps.push({
      kind: 'move',
      path: source.path,
      destination: target.path,
      original: source.entry.original?.identity,
    })

    this.setText(target.path, source.entry, edited)
  }

  async update(path: string, hunk: Extract<PatchHunk, { kind: 'update' }>, cwd: string) {
    const { source, file, contents } = await this.readUpdate(path)

    const edited = this.patchText(contents, hunk.chunks, path)

    if (hunk.moveTo === undefined) {
      this.setText(source, file, edited)
    } else {
      await this.move(path, { path: source, entry: file }, hunk.moveTo, cwd, edited)
    }
  }

  private async readUpdate(path: string) {
    try {
      requireFilePath(path)

      const found = await this.locate(path, true)

      const file = found.entry

      if (file.kind !== 'file') {
        throw new Error(
          file.kind === 'missing' ? 'No such file or directory (os error 2)' : 'not a regular file',
        )
      }

      this.lock(found)

      if (file.text !== undefined) {
        return { source: found.path, file, contents: file.text }
      }

      const contents = decodeUtf8(await this.snapshot(found.path, file))

      return { source: found.path, file, contents }
    } catch (error) {
      throw new Error(`Failed to read file to update ${path}: ${fileErrorMessage(error)}`, {
        cause: error,
      })
    }
  }

  private async snapshot(path: string, file: File) {
    if (!file.original || file.snapshot) {
      return file.snapshot
    }

    const bytes = await readOriginal(
      path,
      file.original.identity,
      Math.min(maxPatchFileBytes, maxPatchPlanBytes - this.retainedBytes),
      this.signal,
    )

    this.retainedBytes += bytes.length

    file.snapshot = bytes

    return bytes
  }

  toPlan(): PatchPlan {
    const steps = this.steps.flatMap((step, index): ReadonlyArray<PatchStep> => {
      if (!('file' in step)) {
        return [step]
      }

      const { kind, path, file } = step

      if (kind === 'create') {
        return [{ kind, path, bytes: Buffer.from(file.text ?? '') }]
      }

      if (file.writeAt !== index || !file.original || !file.snapshot) {
        return []
      }

      return [
        {
          kind,
          path,
          bytes: Buffer.from(file.text ?? ''),
          original: { identity: file.original.identity, bytes: file.snapshot },
        },
      ]
    })

    return { steps, parents: this.parents, lockKeys: this.keys }
  }
}

export const patchLockKeys = async (
  hunks: ReadonlyArray<PatchHunk>,
  cwd: string,
  signal: AbortSignal,
) => {
  const overlay = new PatchOverlay(signal)

  for (const hunk of hunks) {
    signal.throwIfAborted()

    await overlay.discover(filePath(cwd, hunk.path), hunk.kind !== 'delete')

    if (hunk.kind === 'update' && hunk.moveTo !== undefined) {
      await overlay.discover(filePath(cwd, hunk.moveTo), false)
    }
  }

  return overlay.keys
}

export const planPatch = async (
  hunks: ReadonlyArray<PatchHunk>,
  cwd: string,
  signal: AbortSignal,
) => {
  const overlay = new PatchOverlay(signal)

  for (const hunk of hunks) {
    signal.throwIfAborted()

    const path = filePath(cwd, hunk.path)

    switch (hunk.kind) {
      case 'add':
        await overlay.write(path, hunk.contents)

        break
      case 'delete':
        await overlay.remove(path)

        break
      case 'update':
        await overlay.update(path, hunk, cwd)

        break
    }
  }

  return overlay.toPlan()
}
