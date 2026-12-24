import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Array as Arr } from 'effect'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { styleLength } from '#components/StyleLength'

import { ThreadWindow } from './ThreadWindow.ts'

type Row<M> = (thread: ThreadSummary, position: number, count: number) => View.Content<M, never>

type Section<M> = {
  readonly key: string
  readonly element: Html.Element<M, never, Html.Events, HTMLElement, 'section'>
  readonly heading: () => View.Content<M, never>
  readonly threads: ReadonlyArray<ThreadSummary>
  readonly detailed?: (thread: ThreadSummary) => boolean
  readonly row: Row<M>
}

type Content<M> =
  | {
      readonly kind: 'sections'
      readonly element: Html.Element<M, never, Html.Events, HTMLDivElement, 'div'>
      readonly sections: ReadonlyArray<Section<M>>
    }
  | {
      readonly kind: 'flat'
      readonly element: Html.Element<M, never, Html.Events, HTMLUListElement, 'ul'>
      readonly threads: ReadonlyArray<ThreadSummary>
      readonly row: Row<M>
    }

type Listing<M> = Content<M> & {
  readonly key: string
  readonly surface: 'Sidebar' | 'Inbox'
  readonly retained?: ReadonlySet<string>
}

const ThreadSpace = styleLength('ThreadSpace', 'min-block-size')

const spacer = <M>(element: Html.H<M>['li'] | Html.H<M>['div'], index: number, height: number) =>
  element
    .key(`space:${index}`)
    .attrs({ 'aria-hidden': 'true', role: 'presentation' })
    .onMount(ThreadSpace({ width: height }))

const indexThreads = <M>(content: Content<M>, retained: ReadonlySet<string> | undefined) => {
  const keys: Array<string> = []
  const headings: Array<number> = []
  const detailed: Array<number> = []
  const sectionAt: Array<number> = []
  const keep: Array<number> = [0]

  const add = (key: string, section: number) => {
    if (retained?.has(key)) {
      keep.push(keys.length)
    }

    keys.push(key)

    sectionAt.push(section)
  }

  if (content.kind === 'flat') {
    for (const thread of content.threads) {
      add(`thread:${thread.id}`, 0)
    }
  } else {
    for (const [index, section] of content.sections.entries()) {
      headings.push(keys.length)

      add(`group:${section.key}`, index)

      for (const thread of section.threads) {
        if (section.detailed?.(thread)) {
          detailed.push(keys.length)
        }

        add(`thread:${thread.id}`, index)
      }
    }
  }

  keep.push(keys.length - 1)

  return { keys, headings, detailed, sectionAt, keep }
}

const visibleItems = (
  { keep, sectionAt, headings }: ReturnType<typeof indexThreads>,
  items: ReadonlyArray<number>,
) => {
  const visible = new Set<number>()

  for (const index of [...items, ...keep]) {
    const section = sectionAt[index]

    if (section === undefined) {
      continue
    }

    visible.add(index)

    if (headings[section] === index) {
      if (index > 0) {
        visible.add(index - 1)
      }

      if (index + 1 < sectionAt.length) {
        visible.add(index + 1)
      }
    }
  }

  return [...visible].sort((a, b) => a - b)
}

const countWithin = (positions: ReadonlyArray<number>, from: number, to: number) =>
  Arr.countBy(positions, (position) => position >= from && position < to)

export const threadSections = <M>(h: Html.H<M>, listing: Listing<M>) => {
  const index = indexThreads(listing, listing.retained)
  const { keys, headings, detailed, sectionAt } = index

  return ThreadWindow(h, {
    key: listing.key,
    props: { surface: listing.surface, keys, headings, detailed },
    view: (window) => {
      const visible = visibleItems(index, window.items)

      const extent = (from: number, to: number) =>
        (to - from) * window.row +
        countWithin(headings, from, to) * (window.heading - window.row) +
        countWithin(detailed, from, to) * window.detail

      const rows = (
        threads: ReadonlyArray<ThreadSummary>,
        start: number,
        indices: ReadonlyArray<number>,
        row: Row<M>,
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
            children.push(spacer(h.li, cursor, extent(start + cursor, position)))
          }

          children.push(row(thread, offset + 1, threads.length))

          cursor = offset + 1
        }

        if (cursor < threads.length) {
          children.push(spacer(h.li, cursor, extent(start + cursor, start + threads.length)))
        }

        return children
      }

      if (listing.kind === 'flat') {
        return window.list(listing.element).children(rows(listing.threads, 0, visible, listing.row))
      }

      const sections: Array<View.Content<M, never>> = []
      let nextSection = 0
      let nextRow = 0

      for (const [sectionIndex, positions] of Map.groupBy(visible, (i) => sectionAt[i])) {
        if (sectionIndex === undefined) {
          continue
        }

        const section = listing.sections[sectionIndex]
        const start = headings[sectionIndex]

        if (!section || start === undefined) {
          continue
        }

        if (sectionIndex > nextSection) {
          const height = extent(nextRow, start) + (sectionIndex - nextSection - 1) * window.gap

          sections.push(spacer(h.div, nextSection, height))
        }

        sections.push(
          section.element
            .key(`group:${section.key}`)
            .attr('data-window-key', `group:${section.key}`)
            .children(
              section.heading(),
              section.threads.length > 0 &&
                h.ul
                  .attr('role', 'list')
                  .children(rows(section.threads, start + 1, positions, section.row)),
            ),
        )

        nextSection = sectionIndex + 1

        nextRow = start + 1 + section.threads.length
      }

      return window.list(listing.element).children(sections)
    },
  })
}
