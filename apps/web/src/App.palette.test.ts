import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { commandEntries } from './app-palette-commands.ts'
import { blankEditor, issued, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { FocusPalette } from './workspace/components/CommandPalette.ts'
import { CancelThreadRun } from './workspace/components/Composer.ts'
import { GetThreadDeletion } from './workspace/components/ThreadDeletion.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveShellLayout } from './workspace/shell-layout.ts'
import { CopyText, GetThreadLocation } from './workspace/thread-organization.ts'

const open: ThreadSummary = {
  id: ThreadId.make('open'),
  project: '/work/harness',
  projectName: 'harness',
  title: 'Fix the composer',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: 50,
}

const row = (id: string, title: string, extra: Partial<ThreadSummary>): ThreadSummary => ({
  ...open,
  id: ThreadId.make(id),
  title,
  ...extra,
})

const release = { id: 'release', name: 'Release' }

const notes = row('notes', 'Release notes', { lastActivityAt: 10 })

const others = [
  notes,
  row('audit', 'Audit the ação log', { lastActivityAt: 30 }),
  row('done', 'Ship the binary', {
    group: release,
    lastActivityAt: 20,
    lifecycle: { state: 'Completed', revision: 'a', at: 1 },
  }),
  row('later', 'Sign the build', {
    group: release,
    lastActivityAt: 40,
    lifecycle: { state: 'Snoozed', revision: 'b', at: 1 },
  }),
]

const field = HtmlLocator.role('combobox', { name: 'Search threads, projects and commands' })
const palette = HtmlLocator.role('dialog', { name: 'Command palette' })
const shortcut = { key: 'k', meta: true }

const opened = (extra: Partial<ThreadDetail & ThreadSummary> = {}) => {
  const listed = { ...open, ...extra }
  const shown = threadDetail(listed)

  return threadScene({ threads: [listed, ...others], preview: false })(shown)
    .expectMount(blankEditor)
    .fireDocument('keydown', shortcut)
    .mounted(FocusPalette)
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'main' })
    .keepPending('savedProjects')
}

const titles = (view: ReturnType<typeof opened>) =>
  view.all(HtmlLocator.role('option')).map(({ attrs }) => attrs?.['title'])

const highlighted = (view: ReturnType<typeof opened>) =>
  view.get(Locator.attr('aria-selected', 'true')).attrs?.['title']

test('starts with the latest active threads and then the commands of the open thread', () => {
  expect(titles(opened()).slice(0, 4)).toEqual([
    'Audit the ação log',
    'Release notes',
    'New chat',
    'New side chat',
  ])
})

test('finds completed and snoozed threads by their group and marks the text without accents', () => {
  const view = opened().type(field, 'release')

  expect(titles(view)).toEqual(['Release notes', 'Sign the build', 'Ship the binary'])

  view.type(field, 'LOG acao')

  expect(view.all(Locator.tag('mark')).map((mark) => Locator.textOf(mark))).toEqual(['ação', 'log'])
})

const story = (extra: Partial<ThreadDetail & ThreadSummary> = {}) => {
  const thread = { ...open, ...extra }

  return Story.start(AppNoDeps, { selected: open.id })
    .loaded('workspace', { threads: [thread, ...others], preview: false })
    .loaded('thread', threadDetail(thread))
    .send(AppMessage.ToggledPalette())
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'main' })
    .keepPending('savedProjects')
}

test('Enter runs the row for the text just typed when the key was pressed on older results', () => {
  const view = story()
    .send(AppMessage.EditedPaletteQuery({ query: 'notes' }))
    .send(AppMessage.EnteredPalette({ shown: { query: 'audit', key: 'thread:audit' } }))
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .expectExact(RememberThread.make({ id: ThreadId.make('notes') }))

  expect(view.model.palette).toBeNull()
})

test('Enter ignores a command that stopped applying after it was shown', () => {
  const view = story({ status: 'Running', runId: RunId.make('run') })
    .send(AppMessage.EditedPaletteQuery({ query: 'stop run' }))
    .loaded('thread', threadDetail(open))
    .send(AppMessage.EnteredPalette({ shown: { query: 'stop run', key: 'command:Stop run:open' } }))

  expect(view.model.palette?.query).toBe('stop run')
})

test('ignores Enter and Escape while an input method composes', () => {
  opened()
    .type(field, 'notes')
    .keydown(field, 'Enter', { composing: true })
    .expectIgnored()
    .keydown(field, 'Escape', { composing: true })
    .expectIgnored()
    .expect(field)
    .toHaveValue('notes')
})

test('Escape clears the text first and then closes', () => {
  opened()
    .type(field, 'notes')
    .keydown(field, 'Escape')
    .expect(field)
    .toHaveValue('')
    .keydown(field, 'Escape')
    .expect(palette)
    .toBeAbsent()
})

test('arrows wrap around the results and typing highlights the first one again', () => {
  const view = opened().type(field, 'release').keydown(field, 'ArrowUp')

  expect(highlighted(view)).toBe('Ship the binary')
  expect(highlighted(view.keydown(field, 'ArrowDown'))).toBe('Release notes')
  expect(highlighted(view.keydown(field, 'ArrowDown').type(field, 'the'))).toBe('Fix the composer')
})

const threadCommands = (view: ReturnType<typeof opened>) =>
  titles(view.type(field, 'thread')).filter((title) => title?.endsWith(' thread'))

test('offers only the commands that apply to the open thread', () => {
  const running = opened({ status: 'Running', runId: RunId.make('run') })
  const archived = opened({ archivedAt: 5 })

  const pinned = opened({
    pinnedAt: 3,
    lifecycle: { state: 'Completed', revision: 'c', at: 1 },
  })

  expect(threadCommands(running)).toEqual(['Pin thread', 'Rename thread', 'Delete thread'])

  expect(threadCommands(archived)).toEqual(['Rename thread', 'Unarchive thread', 'Delete thread'])

  expect(threadCommands(pinned)).toEqual([
    'Reopen thread',
    'Unpin thread',
    'Rename thread',
    'Archive thread',
    'Delete thread',
  ])
})

test('offers a refresh of the environments only in Desktop, also before any node exists', () => {
  const story = Story.start(AppNoDeps, { selected: open.id }).loaded('workspace', {
    threads: [open],
    preview: false,
  })

  const refreshes = (desktop: boolean) =>
    commandEntries({
      model: { ...story.model, desktop, environments: null },
      props: { selected: open.id },
      queries: story.queries,
    }).flatMap(({ title, message }) => (title === 'Refresh environments' ? [message] : []))

  expect(refreshes(false)).toEqual([])
  expect(refreshes(true)).toEqual([AppMessage.RefreshedEnvironments()])
})

test('offers no command that writes in the read-only preview', () => {
  const view = threadScene({ threads: [open], preview: true })(threadDetail(open))
    .expectMount(ChipEditor({ value: emptyMessage, readOnly: true, acceptsImages: false }))
    .fireDocument('keydown', shortcut)
    .mounted(FocusPalette)

  expect(titles(view)).toEqual([
    'Toggle environment panel',
    'Toggle sidebar',
    'Inbox',
    'Archived threads',
  ])
})

test('copies the branch that the palette loaded and asks before it deletes', () => {
  opened()
    .type(field, 'copy branch')
    .keydown(field, 'Enter')
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .expectExact(issued(CopyText.make({ text: 'main' })))

  opened()
    .type(field, 'delete')
    .keydown(field, 'Enter')
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .expectExact(issued(GetThreadDeletion.make({ id: open.id })))
    .expect(HtmlLocator.role('alertdialog', { name: 'Delete this thread?' }))
    .toExist()
})

test('rename reveals the row of a thread that the sidebar hides', () => {
  const { model } = story()
    .send(AppMessage.ToggledRail())
    .keepPending(SaveShellLayout)
    .send(AppMessage.SwitchedView({ view: 'Archived' }))
    .send(AppMessage.ToggledProject({ project: open.project }))
    .send(AppMessage.PickedPaletteEntry({ key: 'command:Rename thread:open' }))
    .resolve(HtmlCommand.WaitForPaint, undefined)

  expect([model.threadRename?.target, model.view, model.collapsed, model.rail.collapsed]).toEqual([
    open.id,
    'Threads',
    [],
    false,
  ])
})

test('Enter on a command of the previous thread runs nothing after Back opens another one', () => {
  const highlightedDelete = story()
    .send(AppMessage.EditedPaletteQuery({ query: 'delete' }))
    .send(AppMessage.SteppedPaletteEntry({ step: 1 }))

  const key = highlightedDelete.model.palette?.active ?? null

  const { model } = highlightedDelete
    .send(AppMessage.RestoredThreadFromHistory({ id: ThreadId.make('notes') }))
    .loaded('thread', threadDetail(notes))
    .send(AppMessage.EnteredPalette({ shown: { query: 'delete', key } }))

  expect([key === null, model.selected, model.palette?.query]).toEqual([false, notes.id, 'delete'])
})

test.each([
  ['Back', AppMessage.RestoredThreadFromHistory({ id: notes.id })],
  ['a thread step', AppMessage.SteppedThread({ step: 'Next' })],
  ['New chat', AppMessage.StartedChat({})],
])('%s wins over a picked entry that waits for the dialog to close', (_name, navigation) => {
  const view = story()
    .send(AppMessage.PickedPaletteEntry({ key: 'thread:audit' }))
    .keepPending(HtmlCommand.WaitForPaint)
    .send(navigation)

  expect(view.pending.map(({ command }) => command.name)).not.toContain('HtmlCommand.waitForPaint')
})

test('Stop run stops the side chat that has the focus and leaves its parent running', () => {
  const running = { status: 'Running', runId: RunId.make('run') } as const

  const side = {
    ...row('side', 'Ask beside', { coordinator: open.id, sideChat: { access: 'ReadOnly' } }),
    status: 'Running' as const,
  }

  const { model } = Story.start(AppNoDeps, { selected: open.id })
    .loaded('workspace', { threads: [{ ...open, status: 'Running' }, side], preview: false })
    .loaded('thread', { ...threadDetail(open), ...running })
    .send(AppMessage.PickedThread({ id: side.id }))
    .keepPending(RememberThread)
    .loaded('sideChat', { ...threadDetail(side), runId: RunId.make('side-run') })
    .send(AppMessage.ToggledPalette())
    .keepPending(GetThreadLocation)
    .keepPending('savedProjects')
    .send(AppMessage.EditedPaletteQuery({ query: 'stop run' }))
    .send(AppMessage.EnteredPalette({ shown: { query: '', key: null } }))
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .keepPending(CancelThreadRun)

  expect(Object.keys(model.stops)).toEqual(['side'])
})

test('offers no archive once the list shows a run that the open conversation has not received', () => {
  const { model } = story()
    .loaded('workspace', {
      threads: [{ ...open, status: 'Running', lastActivityAt: 90 }, ...others],
      preview: false,
    })
    .send(AppMessage.PickedPaletteEntry({ key: 'command:Archive thread:open' }))

  expect(model.palette).not.toBeNull()
})

test('ignores the branch lookup of an earlier opening on the same thread', () => {
  const reopened = Story.start(AppNoDeps, { selected: open.id })
    .loaded('workspace', { threads: [open], preview: false })
    .loaded('thread', threadDetail(open))
    .send(AppMessage.ToggledPalette())
    .keepPending(GetThreadLocation)
    .keepPending('savedProjects')
    .send(AppMessage.ToggledPalette())
    .send(AppMessage.ToggledPalette())
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'old' })

  expect(reopened.model.palette?.location).toBeNull()

  reopened.resolve(GetThreadLocation, { path: '/work/harness', branch: 'new' })

  expect(reopened.model.palette?.location?.place.branch).toBe('new')
})

test('a thread that joins the list while the palette is open takes its place by activity', () => {
  const back = row('back', 'Restore the archive', { lastActivityAt: 20 })
  const view = opened().loaded('workspace', { threads: [open, ...others, back], preview: false })

  expect(titles(view).slice(0, 3)).toEqual([
    'Audit the ação log',
    'Restore the archive',
    'Release notes',
  ])
})

test('marks a Greek title that ends in a final sigma', () => {
  const view = opened({ title: 'ΟΣ' }).type(field, 'ος')

  expect(view.all(Locator.tag('mark')).map((mark) => Locator.textOf(mark))).toEqual(['ΟΣ'])
})
