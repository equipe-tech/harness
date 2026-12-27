import type { DiffFile } from '@harness/contracts/pull-request-detail'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { counted } from '../count-label.ts'
import { diffTree } from '../diff-files.ts'
import type { DiffEntry } from '../diff-files.ts'
import { fileName } from '../file-mentions.ts'
import { draggedReference } from '../reference-drag.ts'

export type DiffTreeActions<M> = {
  readonly picked: (path: string) => M
  readonly toggledFolder: (path: string, open: boolean) => M
}

type TreeView = {
  readonly folders: Readonly<Record<string, boolean>>
  readonly current: string | null
  readonly checkedOut: boolean
  readonly viewed: (file: DiffFile) => boolean
  readonly conversations: ReadonlyMap<string, number>
}

export const stateLetters: Record<DiffFile['state'], string> = {
  Added: 'A',
  Modified: 'M',
  Deleted: 'D',
  Renamed: 'R',
}

export const fileState = <M>(h: Html.H<M>, state: DiffFile['state']) => [
  h.span
    .class('diff-state')
    .attrs({ 'data-state': state, 'aria-hidden': 'true', title: state })
    .children(stateLetters[state]),
  h.span.class('visually-hidden').children(state),
]

export const openConversations = <M>(h: Html.H<M>, count: number | undefined) =>
  count !== undefined &&
  h.span
    .class('diff-conversations')
    .attr('title', counted(count, 'open conversation'))
    .children(
      icon(h, 'thought'),
      h.span.attr('aria-hidden', 'true').children(String(count)),
      h.span.class('visually-hidden').children(counted(count, 'open conversation')),
    )

const fileRow = <M>(h: Html.H<M>, view: TreeView, file: DiffFile, actions: DiffTreeActions<M>) => {
  const { path, previousPath, state } = file

  return h.li.key(path).children(
    h.button
      .class('tree-entry tree-file')
      .attrs({
        type: 'button',
        ...draggedReference({ _tag: view.checkedOut ? 'File' : 'Path', path }),
        title: previousPath === undefined ? path : `${previousPath} → ${path}`,
        'aria-current': view.current === path ? 'true' : undefined,
        'data-viewed': view.viewed(file) ? '' : undefined,
      })
      .on('click', actions.picked(path))
      .children(
        icon(h, view.viewed(file) ? 'check' : 'fileCode'),
        h.span.class('tree-name truncate').children(fileName(path)),
        openConversations(h, view.conversations.get(path)),
        fileState(h, state),
      ),
  )
}

const entryRow = <M>(
  h: Html.H<M>,
  view: TreeView,
  entry: DiffEntry,
  actions: DiffTreeActions<M>,
): ReturnType<typeof fileRow<M>> => {
  if (entry._tag === 'File') {
    return fileRow(h, view, entry.file, actions)
  }

  const { path, name, entries } = entry
  const open = view.folders[path] ?? true

  return h.li.key(path).children(
    h.button
      .class('tree-entry tree-folder')
      .attrs({ type: 'button', title: path, 'aria-expanded': `${open}` })
      .on('click', actions.toggledFolder(path, !open))
      .children(icon(h, 'chevronRight'), h.span.class('tree-name truncate').children(name)),
    open && h.ul.children(entries.map((child) => entryRow(h, view, child, actions))),
  )
}

export const diffFileTree = <M>(
  h: Html.H<M>,
  files: ReadonlyArray<DiffFile>,
  view: TreeView,
  actions: DiffTreeActions<M>,
) =>
  h.nav
    .key('tree')
    .class('diff-tree')
    .attr('aria-label', 'Changed files')
    .children(h.ul.children(diffTree(files).map((entry) => entryRow(h, view, entry, actions))))
