import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'
import type { Steps } from 'effect/ui/testing'

import { threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { SavePreferences } from './settings/preferences.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import type { FieldChange } from './workspace/components/ChipEditor.ts'
import { CancelThreadRun, SendThreadInput } from './workspace/components/Composer.ts'
import { ArchiveThread } from './workspace/components/ThreadArchive.ts'
import { Trigger } from './workspace/composer-trigger.ts'
import { ChipTarget, emptyMessage } from './workspace/message-draft.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('thread-drawer')
const runId = RunId.make('run-drawer')

const thread: ThreadDetail = {
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Drawer',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}

const workspace: Workspace = {
  threads: [
    {
      id,
      project: thread.project,
      projectName: thread.projectName,
      title: thread.title,
      provider: thread.provider,
      status: thread.status,
      lastActivityAt: thread.lastActivityAt,
    },
  ],
  preview: false,
}

const scene = threadScene(workspace)

const draftText = (text: string, caret = text.length) => ({
  message: { text, mentions: [] },
  caret: { start: caret, end: caret },
})

const edited = (text: string, caret = text.length): FieldChange => ({
  _tag: 'Edited',
  ...draftText(text, caret),
})

const typedDraft = (text: string) => AppMessage.EditedDraft({ id, ...draftText(text) })

const moved = (caret: number): FieldChange => ({
  _tag: 'Moved',
  caret: { start: caret, end: caret },
})

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const commands = HtmlLocator.role('listbox', { name: 'Commands' })
const rows = HtmlLocator.role('option')
const active = Locator.and(rows, Locator.attr('aria-selected', 'true'))
const row = (name: string) => Locator.inside(rows, Locator.text(name, { exact: true }))

const emptied = ChipEditor({
  value: emptyMessage,
  readOnly: false,
  acceptsImages: false,
  autofocus: true,
})

test('opens Commands on a slash, moves with the arrows, and runs the active row on Enter', () => {
  const view = scene({ ...thread, status: 'Running', runId })
    .mounted(ChipEditor, edited('/'))
    .loaded('skills', [])
    .expect(rows)
    .toHaveCount(2)
    .expect(active)
    .toHaveText(/^\/stop/)
    .keydown(draft, 'ArrowDown')

  expect(view.defaultPrevented).toBe(true)

  view
    .expect(active)
    .toHaveText(/^\/new/)
    .keydown(draft, 'ArrowDown')
    .expect(active)
    .toHaveText(/^\/stop/)
    .keydown(draft, 'ArrowUp')
    .expect(active)
    .toHaveText(/^\/new/)
    .keydown(draft, 'ArrowUp')
    .keydown(draft, 'Enter', { composing: true })
    .expectIgnored()
    .keydown(draft, 'Enter')
    .expectExact(CancelThreadRun)

  expect(view.pending.at(-1)?.command.args).toEqual({ id, runId })

  view.expectMount(emptied).expect(commands).toBeAbsent()
})

test('filters the rows, shows one line when nothing matches, and sends that text on Enter', () => {
  const view = scene(thread)
    .mounted(ChipEditor, edited('Then /AR'))
    .loaded('skills', [])
    .expect(rows)
    .toHaveCount(1)
    .expect(active)
    .toHaveText(/^\/archive/)
    .expect(draft)
    .toHaveAttribute('aria-controls')
    .mounted(ChipEditor, edited('Then /depl'))
    .expect(commands)
    .toBeAbsent()
    .expect(draft)
    .toHaveAttribute('aria-controls', false)
    .expect(Locator.text('No matching command or skill'))
    .toExist()
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(view.pending.at(-1)?.command.args).toMatchObject({ id, text: 'Then /depl' })
})

test('runs the active row on Tab and any row on a click that keeps the focus in the field', () => {
  const tabbed = scene(thread)
    .mounted(ChipEditor, edited('Fix it /'))
    .loaded('skills', [])
    .keydown(draft, 'ArrowDown')
    .keydown(draft, 'Tab')
    .expectExact(ArchiveThread)

  expect(tabbed.pending.at(-1)?.command.args).toEqual({ id })

  const clicked = scene({ ...thread, status: 'Running', runId })
    .mounted(ChipEditor, edited('/'))
    .loaded('skills', [])
    .fire(row('/new'), 'mousedown')

  expect(clicked.defaultPrevented).toBe(true)

  clicked
    .expect(active)
    .toHaveText(/^\/new/)
    .fire(row('/stop'), 'click')
    .expectExact(CancelThreadRun)
})

test('stays closed inside a word, and closes on Escape until the caret leaves the word', () => {
  const view = scene(thread)
    .mounted(ChipEditor, edited('and/'))
    .expect(commands)
    .toBeAbsent()
    .mounted(ChipEditor, edited('Fix /mo'))
    .loaded('skills', [])
    .expect(commands)
    .toExist()
    .keydown(draft, 'Escape')

  expect(view.defaultPrevented).toBe(true)

  view
    .expect(commands)
    .toBeAbsent()
    .mounted(ChipEditor, edited('Fix /mod'))
    .expect(commands)
    .toBeAbsent()
    .mounted(ChipEditor, moved(2))
    .mounted(ChipEditor, moved(8))
    .expect(commands)
    .toExist()
    .mounted(ChipEditor, moved(3))
    .expect(commands)
    .toBeAbsent()
})

test('opens the model menu of the thread and removes the typed command', () => {
  const story = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', thread)
    .send(typedDraft('Use /mo'))
    .loaded('skills', [])
    .send(AppMessage.RanCommand({ id, name: 'model' }))

  expect([story.model.modelMenu, story.model.drafts[id]?.message.text]).toEqual([id, 'Use '])
})

const quoteDraft = 'apps/web/src/quotes/quote-draft.ts'
const quoteLabel = `@${quoteDraft}`

const archiveChoice = AppMessage.RanCommand({ id, name: 'archive' })
const archiveTrigger = Trigger.Open({ character: '/', start: 0, query: 'a', active: null })

const archiveDrawer = () =>
  Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', thread)
    .send(typedDraft('/a'))
    .loaded('skills', [])

test('rejects the previous archive choice and highlight when another character removes the row', () => {
  const story = archiveDrawer()
    .send(typedDraft('/ax'))
    .send(AppMessage.HighlightedDrawerRow({ id, row: 'archive', trigger: archiveTrigger }))
    .send(archiveChoice)
    .send(AppMessage.RanCommand({ id, name: 'archive', clicked: true }))
    .expectNone()

  expect(story.model.drafts[id]).toMatchObject({
    message: { text: '/ax', mentions: [] },
    trigger: { _tag: 'Open', character: '/', query: 'ax', active: null },
  })
})

test('rejects stale highlights, dismissals and keyboard choices after navigation', () => {
  const trigger = Trigger.Open({ character: '/', start: 0, query: '', active: null })

  const story = archiveDrawer()
    .send(typedDraft('/'))
    .send(AppMessage.HighlightedDrawerRow({ id, row: 'archive', trigger: archiveTrigger }))
    .send(AppMessage.ClosedDrawer({ id, trigger: archiveTrigger }))

  expect(story.model.drafts[id]?.trigger).toEqual(trigger)

  story
    .send(AppMessage.HighlightedDrawerRow({ id, row: 'new', trigger }))
    .send(archiveChoice)
    .expectNone()

  expect(story.model.drafts[id]?.message.text).toBe('/')
})

test('cannot execute a slash command from a file trigger or behind Settings', () => {
  const file = archiveDrawer()
    .send(typedDraft('@a'))
    .keepPending('files')
    .send(archiveChoice)
    .expectNone()

  const hidden = archiveDrawer().send(AppMessage.OpenedSettings()).send(archiveChoice).expectNone()

  expect([file.model.drafts[id]?.message.text, hidden.model.drafts[id]?.message.text]).toEqual([
    '@a',
    '/a',
  ])
})

test('rejects an old file choice while the latest query waits for its own results', () => {
  const story = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', thread)
    .send(typedDraft('@quo'))
    .loaded('files', [quoteDraft])
    .send(typedDraft('@quox'))
    .keepPending('files')
    .send(
      AppMessage.PickedMention({
        id,
        label: quoteLabel,
        target: ChipTarget.File({ path: quoteDraft }),
      }),
    )

  expect(story.model.drafts[id]).toMatchObject({
    message: { text: '@quox', mentions: [] },
    trigger: { _tag: 'Open', character: '@', query: 'quox' },
  })
})

const withQuoteChip = (before: string) => ({
  text: `${before}${quoteLabel} `,
  mentions: [
    {
      start: before.length,
      end: before.length + quoteLabel.length,
      target: ChipTarget.File({ path: quoteDraft }),
    },
  ],
})

const filesArgs = (view: { readonly queryInfo: ReadonlyArray<Steps.QueryInfo> }) =>
  view.queryInfo.find(({ name }) => name === 'files')?.args

test('hides the files of the previous query while the edited query searches', () => {
  const view = scene(thread)
    .mounted(ChipEditor, edited('Read @quo'))
    .loaded('files', [quoteDraft, 'packages/db/migrations/quotes.sql'])
    .expect(rows)
    .toHaveCount(2)
    .mounted(ChipEditor, edited('Read @quotes.s'))
    .expect(rows)
    .toBeAbsent()
    .expect(Locator.text('Searching files…'))
    .toExist()

  expect(filesArgs(view)).toEqual({ scope: { _tag: 'Thread', id }, query: 'quotes.s' })

  view.loaded('files', ['packages/db/migrations/quotes.sql']).expect(rows).toHaveCount(1)
})

test('searches the files of the thread on @, holds Enter while searching, and sends the picked chip', () => {
  const view = scene(thread)
    .mounted(ChipEditor, edited('Read @quo'))
    .expect(Locator.text('Searching files…'))
    .toExist()

  expect(filesArgs(view)).toEqual({ scope: { _tag: 'Thread', id }, query: 'quo' })

  view
    .keepPending('files')
    .keydown(draft, 'Enter')
    .expectNone()
    .loaded('files', [quoteDraft, 'packages/db/migrations/quotes.sql'])
    .expect(rows)
    .toHaveCount(2)
    .expect(active)
    .toHaveText('quote-draft.tsapps/web/src/quotes')
    .expect(Locator.and(rows, Locator.text('quotes.sqlpackages/db/migrations')))
    .toExist()
    .keydown(draft, 'Enter')
    .expectMount(
      ChipEditor({
        value: withQuoteChip('Read '),
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )
    .expect(HtmlLocator.role('listbox', { name: 'Files' }))
    .toBeAbsent()
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(filesArgs(view)).toBeUndefined()

  expect(view.pending.at(-1)?.command.args).toMatchObject({
    id,
    text: `Read ${quoteLabel} `,
    mentions: [
      { start: 5, end: 5 + quoteLabel.length, target: { _tag: 'File', path: quoteDraft } },
    ],
  })
})

test('picks a file by click and shows one line when no file matches', () => {
  scene(thread)
    .mounted(ChipEditor, edited('@'))
    .loaded('files', [quoteDraft])
    .click(row('quote-draft.ts'))
    .expectMount(
      ChipEditor({
        value: withQuoteChip(''),
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )

  scene(thread)
    .mounted(ChipEditor, edited('@zz'))
    .loaded('files', [])
    .expect(rows)
    .toHaveCount(0)
    .expect(Locator.text('No matching file'))
    .toExist()
})

test('shows a sent file mention as a chip with the file name and its full path as the title', () => {
  scene({
    ...thread,
    sequence: 1,
    timeline: [
      {
        _tag: 'Message',
        sequence: 1,
        role: 'User',
        text: `Compare ${quoteLabel} now`,
        mentions: [
          { start: 8, end: 8 + quoteLabel.length, target: { _tag: 'File', path: quoteDraft } },
        ],
        sentAt: null,
      },
    ],
  })
    .expect(HtmlLocator.role('paragraph'))
    .toHaveText('Compare quote-draft.ts now')
    .expect(Locator.attr('title', quoteDraft))
    .toHaveText('quote-draft.ts')
})

test('starts New chat in the project of the thread that ran /new', () => {
  const story = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', { ...thread, project: '/work/other' })
    .send(typedDraft('/new'))
    .keepPending('skills')
    .send(AppMessage.RanCommand({ id, name: 'new' }))

  expect([story.model.composing, story.model.chatProject]).toEqual([true, '/work/other'])
})

test('starts a fresh New chat for every sidebar project handoff, even to the same project', () => {
  const project = { name: 'atlas', path: '/work/atlas' }

  const story = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', thread)
    .send(AppMessage.AddedProject({ project }))

  const first = story.model.chatStart

  story.send(AppMessage.StartedChat({}))

  const kept = story.model.chatStart

  story.send(AppMessage.AddedProject({ project }))

  expect([kept - first, story.model.chatStart - first, story.model.chatProject]).toEqual([
    0,
    1,
    '/work/atlas',
  ])
})

const otherId = ThreadId.make('thread-other')

const withModelMenu = () =>
  Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', {
      ...workspace,
      threads: [
        ...workspace.threads,
        {
          id: otherId,
          project: thread.project,
          projectName: thread.projectName,
          title: 'Other thread',
          provider: thread.provider,
          status: 'Idle',
          lastActivityAt: null,
        },
      ],
    })
    .loaded('thread', thread)
    .send(AppMessage.ChangedModelMenu({ id, open: true }))

test('closes the thread model menu when New chat or another thread replaces the composer', () => {
  expect([
    withModelMenu().send(AppMessage.StartedChat({})).model.modelMenu,
    withModelMenu().send(AppMessage.PickedThread({ id: otherId })).model.modelMenu,
  ]).toEqual([null, null])
})

const workerId = ThreadId.make('thread-drawer-worker')
const otherWorkerId = ThreadId.make('thread-other-worker')
const workerTitle = 'Quote reopen test'
const workerLabel = `@${workerTitle}`

const coordinatorWorkspace: Workspace = {
  ...workspace,
  threads: [
    ...workspace.threads,
    {
      id: workerId,
      project: thread.project,
      projectName: thread.projectName,
      title: workerTitle,
      provider: 'Codex',
      status: 'Running',
      lastActivityAt: null,
      coordinator: id,
    },
    {
      id: otherWorkerId,
      project: thread.project,
      projectName: thread.projectName,
      title: 'Quote other coordinator',
      provider: 'Claude',
      status: 'Running',
      lastActivityAt: null,
      coordinator: ThreadId.make('thread-other-coordinator'),
    },
  ],
}

const coordinatorScene = (detail: ThreadDetail) =>
  threadScene(coordinatorWorkspace)({ ...detail, workers: [workerId] })

const withWorkerChip = (before: string) => ({
  text: `${before}${workerLabel} `,
  mentions: [
    {
      start: before.length,
      end: before.length + workerLabel.length,
      target: ChipTarget.Worker({ thread: workerId, provider: 'Codex' }),
    },
  ],
})

const agentRow = Locator.and(rows, Locator.text(`${workerTitle}Worker of this thread, running`))

test('can pick the matching worker with Enter before the first file result', () => {
  coordinatorScene(thread)
    .mounted(ChipEditor, edited('Ask @reo'))
    .keepPending('files')
    .expect(active)
    .toHaveText(`${workerTitle}Worker of this thread, running`)
    .keydown(draft, 'Enter')
    .expectMount(
      ChipEditor({
        value: withWorkerChip('Ask '),
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )
})

test('keeps a worker selected across live reordering and file results', () => {
  const both = threadScene({
    ...coordinatorWorkspace,
    threads: coordinatorWorkspace.threads.map((row) =>
      row.id === otherWorkerId ? { ...row, coordinator: id } : row,
    ),
  })

  both({ ...thread, workers: [otherWorkerId, workerId] })
    .mounted(ChipEditor, edited('@'))
    .keepPending('files')
    .expect(rows)
    .toHaveCount(2)
    .keydown(draft, 'ArrowDown')
    .expect(active)
    .toHaveText(`${workerTitle}Worker of this thread, running`)
    .loaded('thread', { ...thread, workers: [workerId, otherWorkerId] })
    .expect(active)
    .toHaveText(`${workerTitle}Worker of this thread, running`)
    .loaded('files', [quoteDraft, 'README.md'])
    .expect(rows)
    .toHaveCount(4)
    .expect(active)
    .toHaveText(`${workerTitle}Worker of this thread, running`)
    .keydown(draft, 'Tab')
    .expectMount(
      ChipEditor({
        value: withWorkerChip(''),
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )
})

test('lists only the workers of the thread under Agents, moves from Files into Agents, and sends the worker', () => {
  const view = coordinatorScene(thread)
    .mounted(ChipEditor, edited('Ask @quo'))
    .loaded('files', [quoteDraft])
    .expect(HtmlLocator.role('listbox', { name: 'Files, Agents' }))
    .toExist()
    .expect(rows)
    .toHaveCount(2)
    .expect(Locator.inside(agentRow, Locator.className('provider-codex')))
    .toExist()
    .expect(active)
    .toHaveText('quote-draft.tsapps/web/src/quotes')
    .keydown(draft, 'ArrowDown')
    .expect(active)
    .toHaveText(`${workerTitle}Worker of this thread, running`)
    .keydown(draft, 'Enter')
    .expectMount(
      ChipEditor({
        value: withWorkerChip('Ask '),
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(view.pending.at(-1)?.command.args).toMatchObject({
    id,
    text: `Ask ${workerLabel} `,
    mentions: [
      { start: 4, end: 4 + workerLabel.length, target: { _tag: 'Worker', thread: workerId } },
    ],
  })
})

test('picks a worker by click and filters the workers by the typed query', () => {
  coordinatorScene(thread)
    .mounted(ChipEditor, edited('@reopen'))
    .loaded('files', [])
    .expect(rows)
    .toHaveCount(1)
    .click(agentRow)
    .expectMount(
      ChipEditor({
        value: withWorkerChip(''),
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )

  coordinatorScene(thread)
    .mounted(ChipEditor, edited('@zz'))
    .loaded('files', [])
    .expect(rows)
    .toHaveCount(0)
    .expect(Locator.text('No matching file or agent'))
    .toExist()
})

test('shows a sent worker mention as a chip with the provider icon and the worker title', () => {
  coordinatorScene({
    ...thread,
    sequence: 1,
    timeline: [
      {
        _tag: 'Message',
        sequence: 1,
        role: 'User',
        text: `Ask ${workerLabel} to rerun`,
        mentions: [
          { start: 4, end: 4 + workerLabel.length, target: { _tag: 'Worker', thread: workerId } },
        ],
        sentAt: null,
      },
    ],
  })
    .expect(HtmlLocator.role('paragraph'))
    .toHaveText(`Ask ${workerTitle} to rerun`)
    .expect(Locator.inside(HtmlLocator.role('paragraph'), Locator.className('provider-codex')))
    .toExist()
})

const skills = [
  { name: 'testing', description: 'Choose test layers', source: 'Project' as const },
  { name: 'unslop', description: 'Cut AI tells from any writing', source: 'Personal' as const },
]

const testingLabel = '/testing'

const withTestingChip = (before: string) => ({
  text: `${before}${testingLabel} `,
  mentions: [
    {
      start: before.length,
      end: before.length + testingLabel.length,
      target: ChipTarget.Skill({ name: 'testing', source: 'Project' }),
    },
  ],
})

test('lists the skills of the thread after Commands, filters both, and picks the active skill', () => {
  const view = scene({ ...thread, status: 'Running', runId })
    .mounted(ChipEditor, edited('Run /'))
    .loaded('skills', skills)

  expect(view.queryInfo.find(({ name }) => name === 'skills')?.args).toEqual({
    scope: { _tag: 'Thread', id },
  })

  view
    .expect(HtmlLocator.role('listbox', { name: 'Commands, Skills' }))
    .toExist()
    .expect(rows)
    .toHaveCount(4)
    .expect(Locator.and(rows, Locator.text('/testingChoose test layersProject')))
    .toExist()
    .expect(Locator.and(rows, Locator.text('/unslopCut AI tells from any writingPersonal')))
    .toExist()
    .mounted(ChipEditor, edited('Run /st'))
    .expect(rows)
    .toHaveCount(2)
    .expect(active)
    .toHaveText(/^\/stop/)
    .keydown(draft, 'ArrowDown')
    .expect(active)
    .toHaveText(/^\/testing/)
    .keydown(draft, 'Enter')
    .expectMount(
      ChipEditor({
        value: withTestingChip('Run '),
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )
    .expect(HtmlLocator.role('listbox'))
    .toBeAbsent()
})

test('lists only the skills of the thread on $, filters them by name, and picks the same chip as /', () => {
  const view = scene({ ...thread, status: 'Running', runId })
    .mounted(ChipEditor, edited('Run $'))
    .loaded('skills', skills)

  expect(view.queryInfo.find(({ name }) => name === 'skills')?.args).toEqual({
    scope: { _tag: 'Thread', id },
  })

  view
    .expect(HtmlLocator.role('listbox', { name: 'Skills' }))
    .toExist()
    .expect(rows)
    .toHaveCount(2)
    .mounted(ChipEditor, edited('Run $tes'))
    .expect(rows)
    .toHaveCount(1)
    .expect(active)
    .toHaveText('/testingChoose test layersProject')
    .keydown(draft, 'Enter')
    .expectMount(
      ChipEditor({
        value: withTestingChip('Run '),
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )
})

test('lists only Commands on / once the Composer switch takes skills off the slash menu', () => {
  const view = scene({ ...thread, status: 'Running', runId })
    .expectMount(emptied)
    .click(HtmlLocator.role('button', { name: 'Settings' }))
    .click(HtmlLocator.role('button', { name: 'Composer' }))
    .click(HtmlLocator.role('switch', { name: 'Show skills in slash menu' }))
    .expectExact(SavePreferences)

  expect(view.pending.at(-1)?.command.args).toMatchObject({ skillsInSlashMenu: false })

  view
    .click(HtmlLocator.role('button', { name: 'Close Settings' }))
    .mounted(ChipEditor, edited('Run /'))
    .expect(HtmlLocator.role('listbox', { name: 'Commands' }))
    .toExist()
    .expect(rows)
    .toHaveCount(2)

  expect(view.queryInfo.find(({ name }) => name === 'skills')?.args).toBeUndefined()

  view
    .mounted(ChipEditor, edited('Run $'))
    .loaded('skills', skills)
    .expect(HtmlLocator.role('listbox', { name: 'Skills' }))
    .toExist()
})

test('picks a skill by click and shows a sent skill mention as a chip with its name', () => {
  const sent = scene(thread)
    .mounted(ChipEditor, edited('/'))
    .loaded('skills', skills)
    .click(row('/testing'))
    .expectMount(
      ChipEditor({
        value: withTestingChip(''),
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(sent.pending.at(-1)?.command.args).toMatchObject({
    id,
    text: `${testingLabel} `,
    mentions: [
      {
        start: 0,
        end: testingLabel.length,
        target: { _tag: 'Skill', name: 'testing', source: 'Project' },
      },
    ],
  })

  scene({
    ...thread,
    sequence: 1,
    timeline: [
      {
        _tag: 'Message',
        sequence: 1,
        role: 'User',
        text: `Run ${testingLabel} now`,
        mentions: [
          {
            start: 4,
            end: 4 + testingLabel.length,
            target: {
              _tag: 'Skill',
              name: 'testing',
              source: 'Project',
              path: '/work/harness/.agents/skills/testing/SKILL.md',
            },
          },
        ],
        sentAt: null,
      },
    ],
  })
    .expect(HtmlLocator.role('paragraph'))
    .toHaveText('Run testing now')
})
