import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import type { HeadingMenu } from '../sidebar-groups.ts'
import { ownsStopped, threadRow } from './ThreadRow.ts'
import type { ThreadRowActions, ThreadRowState } from './ThreadRow.ts'
import { threadSections } from './ThreadSections.ts'
import type { SectionLead } from './ThreadSections.ts'

type Group<M> = {
  readonly key: string
  readonly look?: string
  readonly heading: () => View.Content<M, never>
  readonly leads?: ReadonlyArray<SectionLead<M>>
  readonly threads: ReadonlyArray<ThreadSummary>
}

type List<M> =
  | { readonly kind: 'projects' | 'activity'; readonly groups: ReadonlyArray<Group<M>> }
  | { readonly kind: 'flat'; readonly threads: ReadonlyArray<ThreadSummary> }

type ListState = ThreadRowState & {
  readonly groupMenu?: HeadingMenu | null
  readonly projectOptions: HeadingMenu | null
  readonly projectRename: { readonly target: string } | null
}

const retainedKeys = (state: ListState) => {
  const groups = [state.groupMenu?.key, state.projectOptions?.key, state.projectRename?.target]

  const threads = [
    state.selected,
    state.threadMenu?.id,
    state.threadRename?.target,
    state.threadActionFailure?.id,
  ]

  return new Set([
    ...groups.flatMap((group) => (group ? [`group:${group}`] : [])),
    ...threads.flatMap((thread) => (thread ? [`thread:${thread}`] : [])),
  ])
}

export const sidebarList = <M>(
  h: Html.H<M>,
  list: List<M>,
  state: ListState,
  actions: ThreadRowActions<M>,
) => {
  const listing = { key: list.kind, surface: 'Sidebar', retained: retainedKeys(state) } as const

  const row = (tree: boolean) => (thread: ThreadSummary, position: number, count: number) =>
    threadRow(h, thread, state, actions, tree, position, count)

  if (list.kind === 'flat') {
    return threadSections(h, {
      ...listing,
      kind: 'flat',
      element: h.ul.attr('role', 'list'),
      threads: list.threads,
      row: row(false),
    })
  }

  return threadSections(h, {
    ...listing,
    kind: 'sections',
    element: h.div.class(list.kind),
    sections: list.groups.map((group) => {
      const look = group.look ?? (list.kind === 'projects' ? 'project' : undefined)
      const tree = look === 'project'

      return {
        key: group.key,
        element: h.section.class(look),
        heading: group.heading,
        leads: group.leads ?? [],
        threads: group.threads,
        detailed: (thread) =>
          tree ||
          (state.threadRename?.target !== thread.id &&
            (state.inboxTexts !== undefined || ownsStopped(thread, state, tree))),
        row: row(tree),
      }
    }),
  })
}
