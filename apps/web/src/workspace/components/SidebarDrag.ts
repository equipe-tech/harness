import { ThreadId } from '@harness/contracts/ids'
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
})

const DragArgs = Schema.Struct({
  rows: Schema.Array(Row),
  selection: Schema.NullOr(SidebarSelection),
})

type Rows = ReadonlyMap<string, typeof Row.Type>

type Source = Omit<SidebarSelection, 'anchor'>

export type SidebarDrop = Source & { readonly group: string | null }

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
    const member = rows.get(thread)

    return member?.group ? member : undefined
  }

  const project = element.dataset['dropProject']
  const group = element.dataset['dropGroup'] ?? null

  return project && group !== '' ? { project, group } : undefined
}

const dropTarget = (root: HTMLElement, target: EventTarget | null, { rows, source }: Gesture) => {
  const element = isElement(target)
    ? target.closest<HTMLElement>(`[data-drop-project], ${rowSelector}`)
    : null

  if (!element || !root.contains(element)) {
    return undefined
  }

  const to = destination(element, rows)

  if (
    to?.project !== source.project ||
    source.expectedMemberships.every(({ group }) => group === to.group)
  ) {
    return undefined
  }

  return { element, group: to.group }
}

const carriesThreads = (transfer: DataTransfer | null) =>
  transfer?.types.includes(transferType) === true &&
  transfer.types.every((type) => type === transferType || type === referenceTransfer)

type Target = ReturnType<typeof dropTarget>

const sameTarget = (a: Target, b: Target) => a?.element === b?.element && a?.group === b?.group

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
      next.element.dataset['sidebarDrop'] = next.group === null ? 'remove' : 'move'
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

    if (hovered && dropTarget(root, hovered.element, active)?.group !== hovered.group) {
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
      ? dropTarget(root, event.target, active)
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
      submit({ ...source, group: target.group })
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
    Stream.callback<SidebarDrop>((queue) =>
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
      .map(({ id, project, group }) => ({ id, project, group: group?.id ?? null }))
      .toArray(),
    selection,
  }).pipe(Mount.map(onDrop))
