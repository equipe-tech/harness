import type { DesktopNodeState } from '@harness/contracts/desktop-nodes'
import { EnvironmentId } from '@harness/contracts/ids'
import type { NewChat } from '@harness/contracts/workspace-rpc'
import { Effect, Fiber, Schema, Stream } from 'effect'
import type { Renderer } from 'effect/ui'
import { BrowserHost } from 'effect/ui/html'

import type { AppEvents } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { App } from './App.ts'
import { desktopDrafts } from './desktop-drafts.ts'
import { loadPreferences } from './settings/preferences.ts'
import { pageInView } from './settings/system-notifications.ts'
import { windowActions, windowSnapshot } from './settings/window-settings.ts'
import type { EnvironmentDirectory } from './workspace/environment-directory.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { loadGroupDrafts, loadNewChatDraft, loadSavedDrafts } from './workspace/saved-drafts.ts'
import { loadRoomDrafts } from './workspace/saved-room-drafts.ts'
import type { desktopNodes } from './workspace/services/DesktopConnection.ts'
import { EnvironmentProjection } from './workspace/services/EnvironmentProjection.ts'
import type { WatchedWorkspace } from './workspace/services/WorkspaceClient.ts'
import { loadShellLayout } from './workspace/shell-layout.ts'
import { ThreadHistory } from './workspace/thread-history.ts'
import { threadOfUrl } from './workspace/thread-history.ts'

type Nodes = NonNullable<ReturnType<typeof desktopNodes>>

type Event = typeof AppEvents.Type

type WindowEvent = Extract<Event, { _tag: keyof typeof windowActions }>

const windowEvent = (event: Event): event is WindowEvent => event._tag in windowActions

type Choice = Extract<Event, { _tag: 'ChoseEnvironment' }>

type Entry = EnvironmentDirectory['entries'][number]

type Root = Renderer.Root<AppModel, typeof AppMessage.Type>

type Editor = {
  readonly element: HTMLElement
  readonly root: Root
}

const local = 'local'
const nodeId = Schema.is(EnvironmentId)

const initial = (id: string): Entry => ({
  id,
  name: id === local ? 'Local' : `Node ${id.slice(0, 8)}`,
  state: id === local ? 'Online' : 'Connecting',
  threads: [],
  projects: [],
  stale: false,
})

const restored = Effect.all({
  initialDrafts: loadSavedDrafts,
  initialRoomDrafts: loadRoomDrafts,
  initialNewChatDraft: loadNewChatDraft,
  initialGroupDrafts: loadGroupDrafts,
  initialLayout: loadShellLayout,
})

export const mountDesktop = (container: HTMLElement, nodes: Nodes, signal: AbortSignal) => {
  const drafts = desktopDrafts()
  const entries = new Map<string, Entry>([[local, initial(local)]])
  const editors = new Map<string, Editor>()
  const scopes = new Map<EnvironmentId, Fiber.Fiber<never>>()
  const removed = new Set<EnvironmentId>()
  const verified = new Set<string>()
  const live = new Set<string>()
  const preparing = new Map<string, NonNullable<EnvironmentDirectory['preparing']>>()
  let active = local
  let choice = 0
  let refresh = 0

  const directory = (id: string): EnvironmentDirectory | null =>
    entries.size > 1
      ? {
          active: id,
          entries: Array.from(entries.values()),
          preparing: preparing.get(id) ?? null,
        }
      : null

  const update = (id: string) => {
    const parked = id !== active

    editors.get(id)?.root.send(
      AppMessage.ReceivedEnvironments({
        directory: directory(id),
        parked,
        focused: !parked && pageInView(),
      }),
    )
  }

  const state = ({ id, state, reason }: DesktopNodeState) => {
    const entry = entries.get(id)

    if (!entry) {
      return
    }

    const fresh = state === 'Online'

    if (fresh) {
      live.add(id)
    } else {
      live.delete(id)
    }

    const { reason: _, ...previous } = entry

    entries.set(id, {
      ...previous,
      state: fresh && entry.stale ? 'Reconnecting' : state,
      ...(reason && { reason }),
      stale: (!fresh && verified.has(id)) || entry.stale,
    })

    update(id)

    if (active !== id) {
      update(active)
    }
  }

  const projection = (id: string) => ({
    remote: nodeId(id) ? id : undefined,
    workspace: ({ threads, reconnecting }: typeof WatchedWorkspace.Type) => {
      const entry = entries.get(id)

      if (!entry || (reconnecting && entry.state !== 'Online') || (id !== local && !live.has(id))) {
        return
      }

      verified.add(id)

      const state = reconnecting ? 'Reconnecting' : 'Online'
      const { reason: _, ...previous } = entry

      entries.set(id, { ...previous, state, threads, stale: Boolean(reconnecting) })

      if (entry.state !== state) {
        update(id)
      }

      if (active !== id) {
        update(active)
      }
    },
    projects: ({ host, projects }: NewChat) => {
      const entry = entries.get(id)

      if (!entry || entry.state !== 'Online' || (entries.size === 1 && id === local)) {
        return
      }

      const name = id === local ? 'Local' : `${host} · ${id.slice(0, 8)}`

      entries.set(id, { ...entry, name, projects })

      if (active !== id || name !== entry.name) {
        update(active)
      }
    },
  })

  const choose = ({ id, project, thread, newChat }: Choice) => {
    const editor = editors.get(id)

    if (!editor || !entries.has(id)) {
      return
    }

    choice += 1

    if (active !== id) {
      const previous = active

      active = id

      update(previous)

      if (nodeId(previous) && removed.has(previous)) {
        void retire(previous)
      }

      container.replaceChildren(editor.element)

      update(id)
    }

    if (thread) {
      editor.root.send(AppMessage.PickedThread({ id: thread }))
    } else if (newChat) {
      editor.root.send(AppMessage.StartedChat(project ? { project } : {}))
    }
  }

  const target = (id: string, repository: string) => {
    const editor = editors.get(id)
    const before = editor?.root.model()
    const [owner, name, extra] = repository.split('/')

    return active === id && editor && before && nodeId(id) && owner && name && extra === undefined
      ? { id, owner, name, editor, before }
      : undefined
  }

  const prepare = async (source: string, repository: string) => {
    const selected = target(source, repository)

    if (!selected) {
      return
    }

    const { id, owner, name, editor, before } = selected
    const request = { repository }
    const navigation = choice

    preparing.set(id, request)

    update(id)

    const reply = await nodes.prepare(id, owner, name)

    if (signal.aborted || preparing.get(id) !== request) {
      return
    }

    if ('reason' in reply) {
      preparing.set(id, { repository, reason: reply.reason })

      update(id)

      return
    }

    preparing.delete(id)

    update(id)

    editor.root.send(AppMessage.RefreshedProjects())

    const current = editor.root.model()

    if (
      navigation === choice &&
      current?.manualNavigation === before.manualNavigation &&
      current.newChatRevision === before.newChatRevision &&
      current.drafts === before.drafts
    ) {
      editor.root.send(AppMessage.StartedChat({ project: reply.project }))
    }
  }

  const connect = (id: string) => {
    if (nodeId(id) && entries.has(id) && !removed.has(id)) {
      void nodes.connect(id)
    }
  }

  const forwardSettings = (event: WindowEvent) => {
    if (event._tag !== 'ReceivedWindowSettings') {
      editors.get(local)?.root.send(event)

      return
    }

    for (const [key, target] of editors) {
      if (key !== local) {
        target.root.send(event)
      }
    }
  }

  const editorOf = (id: string) => (signal.aborted ? undefined : editors.get(id))

  const receive = (id: string, event: Event) => {
    const editor = editorOf(id)

    if (!editor) {
      return
    }

    if (windowEvent(event)) {
      return forwardSettings(event)
    }

    switch (event._tag) {
      case 'FlushedDrafts':
        drafts.settled(editor.root, event.saved)

        break
      case 'ChoseEnvironment':
        choose(event)

        break
      case 'ConnectedEnvironment':
        connect(event.id)

        break
      case 'ChangedDestination':
        choice += 1

        break
      case 'RefreshedEnvironments':
        void discover()

        break
      case 'PreparedRepository':
        void prepare(id, event.repository)

        break
      case 'DismissedPreparation':
        preparing.delete(id)

        update(id)
    }
  }

  const localDisplay = () => editors.get(local)?.root.model()

  const mountRoot = Effect.fnUntraced(function* (id: string) {
    const element = document.createElement('div')
    const parked = id !== active
    const directoryAtMount = directory(id)
    const display = localDisplay()

    if (!parked) {
      container.replaceChildren(element)
    }

    const initialPreferences = display?.preferences ?? (yield* loadPreferences)

    const root = yield* BrowserHost.mountEffect(
      App,
      {
        initialPreferences,
        desktop: true,
        ...(yield* restored),
        selected: parked ? null : threadOfUrl(location.href),
        initialFocus: !parked && pageInView(),
        ...(display && { initialBackground: display.backgroundImage }),
        ...(directoryAtMount && { directory: directoryAtMount }),
        parked,
      },
      element,
      { head: id === local, onEmit: (event) => receive(id, event) },
    )

    const owner = localDisplay()

    if (owner) {
      root.send(AppMessage.ReceivedWindowSettings(windowSnapshot(owner)))
    }

    drafts.register(root)

    editors.set(id, { element, root })

    return root
  })

  const mount = (id: string) =>
    mountRoot(id).pipe(Effect.provideService(EnvironmentProjection, projection(id)))

  const open = (id: EnvironmentId) =>
    mount(id).pipe(
      Effect.andThen(() =>
        Effect.sync(() => {
          if (entries.has(id) && !removed.has(id)) {
            update(active)

            void nodes.connect(id)
          }
        }),
      ),
      Effect.andThen(Effect.never),
      Effect.provideService(ThreadHistory, Stream.never),
      Effect.provide([nodes.connection(id), RememberThread.toLayer(() => Effect.void)]),
    )

  let start: (id: EnvironmentId) => void

  const retire = async (id: EnvironmentId) => {
    const editor = editors.get(id)
    const scope = scopes.get(id)

    if (editor && !(await drafts.save(editor.root))) {
      return
    }

    if (!removed.has(id) || active === id || scopes.get(id) !== scope) {
      return
    }

    if (editor) {
      drafts.unregister(editor.root)
    }

    editors.delete(id)

    entries.delete(id)

    verified.delete(id)

    live.delete(id)

    removed.delete(id)

    scopes.delete(id)

    if (scope) {
      await Effect.runPromise(Fiber.interrupt(scope))
    }

    update(active)
  }

  const removeMissing = (ids: ReadonlyArray<EnvironmentId>) => {
    for (const id of entries.keys()) {
      if (nodeId(id) && !ids.includes(id)) {
        removed.add(id)

        nodes.disconnect(id)

        preparing.delete(id)

        state({ id, state: 'Unavailable', reason: 'NotFound' })

        if (id !== active) {
          void retire(id)
        }
      }
    }
  }

  const discover = async () => {
    const request = ++refresh

    const ids = await nodes.list().catch(() => undefined)

    if (!ids || request !== refresh || signal.aborted) {
      return
    }

    removeMissing(ids)

    for (const id of ids) {
      removed.delete(id)

      if (!entries.has(id)) {
        entries.set(id, initial(id))
      }

      if (!scopes.has(id)) {
        start(id)
      } else {
        void nodes.connect(id)
      }
    }

    update(active)
  }

  return Effect.gen(function* () {
    const scope = yield* Effect.scope
    const context = yield* Effect.context<Effect.Services<ReturnType<typeof open>>>()
    const root = yield* mount(local)
    const unsubscribe = nodes.subscribe(state)

    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe))

    drafts.listen(signal)

    start = (id) => {
      const scopeFiber = open(id).pipe(
        Effect.provideContext(context),
        Effect.scoped,
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.runSync,
      )

      scopes.set(id, scopeFiber)
    }

    void discover()

    return root
  })
}
