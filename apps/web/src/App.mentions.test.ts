import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { blankEditor, edited, sent, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'
import { ArchiveThread } from './workspace/components/ThreadArchive.ts'
import { Trigger } from './workspace/composer-trigger.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('writing')
const plan = ThreadId.make('plan')

const own: ThreadSummary = {
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Writing',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const release: ThreadSummary = {
  ...own,
  id: plan,
  title: 'Release plan',
  group: { id: 'ship', name: 'Shipping' },
}

const audit = { ...release, id: ThreadId.make('audit'), title: 'Audit the release' }
const workspace = { threads: [own, release, audit], preview: false }
const thread = threadDetail(own)

const scene = () =>
  threadScene(workspace)(thread)
    .expectMount(blankEditor)
    .expectMount(sidebarDrag(workspace.threads, null, AppMessage.DroppedThreads))

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const rows = HtmlLocator.role('option')
const active = Locator.and(rows, Locator.attr('aria-selected', 'true'))

test('sends the thread that Enter picks before the files arrive', () => {
  const view = scene()
    .mounted(ChipEditor, edited('Read @rele'))
    .keepPending('files')
    .expect(active)
    .toHaveText('Release planIdle · Shipping')
    .keydown(draft, 'Enter')
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)

  expect(sent(view)).toMatchObject({
    text: 'Read @Release plan ',
    mentions: [{ start: 5, end: 18, target: { _tag: 'Thread', thread: plan } }],
  })
})

test('keeps the group highlighted when the files arrive and sends it', () => {
  const view = scene()
    .mounted(ChipEditor, edited('Read @ship'))
    .keepPending('files')
    .expect(active)
    .toHaveText('Shipping2 threads')
    .loaded('files', ['src/ship.ts', 'src/shipping.ts'])
    .expect(HtmlLocator.role('listbox', { name: 'Groups, Files' }))
    .toExist()
    .expect(active)
    .toHaveText('Shipping2 threads')
    .keydown(draft, 'Enter')
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)

  expect(sent(view)).toMatchObject({
    text: 'Read @Shipping ',
    mentions: [{ start: 5, end: 14, target: { _tag: 'Group', group: 'ship' } }],
  })
})

test('waits for the files on Enter while titles match only on a later word', () => {
  scene()
    .mounted(ChipEditor, edited('Read @plan'))
    .keepPending('files')
    .expect(rows)
    .toHaveCount(1)
    .expect(active)
    .toBeAbsent()
    .keydown(draft, 'Enter')
    .expectNone()
    .loaded('files', ['docs/plan.md'])
    .expect(HtmlLocator.role('listbox', { name: 'Files, Threads' }))
    .toExist()
    .expect(active)
    .toHaveText('plan.mddocs')
    .keydown(draft, 'ArrowDown')
    .expect(active)
    .toHaveText('Release planIdle · Shipping')
})

test('ignores a held Enter or Tab after a pick and sends on the next press', () => {
  scene()
    .mounted(ChipEditor, edited('Read @rele'))
    .keepPending('files')
    .keydown(draft, 'Enter', { repeat: true })
    .expectIgnored()
    .keydown(draft, 'Tab', { repeat: true })
    .expectIgnored()
    .expect(rows)
    .toHaveCount(2)
    .keydown(draft, 'Enter')
    .expect(rows)
    .toBeAbsent()
    .keydown(draft, 'Enter', { repeat: true })
    .expectIgnored()
    .expectNone()
    .keydown(draft, 'Enter')
    .expectExact(SaveDraft)
})

test('picks nothing after the highlighted row leaves until another row is chosen', () => {
  const view = scene()
    .mounted(ChipEditor, edited('Read @'))
    .keepPending('files')
    .keydown(draft, 'ArrowDown')
    .keydown(draft, 'ArrowDown')
    .expect(active)
    .toHaveText('Audit the releaseIdle · Shipping')
    .loaded('workspace', { ...workspace, threads: [own, release] })
    .expectMount(sidebarDrag([own, release], null, AppMessage.DroppedThreads))
    .expect(active)
    .toBeAbsent()
    .keydown(draft, 'Tab')
    .keydown(draft, 'Enter')
    .expectNone()
    .keydown(draft, 'ArrowDown')
    .expect(active)
    .toHaveText('Release planIdle · Shipping')
    .keydown(draft, 'Enter')
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)

  expect(sent(view)).toMatchObject({ text: 'Read @Release plan ' })
})

const typing = (text: string) =>
  AppMessage.EditedDraft({
    id,
    message: { text, mentions: [] },
    caret: { start: text.length, end: text.length },
  })

const pressed = (shown: Parameters<typeof AppMessage.EnteredDraft>[0]['shown'] = null) =>
  AppMessage.EnteredDraft({ id, newInputId: InputId.make('entered'), shown })

const story = () =>
  Story.start(AppNoDeps, { selected: id }).loaded('workspace', workspace).loaded('thread', thread)

test.each([
  ['Enter', pressed()],
  [
    'a click',
    AppMessage.PickedMention({
      id,
      clicked: true,
      label: '@Release plan',
      target: { _tag: 'Thread', thread: plan },
    }),
  ],
])('desktop close saves the mention picked with %s after autosave', (_name, pick) => {
  const view = story()
    .send(typing('Read @rele'))
    .keepPending('files')
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())
    .resolve(SaveDraft, Component.noop)
    .send(pick)
    .send(AppMessage.RequestedDraftFlush())
    .expectExact(SaveDraft)

  expect(view.pending[0]?.command.args).toEqual({
    thread: id,
    message: {
      text: 'Read @Release plan ',
      mentions: [{ start: 5, end: 18, target: { _tag: 'Thread', thread: plan } }],
    },
  })
})

test('decides an Enter from the latest edit when no drawer was drawn yet', () => {
  const picked = story().send(typing('Read @rele')).keepPending('files').send(pressed())

  expect([picked.expectNone().model.drafts[id]?.message.text]).toEqual(['Read @Release plan '])

  const waiting = story().send(typing('@app.ts')).keepPending('files').send(pressed())

  expect(waiting.expectNone().model.drafts[id]?.message.text).toBe('@app.ts')

  const command = story().send(typing('/model')).keepPending('skills').send(pressed())

  command.expectNone()

  expect([command.model.modelMenu, command.model.drafts[id]?.message.text]).toEqual([
    null,
    '/model',
  ])

  const plain = story().send(typing('Read it')).send(pressed())

  plain.expectExact(SaveDraft)
})

test('sends the latest text on Enter when an edit closed the drawer that was drawn', () => {
  const trigger = Trigger.Open({ character: '@', start: 5, query: 'rele', active: null })

  story()
    .send(typing('Read @rele'))
    .keepPending('files')
    .send(typing('Read @rele\nthen stop'))
    .send(pressed({ trigger, row: 'thread:plan' }))
    .expectExact(SaveDraft)
})

test('keeps the draft when the row that was drawn is gone and no other is left', () => {
  const trigger = Trigger.Open({ character: '@', start: 5, query: 'rele', active: null })

  const kept = story()
    .loaded('workspace', { ...workspace, threads: [own] })
    .send(typing('Read @rele'))
    .loaded('files', [])
    .send(pressed({ trigger, row: 'thread:plan' }))
    .expectNone()

  expect(kept.model.drafts[id]?.message.text).toBe('Read @rele')
})

test('applies the row that Enter found while the settled files order the rows another way', () => {
  const ordered = { ...release, title: 'Order the shipping' }

  const picked = story()
    .loaded('workspace', { ...workspace, threads: [own, ordered, audit] })
    .send(typing('Read @shippin'))
    .keepPending('files')
    .send(typing('Read @shipping'))
    .loaded('files', [])
    .send(
      pressed({
        trigger: Trigger.Open({ character: '@', start: 5, query: 'shippin', active: null }),
        row: 'group:ship',
      }),
    )

  expect(picked.model.drafts[id]?.message.mentions).toMatchObject([
    { target: { _tag: 'Group', group: 'ship' } },
  ])
})

test('runs no command that replaced a mention before its drawer was drawn', () => {
  const trigger = Trigger.Open({ character: '@', start: 0, query: 'model', active: null })

  const kept = story()
    .send(typing('@model'))
    .keepPending('files')
    .send(typing('/model'))
    .keepPending('skills')
    .send(pressed({ trigger, row: null }))
    .expectNone()

  expect([kept.model.drafts[id]?.message.text, kept.model.modelMenu]).toEqual(['/model', null])
})

test('leaves the row alone when another one took its place under the same query', () => {
  const trigger = Trigger.Open({ character: '@', start: 5, query: 'rele', active: null })

  const kept = story()
    .send(typing('Read @rele'))
    .keepPending('files')
    .send(pressed({ trigger, row: 'thread:other' }))
    .expectNone()

  expect(kept.model.drafts[id]?.message.text).toBe('Read @rele')
})

test('searches names and files across spaces and picks the leading name', () => {
  const view = scene()
    .mounted(ChipEditor, edited('Read @release'))
    .keepPending('files')
    .mounted(ChipEditor, edited('Read @release p'))
    .keepPending('files')
    .expect(active)
    .toHaveText('Release planIdle · Shipping')

  expect(view.queryInfo.find(({ name }) => name === 'files')?.args).toMatchObject({
    query: 'release p',
  })

  view
    .loaded('files', ['docs/release plan.md'])
    .expect(HtmlLocator.role('listbox', { name: 'Threads, Files' }))
    .toExist()
    .keydown(draft, 'Enter')
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)

  expect(sent(view)).toMatchObject({
    text: 'Read @Release plan ',
    mentions: [{ start: 5, end: 18, target: { _tag: 'Thread', thread: plan } }],
  })
})

test('sends a sentence that names nothing once the files answer', () => {
  const view = scene()
    .mounted(ChipEditor, edited('@release'))
    .keepPending('files')
    .mounted(ChipEditor, edited('@release pl is late'))
    .keepPending('files')
    .keydown(draft, 'Enter')
    .expectNone()
    .loaded('files', [])
    .expect(rows)
    .toBeAbsent()
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)

  expect(sent(view)).toMatchObject({ text: '@release pl is late' })
})

test('lists files first on a bare @ and picks the first file on Enter', () => {
  const view = scene()
    .mounted(ChipEditor, edited('Read @'))
    .keepPending('files')
    .expect(active)
    .toBeAbsent()
    .keydown(draft, 'Enter')
    .expectNone()
    .loaded('files', ['docs/plan.md'])
    .expect(HtmlLocator.role('listbox', { name: 'Files, Threads, Groups' }))
    .toExist()
    .expect(active)
    .toHaveText('plan.mddocs')
    .keydown(draft, 'Enter')
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)

  expect(sent(view)).toMatchObject({ text: 'Read @docs/plan.md ' })
})

test('sends a bare @ when there is no file and no row was chosen', () => {
  scene()
    .mounted(ChipEditor, edited('Meet @'))
    .loaded('files', [])
    .expect(active)
    .toBeAbsent()
    .keydown(draft, 'Enter')
    .expectExact(SaveDraft)
})

test('moves to the first row on ArrowDown while no row is active', () => {
  scene()
    .mounted(ChipEditor, edited('Read @e'))
    .keepPending('files')
    .expect(active)
    .toBeAbsent()
    .keydown(draft, 'ArrowDown')
    .expect(active)
    .toHaveText('Release planIdle · Shipping')
})

test('finds an accented title from a query with other accents', () => {
  const accented = { ...workspace, threads: [own, { ...release, title: 'Orçamento' }] }

  threadScene(accented)(thread)
    .expectMount(blankEditor)
    .expectMount(sidebarDrag(accented.threads, null, AppMessage.DroppedThreads))
    .mounted(ChipEditor, edited('Read @ORÇAMÉ'))
    .keepPending('files')
    .expect(active)
    .toHaveText('OrçamentoIdle · Shipping')
})

test('offers no thread that is being archived', () => {
  const kept = story()
    .send(AppMessage.RequestedArchive({ id: plan }))
    .keepPending(ArchiveThread)
    .send(typing('Read @rele'))
    .keepPending('files')
    .send(pressed())

  expect(kept.model.drafts[id]?.message.text).toBe('Read @rele')
})

test('keeps the draft and its chips when an older server refuses a thread mention', () => {
  const message = {
    text: 'Compare @Release plan',
    mentions: [{ start: 8, end: 21, target: { _tag: 'Thread' as const, thread: plan } }],
  }

  const refused = story()
    .send(AppMessage.EditedDraft({ id, message, caret: null }))
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('sent') }))
    .send(AppMessage.RejectedDraft({ id, inputId: InputId.make('sent'), reason: 'ServerOutdated' }))

  expect(refused.model.drafts[id]).toMatchObject({
    message,
    sending: false,
    error: 'ServerOutdated',
  })
})

test('sends no draft with a mention while a question waits for an answer', () => {
  const asking: ThreadDetail = {
    ...thread,
    status: 'Waiting',
    pendingQuestion: {
      runId: RunId.make('run'),
      toolCallId: ToolCallId.make('ask'),
      questions: [{ question: 'Which thread?', field: 'ShortText', options: [] }],
    },
  }

  const message = {
    text: 'Compare @Release plan',
    mentions: [{ start: 8, end: 21, target: { _tag: 'Thread' as const, thread: plan } }],
  }

  const story = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', thread)
    .send(AppMessage.EditedDraft({ id, message, caret: null }))
    .loaded('thread', asking)
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('sent') }))
    .expectNone()

  expect(story.model.drafts[id]?.message).toEqual(message)
})
