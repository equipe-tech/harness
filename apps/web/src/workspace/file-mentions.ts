import { fileQueryLength } from '@harness/contracts/mention-sources'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import type { IconName } from '#components/Icon'

import type { DrawerContent } from './components/ComposerDrawer.ts'
import type { Trigger } from './composer-trigger.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'

export type FileSearch = AsyncResult.AsyncResult<ReadonlyArray<string>, WorkspaceError>

const codeExtensions = [
  'c',
  'cc',
  'cjs',
  'cpp',
  'cs',
  'css',
  'cts',
  'go',
  'h',
  'hpp',
  'html',
  'java',
  'js',
  'jsx',
  'kt',
  'lua',
  'mjs',
  'mts',
  'php',
  'py',
  'rb',
  'rs',
  'scss',
  'sh',
  'svelte',
  'swift',
  'ts',
  'tsx',
  'vue',
  'zsh',
]

const fileIcons = new Map<string, IconName>([
  ...codeExtensions.map((extension) => [extension, 'fileCode'] as const),
  ['sql', 'database'],
])

export const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

const fileFolder = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))

export const fileIcon = (path: string): IconName => {
  const name = fileName(path)
  const dot = name.lastIndexOf('.')

  return (dot > 0 && fileIcons.get(name.slice(dot + 1).toLowerCase())) || 'fileBlank'
}

export const fileChip = (path: string) => ({
  label: `@${path}`,
  target: ChipTarget.File({ path }),
})

const searchable = (query: string) => query.length <= fileQueryLength

const isFile = ChipTarget.is('File')

export const withoutFileChips = (message: MessageDraft): MessageDraft =>
  message.mentions.some(({ target }) => isFile(target))
    ? { ...message, mentions: message.mentions.filter(({ target }) => !isFile(target)) }
    : message

export const fileQuery = (draft: { readonly trigger: Trigger; readonly sending: boolean }) =>
  draft.trigger._tag === 'Open' &&
  draft.trigger.character === '@' &&
  !draft.sending &&
  searchable(draft.trigger.query)
    ? draft.trigger.query
    : undefined

const searchLine = (search: FileSearch) => {
  if (search.waiting || AsyncResult.isInitial(search)) {
    return 'Searching files…'
  }

  return AsyncResult.isFailure(search) ? 'Could not search the files' : 'No matching file'
}

export const fileDrawer = <M>(
  query: string,
  search: FileSearch,
  picked: (path: string) => M,
): DrawerContent<M> => {
  if (!searchable(query)) {
    return { groups: [], empty: 'The path is too long to search' }
  }

  const settled = AsyncResult.isSuccess(search) && !search.waiting ? search.value : []

  return {
    groups: [
      {
        label: 'Files',
        rows: settled.map((path) => ({
          key: `file:${path}`,
          icon: fileIcon(path),
          label: fileName(path),
          description: fileFolder(path),
          title: path,
          picked: picked(path),
        })),
      },
    ],
    empty: searchLine(search),
    searching: search.waiting || AsyncResult.isInitial(search),
  }
}
