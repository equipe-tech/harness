import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { styleLength } from '#components/StyleLength'

import { SidebarWindow } from './SidebarWindow.ts'
import { threadRow } from './ThreadRow.ts'
import type { ThreadRowActions, ThreadRowState } from './ThreadRow.ts'

type Group<M> = {
  readonly key: string
  readonly heading: () => View.Content<M, never>
  readonly threads: ReadonlyArray<ThreadSummary>
}

type List<M> =
  | { readonly kind: 'projects' | 'activity'; readonly groups: ReadonlyArray<Group<M>> }
  | { readonly kind: 'flat'; readonly threads: ReadonlyArray<ThreadSummary> }

export type ListState = ThreadRowState & {
  readonly groupMenu?: string | null
  readonly projectOptions: string | null
  readonly projectRename: { readonly target: string } | null
}

const SidebarSpace = styleLength('SidebarSpace', 'min-block-size')

const spacer = <M>(element: Html.H<M>['li'] | Html.H<M>['div'], index: number, height: number) =>
  element
    .key(`space:${index}`)
    .attrs({ 'aria-hidden': 'true', role: 'presentation' })
    .onMount(SidebarSpace({ width: height }))

const retainedKeys = (state: ListState) => {
  const groups = [state.groupMenu, state.projectOptions, state.projectRename?.target]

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

const indexList = <M>(list: List<M>, state: ListState) => {
  const keys: Array<string> = []
  const headings: Array<number> = []
  const groupAt: Array<number> = []
  const retained = retainedKeys(state)
  const keep: Array<number> = [0]

  const add = (key: string, group: number) => {
    if (retained.has(key)) {
      keep.push(keys.length)
    }

    keys.push(key)

    groupAt.push(group)
  }

  if (list.kind === 'flat') {
    for (const thread of list.threads) {
      add(`thread:${thread.id}`, 0)
    }
  } else {
    for (const [index, group] of list.groups.entries()) {
      headings.push(keys.length)

      add(`group:${group.key}`, index)

      for (const thread of group.threads) {
        add(`thread:${thread.id}`, index)
      }
    }
  }

  keep.push(keys.length - 1)

  return { keys, headings, groupAt, keep }
}

const visibleItems = (
  { keep, groupAt, headings }: ReturnType<typeof indexList>,
  items: ReadonlyArray<number>,
) => {
  const visible = new Set<number>()

  for (const index of [...items, ...keep]) {
    const group = groupAt[index]

    if (group === undefined) {
      continue
    }

    visible.add(index)

    if (headings[group] === index) {
      if (index > 0) {
        visible.add(index - 1)
      }

      if (index + 1 < groupAt.length) {
        visible.add(index + 1)
      }
    }
  }

  return [...visible].sort((a, b) => a - b)
}

export const sidebarList = <M>(
  h: Html.H<M>,
  list: List<M>,
  state: ListState,
  actions: ThreadRowActions<M>,
) => {
  const index = indexList(list, state)
  const { keys, headings, groupAt } = index
  const tree = list.kind === 'projects'

  return SidebarWindow(h, {
    key: list.kind,
    props: { keys, headings },
    view: (window) => {
      const visible = visibleItems(index, window.items)

      const rows = (
        threads: ReadonlyArray<ThreadSummary>,
        start: number,
        indices: ReadonlyArray<number>,
      ) => {
        const children: Array<View.Content<M, never>> = []
        let cursor = 0

        for (const position of indices) {
          const offset = position - start
          const thread = threads[offset]

          if (!thread) {
            continue
          }

          if (offset > cursor) {
            children.push(spacer(h.li, cursor, (offset - cursor) * window.row))
          }

          children.push(threadRow(h, thread, state, actions, tree, offset + 1, threads.length))

          cursor = offset + 1
        }

        if (cursor < threads.length) {
          children.push(spacer(h.li, cursor, (threads.length - cursor) * window.row))
        }

        return children
      }

      if (list.kind === 'flat') {
        return window.list(h.ul.attr('role', 'list')).children(rows(list.threads, 0, visible))
      }

      const sections: Array<View.Content<M, never>> = []
      let nextGroup = 0
      let nextRow = 0

      for (const [groupIndex, positions] of Map.groupBy(visible, (i) => groupAt[i])) {
        if (groupIndex === undefined) {
          continue
        }

        const group = list.groups[groupIndex]
        const start = headings[groupIndex]

        if (!group || start === undefined) {
          continue
        }

        if (groupIndex > nextGroup) {
          const height = (start - nextRow) * window.row + (groupIndex - nextGroup - 1) * window.gap

          sections.push(spacer(h.div, nextGroup, height))
        }

        sections.push(
          h.section
            .key(`group:${group.key}`)
            .class(tree ? 'project' : 'activity-group')
            .attr('data-sidebar-key', `group:${group.key}`)
            .children(
              group.heading(),
              group.threads.length > 0 &&
                h.ul.attr('role', 'list').children(rows(group.threads, start + 1, positions)),
            ),
        )

        nextGroup = groupIndex + 1

        nextRow = start + 1 + group.threads.length
      }

      return window.list(h.div.class(list.kind)).children(sections)
    },
  })
}
