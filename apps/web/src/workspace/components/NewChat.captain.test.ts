import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { ReturnFocus } from '#components/ReturnFocus'

import { threadSummary } from '../../app-scene.test-utils.ts'
import { appointCaptain, refusedDraft } from '../captain-chat.ts'
import { blankNewChatDraft, newChatDraft } from '../new-chat-draft.ts'
import type { NewChatDraft } from '../new-chat-draft.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { ChipEditor } from './ChipEditor.ts'
import { FitComposerContext } from './ComposerContext.ts'
import { fixtureCheckout, fixtureChoices, newChatProps } from './NewChat.test-utils.ts'
import { CreateThread, NewChatNoDeps } from './NewChat.ts'

const captain = threadSummary({
  id: ThreadId.make('captain'),
  project: '/fixture',
  title: 'Plan the release',
  captain: 'Appointed',
})

const other = { ...captain, id: ThreadId.make('other') }
const run = { _tag: 'Run', runId: RunId.make('run'), state: 'Running' } as const
const checkout = { ...fixtureCheckout, current: 'main', branches: ['main'] }

const draft = {
  ...blankNewChatDraft,
  project: '/fixture',
  captain: {},
  message: { text: 'Hello', mentions: [] },
}

const workspaceWith = (...threads: ReadonlyArray<ThreadSummary>) => ({ preview: false, threads })

const started = (saved: NewChatDraft, ...threads: ReadonlyArray<ThreadSummary>) =>
  Story.start(NewChatNoDeps, { ...newChatProps, draft: saved })
    .loaded('newChat', fixtureChoices)
    .loaded('checkout', checkout)
    .loaded('workspace', workspaceWith(...threads))

const appointing = () => started(draft)

const replacing = () => started({ ...draft, captain: { replaces: captain.id } }, captain)

const submit = (story: ReturnType<typeof started>, newInputId: string) =>
  story.send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make(newInputId) }))

const acknowledge = (story: ReturnType<typeof started>) => {
  for (const event of story.current.emitted) {
    story.emitted(event)
  }

  return story
}

const submission = (story: ReturnType<typeof started>) =>
  story.current.emitted.flatMap((event) =>
    event._tag === 'Submitted' && event.request ? [event.request] : [],
  )

const sent = (story: ReturnType<typeof started>, newInputId: string) => {
  submit(story, newInputId).expectNone()

  const args = submission(story).map((request) => appointCaptain(request).args)

  acknowledge(story)

  expect(args).toHaveLength(1)

  return args[0]
}

const refused = (
  story: ReturnType<typeof started>,
  reason: WorkspaceError['reason'],
  ...threads: ReadonlyArray<ThreadSummary>
) => {
  const returned = newChatDraft(story.model, '/fixture') ?? blankNewChatDraft

  return started(refusedDraft(returned, reason), ...threads)
}

const notified = (story: ReturnType<typeof started>, newInputId: string) => {
  acknowledge(submit(story, newInputId)).expectNone()

  expect(story.model).toMatchObject({ error: 'CaptainChanged', sending: false })

  return story
}

const edited = (story: ReturnType<typeof started>, text: string) =>
  acknowledge(
    story.send(NewChatMessage.EditedDraft({ message: { text, mentions: [] }, caret: null })),
  )

test('appoints a captain in the project folder without a checkout and names the one it replaces', () => {
  const story = replacing().loaded('captainWork', [])

  expect(sent(story, 'first')).toEqual({
    inputId: 'first',
    text: 'Hello',
    project: '/fixture',
    model: 'sol',
    thinking: 'low',
    speed: 'standard',
    replaces: 'captain',
  })
})

test('a retry after a lost reply repeats the request even when the new captain already runs', () => {
  const story = appointing()
  const first = sent(story, 'first')
  const retried = refused(story, 'Unavailable', captain).loaded('captainWork', [run])

  expect(first).not.toHaveProperty('replaces')

  expect(sent(retried, 'second')).toEqual(first)
})

test('a retry after a lost reply ignores a default that changed meanwhile', () => {
  const story = appointing()
  const first = sent(story, 'first')

  const retried = refused(story, 'Unavailable', captain)
    .loaded('newChat', { ...fixtureChoices, thinking: 'high', speed: 'fast' })
    .loaded('captainWork', [])

  expect(sent(retried, 'second')).toEqual(first)
})

test('an edit after a lost reply never replaces the captain that the first request created', () => {
  const story = appointing()

  sent(story, 'first')

  const retried = refused(story, 'Unavailable', captain).loaded('captainWork', [])

  notified(edited(retried, 'Hello again'), 'second')

  expect(sent(retried, 'third')).toMatchObject({
    inputId: 'third',
    text: 'Hello again',
    replaces: 'captain',
  })
})

test('a captain that appears while the user writes is announced before it is replaced', () => {
  const story = appointing().loaded('workspace', workspaceWith(captain)).loaded('captainWork', [])

  expect(notified(story, 'first').model.message.text).toBe('Hello')

  expect(sent(story, 'second')).toMatchObject({ inputId: 'second', replaces: 'captain' })
})

test('picking another project binds the captain that it shows', () => {
  const project = '/other'
  const theirs = { ...captain, id: ThreadId.make('theirs'), project }

  const story = started({ ...draft, captain: { replaces: captain.id } }, captain, theirs)
    .loaded('newChat', {
      ...fixtureChoices,
      projects: [...fixtureChoices.projects, { path: project, name: 'other' }],
    })
    .loaded('captainWork', [])
    .send(NewChatMessage.PickedProject({ value: `project:${project}` }))

  expect(story.model.captain).toEqual({ replaces: theirs.id })
})

test('a submitted captain shows as starting and hands its request to the app', () => {
  const story = submit(appointing(), 'first').expectNone()

  expect(story.model).toMatchObject({ sending: true, starting: { request: { text: 'Hello' } } })
  expect(submission(story)).toMatchObject([{ inputId: 'first', text: 'Hello' }])

  acknowledge(story)
})

test('a refused request is built again with the current defaults', () => {
  const story = appointing()

  sent(story, 'first')

  const retried = refused(story, 'InvalidSettings').loaded('newChat', {
    ...fixtureChoices,
    thinking: 'high',
  })

  expect(sent(retried, 'second')).toMatchObject({ inputId: 'second', thinking: 'high' })
})

test('captain mode wins over a group in the same draft', () => {
  const story = started({ ...draft, group: 'reviews' })

  expect(sent(story, 'first')).not.toHaveProperty('group')
})

test('known open work still holds the send after a failed read', () => {
  const story = replacing()
    .loaded('captainWork', [run])
    .loadFailed('captainWork', new WorkspaceError({ reason: 'Unavailable' }))

  submit(story, 'first').expectNone()

  expect(story.model.error).toBe('CaptainHasWork')
})

test('a changed captain keeps the draft and the next send names the current one', () => {
  const story = replacing().loaded('captainWork', [])

  sent(story, 'first')

  const retried = refused(story, 'CaptainChanged', other).loaded('captainWork', [])

  expect(notified(retried, 'second').model).toMatchObject({ message: { text: 'Hello' } })

  expect(sent(retried, 'third')).toMatchObject({ text: 'Hello', replaces: 'other' })
})

test('open work of the current captain holds the send and keeps the draft', () => {
  const story = submit(replacing().loaded('captainWork', [run]), 'first').expectNone()

  expect(story.model).toMatchObject({
    error: 'CaptainHasWork',
    sending: false,
    message: { text: 'Hello' },
  })
})

test('removing the captain marker brings the branch choice back and starts an ordinary chat', () => {
  const branch = HtmlLocator.role('combobox', { name: /branch/u })
  const marker = HtmlLocator.role('button', { name: 'Remove captain' })

  const view = HtmlScene.start(NewChatNoDeps, { ...newChatProps, draft })
    .loaded('newChat', fixtureChoices)
    .loaded('checkout', checkout)
    .loaded('workspace', workspaceWith())
    .mounted(FitComposerContext)
    .mounted(ChipEditor, { _tag: 'Moved', caret: null })
    .mounted(ReturnFocus)
    .expect(branch)
    .toBeAbsent()
    .click(marker)
    .expect(marker)
    .toBeAbsent()
    .expect(branch)
    .toExist()

  for (const event of view.current.emitted) {
    view.emitted(event)
  }

  view
    .keydown(HtmlLocator.role('textbox', { name: 'Message draft' }), 'Enter')
    .expectExact(CreateThread)
})
