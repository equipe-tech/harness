import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { expiredPreview } from './app-inbox.ts'
import { ChangeThreadLifecycle } from './app-lifecycle.ts'
import { blankEditor, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { FitComposerContext } from './workspace/components/ComposerContext.ts'
import { QuestionCard, QuestionCardEvents } from './workspace/components/QuestionCard.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { blankDraft } from './workspace/thread-draft.ts'

const toolCallId = ToolCallId.make('ask')

const asking = (name: string, lastActivityAt: number): ThreadSummary => ({
  id: ThreadId.make(name),
  project: '/one',
  projectName: 'One',
  title: name,
  provider: 'Codex',
  status: 'Waiting',
  lastActivityAt,
  alert: { kind: 'Waiting', sequence: 4, count: 1 },
})

const first = asking('first', 1)
const second = asking('second', 2)
const third = asking('third', 3)

const result: ThreadSummary = {
  ...first,
  id: ThreadId.make('result'),
  title: 'result',
  status: 'Done',
  alert: { kind: 'Done', sequence: 6 },
}

const question: NonNullable<ThreadDetail['pendingQuestion']> = {
  runId: RunId.make('run'),
  toolCallId,
  questions: [{ field: 'ShortText', question: 'Which one?', options: [] }],
}

const asked = (thread: ThreadSummary) => ({ ...threadDetail(thread), pendingQuestion: question })

const triaging = (threads: ReadonlyArray<ThreadSummary>, open: ThreadSummary) => {
  const detail = open.status === 'Waiting' ? asked(open) : threadDetail(open)

  const story = Story.start(AppNoDeps, { selected: open.id })
    .loaded('workspace', { preview: false, threads })
    .loaded('thread', detail)
    .send(AppMessage.OpenedInbox())
    .keepPending('inboxPreviews')
    .send(AppMessage.PickedInboxThread({ id: open.id }))
    .resolve(RememberThread, undefined)

  expect([story.model.view, story.model.inboxOpen, story.model.selected]).toEqual([
    'Inbox',
    false,
    open.id,
  ])

  return story
}

const inputId = InputId.make('reply')
const submitted = AppMessage.SubmittedAnswer({ id: second.id, toolCallId, inputId })

const answerEntry = (input: string): ThreadDetail['timeline'][number] => ({
  _tag: 'Answer',
  sequence: 5,
  inputId: InputId.make(input),
  questions: ['Which one?'],
  reply: { _tag: 'Text', text: 'This one' },
})

const settled = (accepted: boolean) =>
  AppMessage.SettledAnswer({ id: second.id, toolCallId, accepted })

test('opens the announced next question once the answer lands, even after the live list dropped it', () => {
  const story = triaging([first, second, third], second)
    .send(submitted)
    .loaded('workspace', {
      preview: false,
      threads: [first, { ...second, status: 'Running', alert: null }, third],
    })
    .send(settled(true))

  expect(story.model).toMatchObject({ selected: 'third', arrival: 'Question' })

  story
    .resolve(RememberThread, undefined)
    .loaded('thread', asked(third))
    .keepPending('inboxPreviews')
    .send(settled(true))

  expect(story.model.selected).toBe(third.id)

  story.send(AppMessage.PickedThread({ id: first.id })).resolve(RememberThread, undefined)

  expect(story.model).toMatchObject({ selected: 'first', arrival: null })
})

test('moves on when the live question closes before the reply', () => {
  const story = triaging([first, second, third], second).send(submitted)

  expect(story.subscriptions).not.toContain('answered-ask')

  story.loaded('thread', {
    ...threadDetail(second),
    status: 'Running',
    timeline: [answerEntry('someone-else'), answerEntry('reply')],
  })

  expect(story.subscriptions).toContain('answered-ask')
})

test('stays on the thread when its question closes without the submitted answer', () => {
  const view = threadScene({ preview: false, threads: [first, second, third] })(asked(second))
    .click(HtmlLocator.role('button', { name: /^Inbox/ }))
    .keepPending('inboxPreviews')
    .click(Locator.attr('data-inbox-thread', second.id))
    .resolve(RememberThread, undefined)
    .childEmit(QuestionCard, 'second-ask', QuestionCardEvents.Submitted({ inputId }))

  const closed = { ...threadDetail(second), status: 'Idle' } as const

  view.loaded('thread', { ...closed, timeline: [answerEntry('someone-else')] })

  expect(view.subscriptions).not.toContain('answered-ask')

  view
    .expect(HtmlLocator.role('heading', { name: 'second' }))
    .toExist()
    .loaded('thread', { ...closed, timeline: [answerEntry('reply')] })
    .keepPending('inboxPreviews')
    .mounted(FitComposerContext)
    .expectMount(blankEditor)
    .subscription('answered-ask', settled(true))
    .expectExact(RememberThread.make({ id: ThreadId.make('third') }))
})

test('stays on a refused answer and never pulls the user from a thread opened meanwhile', () => {
  const refused = triaging([first, second], second)
    .send(submitted)
    .send(settled(false))
    .send(settled(true))

  expect(refused.model.selected).toBe(second.id)

  const moved = triaging([first, second, third], second)
    .send(submitted)
    .send(AppMessage.PickedThread({ id: first.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', asked(first))
    .send(settled(true))

  expect(moved.model.selected).toBe(first.id)
})

test('keeps an unsent answer only while its thread waits and drops it once accepted', () => {
  const draft = {
    active: 0,
    drafts: [{ choices: [], text: 'legacy_id' }],
    inputId: null,
    dismissed: false,
  }

  const edited = (id: ThreadId) => AppMessage.EditedAnswer({ id, toolCallId, draft })
  const kept = { toolCallId, draft }

  const story = triaging([first, second, third], second)
    .send(edited(first.id))
    .send(edited(second.id))
    .send(settled(false))

  expect(story.model.answerDrafts).toEqual({ first: kept, second: kept })

  story
    .loaded('workspace', { preview: false, threads: [{ ...first, status: 'Idle' }, second, third] })
    .keepPending('inboxPreviews')
    .send(edited(third.id))

  expect(story.model.answerDrafts).toEqual({ second: kept, third: kept })

  story.send(settled(true))

  expect(story.model.answerDrafts).toEqual({ third: kept })
})

test('returns to the overview after the last item', () => {
  const answered = triaging([second], second).send(submitted).send(settled(true))

  expect([answered.model.inboxOpen, answered.model.view]).toEqual([true, 'Threads'])

  const story = triaging([result], result)

  story
    .send(AppMessage.RequestedLifecycle({ ids: [result.id], action: 'CompleteNext' }))
    .resolve(ChangeThreadLifecycle, { state: 'Completed', at: 9, revision: 'done' })

  expect([story.model.inboxOpen, story.model.view]).toEqual([true, 'Threads'])
})

test('never reopens a result already read as the next unread one', () => {
  const story = triaging([result], result)
    .loaded('workspace', { preview: false, threads: [{ ...result, status: 'Idle' }] })
    .loaded('thread', { ...threadDetail(result), status: 'Idle' })
    .send(AppMessage.StartedChat({}))
    .send(AppMessage.SteppedAttention({ step: 'Unread' }))
    .expectNone()

  expect(story.model.composing).toBe(true)
  expect(story.model.keptResult).toBeNull()
})

const results = [result, { ...result, id: ThreadId.make('later'), lastActivityAt: 5 }] as const
const newest = { ...result, id: ThreadId.make('newest'), lastActivityAt: 9 }
const receipt = { state: 'Completed', at: 9, revision: 'done' } as const

const completing = (threads: ReadonlyArray<ThreadSummary>, open: ThreadSummary) =>
  triaging(threads, open)
    .send(AppMessage.RequestedLifecycle({ ids: [open.id], action: 'CompleteNext' }))
    .keepPending(ChangeThreadLifecycle)

test('completion wraps through the queue as announced and survives a successor read elsewhere', () => {
  const wrapped = completing([...results, newest], newest).resolve(ChangeThreadLifecycle, receipt)

  expect(wrapped.model.selected).toBe(ThreadId.make('result'))

  const replaced = completing([...results, newest], results[1])
    .loaded('workspace', { preview: false, threads: [...results, { ...newest, status: 'Idle' }] })
    .resolve(ChangeThreadLifecycle, receipt)

  expect(replaced.model.selected).toBe(ThreadId.make('result'))
})

test('completion of the last item opens one that arrived meanwhile', () => {
  const story = completing([result], result)
    .loaded('workspace', { preview: false, threads: [result, newest] })
    .resolve(ChangeThreadLifecycle, receipt)

  expect([story.model.selected, story.model.inboxOpen]).toEqual([ThreadId.make('newest'), false])
})

test('a late completion never moves a user who left the thread and came back', () => {
  const story = completing([...results], result)
    .send(AppMessage.OpenedInbox())
    .send(AppMessage.PickedInboxThread({ id: result.id }))
    .resolve(RememberThread, undefined)
    .resolve(ChangeThreadLifecycle, receipt)
    .expectNone()

  expect(story.model).toMatchObject({ inboxOpen: false, selected: 'result' })

  const last = completing([result], result)
    .send(AppMessage.OpenedInbox())
    .send(AppMessage.PickedInboxThread({ id: result.id }))
    .resolve(RememberThread, undefined)
    .resolve(ChangeThreadLifecycle, receipt)

  expect(last.model).toMatchObject({
    inboxOpen: false,
    selected: 'result',
    lifecycleBatch: { phase: 'Results' },
  })
})

test('a visit to Settings cancels the advance of a pending answer or completion', () => {
  for (const visit of [
    AppMessage.OpenedSettings(),
    AppMessage.OpenedServerSettings(),
    AppMessage.PickedSettingsArea({ area: 'Threads' }),
    AppMessage.OpenedProjectSettings({ project: '/one' }),
  ]) {
    const answered = triaging([first, second, third], second)
      .send(submitted)
      .send(visit)
      .send(AppMessage.ClosedSettings())
      .send(settled(true))

    expect(answered.model.selected).toBe(ThreadId.make('second'))

    const completed = completing([...results], result)
      .send(visit)
      .send(AppMessage.ClosedSettings())
      .resolve(ChangeThreadLifecycle, receipt)

    expect(completed.model.selected).toBe(ThreadId.make('result'))
  }
})

test('does not acknowledge a result hidden behind the overview', () => {
  const story = Story.start(AppNoDeps, { selected: result.id })
    .loaded('workspace', { preview: false, threads: [result] })
    .loaded('thread', threadDetail(result))
    .send(AppMessage.OpenedInbox())

  expect(story.subscriptions).toContain('attention-1')
})

const complete = HtmlLocator.role('button', { name: 'Complete' })
const request = AppMessage.RequestedLifecycle({ ids: [result.id], action: 'CompleteNext' })
const live = { preview: false, threads: [result, newest] }

const triagingScene = () =>
  threadScene(live)(threadDetail(result))
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: /^Inbox/ }))
    .keepPending('inboxPreviews')
    .click(Locator.attr('data-inbox-thread', result.id))
    .resolve(RememberThread, undefined)

test('disables Complete with its reason while a reconnection would refuse the request', () => {
  const reconnecting = { ...live, reconnecting: true } as const

  triaging([result, newest], result).loaded('workspace', reconnecting).send(request).expectNone()

  triagingScene()
    .expect(complete)
    .toBeDisabled(false)
    .expect(complete)
    .toHaveAttribute('data-hint', 'Complete')
    .loaded('workspace', reconnecting)
    .expect(complete)
    .toBeDisabled()
    .expect(complete)
    .toHaveAttribute('data-hint', 'Complete: Waiting for the connection')
})

test('disables Complete with its reason while a held message would refuse the request', () => {
  const held = (model: AppModel): AppModel => ({
    ...model,
    drafts: { [result.id]: { ...blankDraft, outbox: 'Manual' } },
  })

  triaging([result, newest], result)
    .given(held)
    .keepPending('inboxPreviews')
    .send(request)
    .expectNone()

  triagingScene()
    .given(held)
    .keepPending('inboxPreviews')
    .expect(complete)
    .toBeDisabled()
    .expect(complete)
    .toHaveAttribute('data-hint', 'Complete: A message to this thread is still being sent')
})

test('retires a docked preview once its question closes elsewhere', () => {
  const story = triaging([first, second], second).send(
    AppMessage.PickedPreview({ preview: { toolCallId, question: 0, option: 'Side' } }),
  )

  const closed = threadDetail({ ...second, status: 'Running' })

  expect(expiredPreview(story.model, AsyncResult.success(asked(second)))).toBe(false)
  expect(expiredPreview(story.model, AsyncResult.success(closed))).toBeTruthy()
})
