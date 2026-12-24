import type { DiffFile, PullRequestActivity } from '@harness/contracts/pull-request-detail'

import { rowLimit } from './diff-lines.ts'
import { foldOf, isViewed } from './pull-request-page.ts'
import type { PullRequestPage } from './pull-request-page.ts'

type DiffFolder = {
  readonly _tag: 'Folder'
  readonly path: string
  readonly name: string
  readonly entries: ReadonlyArray<DiffEntry>
}

export type DiffEntry = DiffFolder | { readonly _tag: 'File'; readonly file: DiffFile }

type FolderFiles = { readonly folder: string; readonly files: Array<DiffFile> }

const nextFolder = ({ path }: DiffFile, parent: string) => {
  const end = path.indexOf('/', parent.length)

  return end === -1 ? undefined : path.slice(0, end + 1)
}

const joinedFolder = (files: ReadonlyArray<DiffFile>, folder: string): string => {
  const [first] = files
  const next = first && nextFolder(first, folder)

  return next !== undefined && files.every(({ path }) => path.startsWith(next))
    ? joinedFolder(files, next)
    : folder
}

const entriesIn = (files: ReadonlyArray<DiffFile>, parent: string): ReadonlyArray<DiffEntry> => {
  const groups: Array<FolderFiles | DiffFile> = []
  const folders = new Map<string, FolderFiles>()

  for (const file of files) {
    const folder = nextFolder(file, parent)
    const known = folder === undefined ? undefined : folders.get(folder)

    if (folder === undefined) {
      groups.push(file)
    } else if (known === undefined) {
      const group = { folder, files: [file] }

      folders.set(folder, group)

      groups.push(group)
    } else {
      known.files.push(file)
    }
  }

  return groups.map((group) => {
    if ('path' in group) {
      return { _tag: 'File', file: group }
    }

    const path = joinedFolder(group.files, group.folder)

    return {
      _tag: 'Folder',
      path,
      name: path.slice(parent.length, -1),
      entries: entriesIn(group.files, path),
    }
  })
}

export const diffTree = (files: ReadonlyArray<DiffFile>) => entriesIn(files, '')

export const openConversationCounts = (
  activity: ReadonlyArray<PullRequestActivity>,
): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>()

  for (const entry of activity) {
    if (entry._tag === 'Conversation' && !entry.resolved) {
      counts.set(entry.path, (counts.get(entry.path) ?? 0) + 1)
    }
  }

  return counts
}

const lineCounts = new WeakMap<DiffFile, number>()

export const lineCount = (file: DiffFile) => {
  const cached = lineCounts.get(file)

  if (cached !== undefined) {
    return cached
  }

  const count = file.patch === null ? 0 : file.patch.split('\n').length

  lineCounts.set(file, count)

  return count
}

export const fittingFiles = (files: ReadonlyArray<DiffFile>): ReadonlyArray<string> => {
  const paths: Array<string> = []
  let room = rowLimit

  for (const file of files) {
    if (room > 0) {
      paths.push(file.path)
    }

    room -= lineCount(file)
  }

  return paths
}

export const openFiles = (
  files: ReadonlyArray<DiffFile>,
  page: PullRequestPage,
  key: string | undefined,
): ReadonlySet<string> => {
  const open = new Set<string>()
  let room = rowLimit

  for (const file of files) {
    const viewed = key !== undefined && isViewed(page, key, file)

    if (foldOf(page, file.path) ?? (!viewed && room > 0)) {
      open.add(file.path)
    }

    if (file.viewed !== true || !viewed) {
      room -= lineCount(file)
    }
  }

  return open
}

export const eagerFiles = (files: ReadonlyArray<DiffFile>, open: ReadonlySet<string>) =>
  new Set(fittingFiles(files.filter(({ path }) => open.has(path))))
