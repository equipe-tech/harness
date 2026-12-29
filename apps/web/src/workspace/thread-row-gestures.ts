import type { ThreadId } from '@harness/contracts/ids'
import { Stream } from 'effect'

import { isElement } from './reference-drag.ts'

type SidebarGesture = 'Pressed' | 'Typed' | 'Scrolled'

const modifiers = new Set(['Shift', 'Control', 'Alt', 'Meta'])

export const threadRowId = (id: ThreadId) => `thread-row-${id}`

const rowOf = (id: ThreadId) => document.getElementById(threadRowId(id))

export const clipsTitle = (id: ThreadId) => {
  const title = typeof document === 'undefined' ? null : rowOf(id)?.querySelector('.thread-title')

  return title ? title.scrollWidth > title.clientWidth : false
}

const heard = <E extends Event>(type: string, matches: (event: E) => boolean = () => true) =>
  Stream.suspend(() =>
    typeof document === 'undefined'
      ? Stream.empty
      : Stream.fromEventListener<E>(document, type, { capture: true, passive: true }),
  ).pipe(Stream.filter(matches))

const scrollsSidebar = ({ target }: Event) =>
  isElement(target) && target.closest('#workspace-sidebar') !== null

export const sidebarGestures: Stream.Stream<SidebarGesture> = Stream.mergeAll(
  [
    Stream.map(heard('pointerdown'), () => 'Pressed' as const),
    Stream.map(
      heard<KeyboardEvent>('keydown', ({ key }) => !modifiers.has(key)),
      () => 'Typed' as const,
    ),
    Stream.map(heard('scroll', scrollsSidebar), () => 'Scrolled' as const),
  ],
  { concurrency: 'unbounded' },
)

export const leavesOf = (id: ThreadId) =>
  heard('pointerover', ({ target }) => isElement(target) && !rowOf(id)?.contains(target))

export const pointerMoves = heard('pointermove')
