import { ThreadId } from '@harness/contracts/ids'
import type { PlacementSide } from '@harness/contracts/thread-placement'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount } from 'effect/ui'

import { isElement, referenceTransfer } from '../reference-drag.ts'
import { SidebarSelection, selectableThread } from '../sidebar-selection.ts'

const transferType = 'application/x-harness-sidebar-threads'
const rowSelector = '[data-drag-thread][draggable="true"]'

const Row = Schema.Struct({
  id: ThreadId,
  project: Schema.String,
  group: Schema.NullOr(Schema.String),
  pinned: Schema.Boolean,
})

const DragArgs = Schema.Struct({
  rows: Schema.Array(Row),
  selection: Schema.NullOr(SidebarSelection),
})

type Rows = ReadonlyMap<string, typeof Row.Type>

type Source = Omit<SidebarSelection, 'anchor'>

type Destination = {
  readonly group?: string | null
  readonly place?: { readonly anchor: ThreadId; readonly side: PlacementSide }
}

export type SidebarDrop = Source & Destination

type Gesture = { readonly source: Source; readonly rows: Rows }

const indexRows = ({ rows }: typeof DragArgs.Type): Rows =>
  new Map(rows.map((row) => [row.id, row]))

const sameProject = ({ expectedMemberships, project }: Source, rows: Rows) =>
  expectedMemberships.every(({ thread }) => rows.get(thread)?.project === project)

const dragSource = (
  row: typeof Row.Type,
  selection: SidebarSelection | null,
  rows: Rows,
): Source | undefined => {
  const { project, id, group } = row

  if (!selection?.expectedMemberships.some(({ thread }) => thread === id)) {
    return { project, expectedMemberships: [{ thread: id, group }] }
  }

  if (selection.project !== project || !sameProject(selection, rows)) {
    return undefined
  }

  return { project, expectedMemberships: selection.expectedMemberships }
}

const destination = (element: HTMLElement, rows: Rows) => {
  const thread = element.dataset['dragThread']

  if (thread !== undefined) {
    return rows.get(thread)
  }

  const project = element.dataset['dropProject']
  const group = element.dataset['dropGroup'] ?? null

  return project && group !== '' ? { project, group } : undefined
}

const threadDestination = (
  { id, group, pinned }: typeof Row.Type,
  { source, rows }: Gesture,
  side: PlacementSide,
): Destination | undefined => {
  const threads = source.expectedMemberships.map(({ thread }) => thread)

  if (threads.includes(id)) {
    return undefined
  }

  if (threads.every((thread) => rows.get(thread)?.pinned === pinned)) {
    return { place: { anchor: id, side }, ...(!pinned && { group }) }
  }

  return group === null ? undefined : { group }
}

const sideAt = (element: Element, pointer: number): PlacementSide => {
  const { top, height } = element.getBoundingClientRect()

  return pointer < top + height / 2 ? 'Above' : 'Below'
}

const changesThreads = ({ expectedMemberships }: Source, { place, group }: Destination) =>
  place !== undefined || expectedMemberships.some((member) => member.group !== group)

const dropTarget = (
  root: HTMLElement,
  target: EventTarget | null,
  pointer: number,
  gesture: Gesture,
) => {
  const { rows, source } = gesture

  const element = isElement(target)
    ? target.closest<HTMLElement>(`[data-drop-project], ${rowSelector}`)
    : null

  if (!element || !root.contains(element)) {
    return undefined
  }

  const to = destination(element, rows)

  if (to?.project !== source.project) {
    return undefined
  }

  const next =
    'id' in to ? threadDestination(to, gesture, sideAt(element, pointer)) : { group: to.group }

  return next && changesThreads(source, next) ? { element, pointer, to: next } : undefined
}

const carriesThreads = (transfer: DataTransfer | null) =>
  transfer?.types.includes(transferType) === true &&
  transfer.types.every((type) => type === transferType || type === referenceTransfer)

type Target = ReturnType<typeof dropTarget>

const sameDestination = (a: Destination | undefined, b: Destination | undefined) =>
  a?.group === b?.group && a?.place?.side === b?.place?.side

const sameTarget = (a: Target, b: Target) =>
  a?.element === b?.element && sameDestination(a?.to, b?.to)

const dropLook = ({ place, group }: Destination) => {
  if (place) {
    return place.side === 'Above' ? 'above' : 'below'
  }

  return group === null ? 'remove' : 'move'
}

const attachDrag = (
  root: HTMLElement,
  initial: typeof DragArgs.Type,
  submit: (drop: SidebarDrop) => void,
) => {
  let args = initial
  let active: Gesture | undefined
  let hovered: Target
  const listening = new AbortController()
  const { signal } = listening
  const document = root.ownerDocument

  const highlight = (next?: Target) => {
    if (sameTarget(next, hovered)) {
      return
    }

    hovered?.element.removeAttribute('data-sidebar-drop')

    hovered = next

    if (next) {
      next.element.dataset['sidebarDrop'] = dropLook(next.to)
    }
  }

  const clear = () => {
    if (!active) {
      return
    }

    active = undefined

    highlight()

    for (const row of root.querySelectorAll('[data-sidebar-dragging]')) {
      row.removeAttribute('data-sidebar-dragging')
    }
  }

  const receive = (next: typeof DragArgs.Type) => {
    args = next

    if (!active) {
      return
    }

    const rows = indexRows(next)

    if (!sameProject(active.source, rows)) {
      clear()

      return
    }

    active = { source: active.source, rows }

    if (
      hovered &&
      !sameTarget(dropTarget(root, hovered.element, hovered.pointer, active), hovered)
    ) {
      highlight()
    }
  }

  const start = (event: DragEvent) => {
    clear()

    const { target, dataTransfer } = event

    if (!isElement(target) || !target.matches(rowSelector) || dataTransfer?.types.length !== 0) {
      return
    }

    const rows = indexRows(args)
    const row = rows.get(target.getAttribute('data-drag-thread') ?? '')
    const source = row && dragSource(row, args.selection, rows)

    if (!source) {
      event.preventDefault()

      return
    }

    active = { source, rows }

    dataTransfer.effectAllowed = 'move'

    dataTransfer.setData(transferType, 'move')

    const ids = new Set<string>(source.expectedMemberships.map(({ thread }) => thread))

    for (const button of root.querySelectorAll<HTMLElement>(rowSelector)) {
      button.toggleAttribute('data-sidebar-dragging', ids.has(button.dataset['dragThread'] ?? ''))
    }
  }

  const handle = (event: DragEvent) => {
    if (!active) {
      return
    }

    const { source } = active
    const { dataTransfer } = event
    const dropping = event.type === 'drop'

    const current = carriesThreads(dataTransfer)
      ? dropTarget(root, event.target, event.clientY, active)
      : undefined

    const target = dropping && !sameTarget(current, hovered) ? undefined : current

    if (dropping) {
      clear()
    } else {
      highlight(target)
    }

    if (!target || !dataTransfer) {
      return
    }

    event.preventDefault()

    dataTransfer.dropEffect = 'move'

    if (dropping) {
      submit({ ...source, ...target.to })
    }
  }

  const leave = ({ target, relatedTarget }: DragEvent) => {
    if (
      isElement(target) &&
      hovered?.element.contains(target) &&
      !(isElement(relatedTarget) && hovered.element.contains(relatedTarget))
    ) {
      highlight()
    }
  }

  const cancel = (event: KeyboardEvent) => {
    if (active && event.key === 'Escape') {
      event.preventDefault()

      event.stopPropagation()

      clear()
    }
  }

  root.addEventListener('dragstart', start, { signal })

  document.addEventListener('dragenter', handle, { signal })

  document.addEventListener('dragover', handle, { signal })

  document.addEventListener('dragleave', leave, { signal })

  document.addEventListener('drop', handle, { signal })

  document.addEventListener('dragend', clear, { signal })

  document.addEventListener('keydown', cancel, { capture: true, signal })

  return {
    receive,
    detach: () => {
      listening.abort()

      clear()
    },
  }
}

const SidebarDrag = Mount.makeStream(
  'SidebarDrag',
  { args: DragArgs },
  (root: HTMLElement, initial, changes) =>
    typeof DragEvent === 'undefined'
      ? Stream.empty
      : Stream.callback<SidebarDrop>((queue) =>
          Effect.gen(function* () {
            const drag = attachDrag(root, initial, (drop) => Queue.offerUnsafe(queue, drop))

            yield* Effect.addFinalizer(() => Effect.sync(drag.detach))

            yield* Stream.runForEach(changes, (next) => Effect.sync(() => drag.receive(next))).pipe(
              Effect.forkScoped,
            )
          }),
        ),
)

export const sidebarDrag = <M>(
  threads: ReadonlyArray<ThreadSummary>,
  selection: SidebarSelection | null,
  onDrop: (drop: SidebarDrop) => M,
) =>
  SidebarDrag({
    rows: threads
      .values()
      .filter(selectableThread)
      .map(({ id, project, group, pinnedAt }) => ({
        id,
        project,
        group: group?.id ?? null,
        pinned: pinnedAt !== undefined,
      }))
      .toArray(),
    selection,
  }).pipe(Mount.map(onDrop))
