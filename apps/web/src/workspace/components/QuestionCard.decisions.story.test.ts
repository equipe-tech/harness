import { expect, test } from 'bun:test'

import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ProjectDecisions } from '@harness/contracts/project-decisions'
import { QuestionReply } from '@harness/contracts/question'
import type { Question } from '@harness/contracts/question'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import type { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { button } from '../../button-locator.fixture.ts'
import type { QuestionDraft } from '../question-draft.ts'
import { AnswerThreadQuestion } from './AnswerThreadQuestion.ts'
import { QuestionCardMessage } from './question-card-message.ts'
import { QuestionCardEvents, QuestionCardNoDeps } from './QuestionCard.ts'

const id = ThreadId.make('release-thread')
const toolCallId = ToolCallId.make('release-ask')
const project = '/project/release'
const prior = 'Ship releases on Monday.'

const monday = {
  number: 7,
  choice: prior,
  instead: null,
  why: null,
  replaces: null,
  retired: false,
  at: 1,
  source: null,
}

const snapshot = {
  thread: id,
  project,
  version: 'v1',
  permitted: true,
  observer: { enabled: true, model: 'fixture', thinking: 'low' },
  decisions: [monday],
  proposal: null,
} satisfies ProjectDecisions

const release = {
  header: 'Release day',
  question: 'When should releases ship?',
  field: 'ShortText',
  options: [],
  decision: true,
  replaces: 7,
} satisfies Question

const ordinary = {
  header: 'Notify',
  question: 'Whom should we notify?',
  field: 'ShortText',
  options: [],
} satisfies Question

const releaseDraft: QuestionDraft = { choices: [], text: 'Every Tuesday.' }
const empty: QuestionDraft = { choices: [], text: '' }

const exact = 'When should releases ship? Every Tuesday.'
const saveDecision = { project, version: 'v1', choice: exact, replaces: 7 }
const approval = { thread: id, request: saveDecision, target: prior }
const approved: QuestionDraft = { ...releaseDraft, decisionConsent: approval }
const stale: QuestionDraft = { ...releaseDraft, decisionConsent: { ...approval, stale: true } }

const form = { id, toolCallId, live: true, questions: [release], decisions: snapshot }
const input = HtmlLocator.role('textbox')
const checkbox = HtmlLocator.role('checkbox', { name: 'Also save as a project decision' })

const submitted = Schema.decodeUnknownSync(
  Schema.Struct({ inputId: InputId, reply: QuestionReply }),
)

const rejected = QuestionCardEvents.Settled({ accepted: false })

const edited = (
  drafts: ReadonlyArray<QuestionDraft>,
  active = 0,
  inputId: InputId | null = null,
  submission?: ReturnType<typeof submitted>,
) =>
  QuestionCardEvents.Edited({
    draft: { active, drafts, inputId, dismissed: false, ...(submission && { submission }) },
  })

const scene = (props: Component.Props<typeof QuestionCardNoDeps> = form) =>
  HtmlScene.start(QuestionCardNoDeps, props)

type ReleaseScene = ReturnType<typeof scene>

const sentReply = (view: ReleaseScene, drafts: ReadonlyArray<QuestionDraft>, active = 0) => {
  const args = view.pending.at(-1)?.command.args
  const submission = submitted(args)
  const { inputId } = submission
  const saves = drafts.some(({ decisionConsent }) => decisionConsent)

  view
    .emitted(
      edited(drafts, active, inputId, saves ? submission : undefined),
      QuestionCardEvents.Submitted({ inputId }),
    )
    .expectExact(AnswerThreadQuestion)

  return args
}

const confirm = (view: ReleaseScene) =>
  view
    .type(input, 'Every Tuesday.')
    .emitted(edited([releaseDraft]))
    .click(checkbox)
    .emitted(edited([approved]))

test('previews the literal decision and replacement, but sends only the answer by default', () => {
  const view = scene()
    .type(input, 'Every Tuesday.')
    .emitted(edited([releaseDraft]))
    .expect(Locator.text('Replaces D7'))
    .toExist()
    .expect(Locator.text(prior))
    .toExist()
    .expect(Locator.text(exact))
    .toExist()
    .expect(checkbox)
    .toBeChecked(false)
    .click(button('Submit'))

  expect(sentReply(view, [releaseDraft])).toHaveProperty('reply.answers[0]', releaseDraft)
})

test('announces and sends only the opted-in decision from an earlier tab of a mixed form', () => {
  const notify = { choices: [], text: 'Support.' }

  const view = scene({ ...form, questions: [release, ordinary] })
    .type(input, 'Every Tuesday.')
    .emitted(edited([releaseDraft, empty]))
    .click(checkbox)
    .emitted(edited([approved, empty]))
    .click(button('Next'))
    .emitted(edited([approved, empty], 1))
    .expect(checkbox)
    .toBeAbsent()
    .type(input, 'Support.')
    .emitted(edited([approved, notify], 1))
    .click(button('Submit and save 1 decision'))

  expect(sentReply(view, [approved, notify], 1)).toMatchObject({
    reply: { _tag: 'Answered', answers: [{ ...releaseDraft, saveDecision }, notify] },
  })
})

test('requires fresh consent after the target changes, even if the old snapshot returns', () => {
  const view = confirm(scene())
    .props({
      ...form,
      decisions: { ...snapshot, decisions: [{ ...monday, choice: 'Ship daily.' }] },
    })
    .emitted(edited([stale]))
    .expect(Locator.text('Ship daily.'))
    .toExist()
    .expect(checkbox)
    .toBeChecked(false)
    .props(form)
    .expect(button('Submit and save 1 decision'))
    .toBeAbsent()
    .expect(checkbox)
    .toBeChecked(false)

  view.keydown(input, 'Enter').expectNone()

  expect(view.pending).toEqual([])

  view
    .click(checkbox)
    .emitted(edited([approved]))
    .click(button('Submit and save 1 decision'))

  expect(sentReply(view, [approved])).toMatchObject({
    reply: { _tag: 'Answered', answers: [{ ...releaseDraft, saveDecision }] },
  })
})

test('keeps the draft and offers an explicit answer-only submission if memory becomes unavailable', () => {
  const view = confirm(scene())
    .props({ ...form, decisions: null })
    .emitted(edited([stale]))
    .expect(checkbox)
    .toBeAbsent()
    .click(button('Submit answers only'))

  expect(sentReply(view, [releaseDraft])).toHaveProperty('reply.answers[0]', releaseDraft)
})

test('a Board choice edits the answer without inheriting the previous consent', () => {
  const question = {
    ...release,
    field: 'MultipleChoice',
    options: [{ label: 'Monday' }, { label: 'Tuesday' }],
  } satisfies Question

  const draft = { choices: ['Tuesday'], text: '' }

  const consent = {
    ...approval,
    request: { ...saveDecision, choice: 'When should releases ship? Tuesday' },
  }

  const story = Story.start(QuestionCardNoDeps, { ...form, questions: [question] })
    .send(QuestionCardMessage.PickedOption({ label: 'Tuesday' }))
    .emitted(edited([draft]))
    .send(QuestionCardMessage.ToggledDecision({ index: 0, checked: true, consent }))
    .emitted(edited([{ ...draft, decisionConsent: consent }]))
    .props((props) => ({
      ...props,
      pick: { id, toolCallId, question: 0, label: 'Monday', serial: 1 },
    }))
    .emitted(edited([{ choices: ['Monday', 'Tuesday'], text: '' }]))

  const inputId = InputId.make('board-choice')

  story
    .send(QuestionCardMessage.PressedPrimary({ newInputId: inputId }))
    .emitted(
      edited([{ choices: ['Monday', 'Tuesday'], text: '' }], 0, inputId),
      QuestionCardEvents.Submitted({ inputId }),
    )
    .expectExact(AnswerThreadQuestion)

  expect(story.pending.at(-1)?.command.args).toHaveProperty('reply.answers[0]', {
    choices: ['Monday', 'Tuesday'],
  })
})

test.each(['Busy', 'InvalidInput'] as const)(
  'on %s, does not retry with consent after rejection',
  (reason) => {
    const view = confirm(scene()).click(button('Submit and save 1 decision'))
    const { inputId } = submitted(sentReply(view, [approved]))

    view
      .fail(AnswerThreadQuestion, new WorkspaceError({ reason }))
      .emitted(edited([stale], 0, inputId), rejected)
      .expect(checkbox)
      .toBeChecked(false)
      .click(button('Submit answers only'))

    const retry = sentReply(view, [releaseDraft])

    expect(submitted(retry).inputId).not.toBe(inputId)
    expect(retry).toHaveProperty('reply.answers[0]', releaseDraft)
  },
)

test('reports an uncertain result without changing the payload or input ID for a retry', () => {
  const view = confirm(scene()).click(button('Submit and save 1 decision'))
  const attempt = sentReply(view, [approved])

  view
    .fail(AnswerThreadQuestion, new WorkspaceError({ reason: 'Unavailable' }))
    .emitted(rejected)
    .expect(HtmlLocator.role('alert'))
    .toHaveText(/Could not confirm/u)
    .expect(button('Submit answers only'))
    .toBeEnabled()
    .click(button('Submit and save 1 decision'))

  expect(sentReply(view, [approved])).toEqual(attempt)
})

const replaced = { ...snapshot, version: 'v2', decisions: [{ ...monday, retired: true }] }

const retry = button('Retry submission')

test('repeats an uncertain submission unchanged after its own commit retires the target', () => {
  const view = confirm(scene()).click(button('Submit and save 1 decision'))
  const attempt = sentReply(view, [approved])
  const submission = submitted(attempt)

  view
    .keepPending(AnswerThreadQuestion)
    .props({ ...form, decisions: replaced })
    .emitted(edited([stale], 0, submission.inputId, submission))
    .fail(AnswerThreadQuestion, new WorkspaceError({ reason: 'Unavailable' }))
    .emitted(rejected)
    .expect(button('Submit answers only'))
    .toBeEnabled()
    .click(retry)

  expect(sentReply(view, [stale])).toEqual(attempt)
  expect(attempt).toHaveProperty('reply.answers[0]', { ...releaseDraft, saveDecision })
})

test('repeats an uncertain submission unchanged after the card is opened again', () => {
  const inputId = InputId.make('uncertain')
  const answers = [{ ...releaseDraft, saveDecision }]
  const submission = { inputId, reply: { _tag: 'Answered', answers } as const }
  const saved = { active: 0, drafts: [approved], inputId, dismissed: false, submission }

  const view = scene({ ...form, decisions: replaced, saved })
    .expect(HtmlLocator.role('alert'))
    .toHaveText(/Could not confirm/u)
    .click(retry)

  expect(sentReply(view, [stale])).toMatchObject(submission)
})

test('requires fresh consent and a new input ID once an uncertain reply changes', () => {
  const choice = 'When should releases ship? Every Friday.'
  const changed = { choices: [], text: 'Every Friday.' }
  const request = { ...saveDecision, version: 'v2', choice }
  const renewed = { ...changed, decisionConsent: { ...approval, request } }
  const view = confirm(scene()).click(button('Submit and save 1 decision'))
  const submission = submitted(sentReply(view, [approved]))

  view
    .fail(AnswerThreadQuestion, new WorkspaceError({ reason: 'Unavailable' }))
    .emitted(rejected)
    .props({ ...form, decisions: { ...snapshot, version: 'v2' } })
    .emitted(edited([stale], 0, submission.inputId, submission))
    .expect(retry)
    .toBeEnabled()
    .type(input, 'Every Friday.')
    .emitted(edited([changed]))
    .expect(retry)
    .toBeAbsent()
    .expect(checkbox)
    .toBeChecked(false)
    .click(checkbox)
    .emitted(edited([renewed]))
    .click(button('Submit and save 1 decision'))

  const sent = sentReply(view, [renewed])

  expect(submitted(sent).inputId).not.toBe(submission.inputId)
  expect(sent).toHaveProperty('reply.answers[0]', { ...changed, saveDecision: request })
})

test.each([
  ['ModelUnavailable', Locator.text(/This model is unavailable/u)],
  ['InvalidAccount', Locator.text(/This account is disconnected/u)],
  ['WorktreeMissing', HtmlLocator.role('group', { name: 'Checkout recovery' })],
] as const)(
  'keeps normal guidance and the original decision submission on %s',
  (reason, notice) => {
    const view = confirm(scene()).click(button('Submit and save 1 decision'))
    const attempt = sentReply(view, [approved])

    view
      .fail(AnswerThreadQuestion, new WorkspaceError({ reason }))
      .emitted(rejected)
      .expect(notice)
      .toExist()
      .expect(Locator.text(/Could not confirm whether your answers were sent/u))
      .toBeAbsent()
      .expect(checkbox)
      .toBeChecked()
      .click(button('Submit and save 1 decision'))

    expect(sentReply(view, [approved])).toEqual(attempt)
  },
)

test.each([
  ['the replacement target was retired', true],
  ['only the project version changed', false],
] as const)('discards only the second confirmation when %s', (_change, retired) => {
  const notify = { ...ordinary, decision: true, replaces: 8 } satisfies Question
  const oldTarget = { ...monday, number: 8, choice: 'Notify Sales.' }
  const notifyAnswer = { choices: [], text: 'Support.' }

  const priorNotifyConsent = {
    thread: id,
    request: { project, version: 'v1', choice: 'Whom should we notify? Support.', replaces: 8 },
    target: 'Notify Sales.',
  }

  const approvedNotify = { ...notifyAnswer, decisionConsent: priorNotifyConsent }

  const staleNotify: QuestionDraft = {
    ...notifyAnswer,
    decisionConsent: { ...priorNotifyConsent, stale: true },
  }

  const renewedDecision = { ...saveDecision, version: 'v2' }
  const renewed = { ...releaseDraft, decisionConsent: { ...approval, request: renewedDecision } }

  const props = {
    ...form,
    questions: [release, notify],
    decisions: { ...snapshot, decisions: [monday, oldTarget] },
  }

  const view = scene({
    ...props,
    saved: { active: 1, drafts: [approved, approvedNotify], inputId: null, dismissed: false },
  })
    .props({
      ...props,
      decisions: { ...snapshot, version: 'v2', decisions: [monday, { ...oldTarget, retired }] },
    })
    .emitted(edited([stale, staleNotify], 1))
    .expect(button('Submit answers only'))
    .toBeEnabled()
    .click(button('Review decisions'))
    .emitted(edited([stale, staleNotify]))
    .click(checkbox)
    .emitted(edited([renewed, staleNotify]))
    .click(button('Next'))
    .emitted(edited([renewed, staleNotify], 1))
    .keydown(input, 'Enter')
    .expectNone()
    .expect(button('Submit and save 1 decision'))
    .toBeAbsent()
    .click(button('Discard decision confirmation'))
    .emitted(edited([renewed, notifyAnswer], 1))
    .expect(input)
    .toHaveValue('Support.')
    .click(button('Submit and save 1 decision'))

  expect(sentReply(view, [renewed, notifyAnswer], 1)).toHaveProperty('reply', {
    _tag: 'Answered',
    answers: [{ ...releaseDraft, saveDecision: renewedDecision }, notifyAnswer],
  })
})

test('discards a pending confirmation without reusing the previous submission ID', () => {
  const oldInputId = InputId.make('previous-decision-send')

  const view = scene({
    ...form,
    decisions: { ...snapshot, version: 'v2' },
    saved: { active: 0, drafts: [approved], inputId: oldInputId, dismissed: false },
  })
    .expect(checkbox)
    .toBeChecked(false)
    .click(button('Discard decision confirmation'))
    .emitted(edited([releaseDraft]))
    .click(button('Submit'))

  const sent = sentReply(view, [releaseDraft])

  expect(submitted(sent).inputId).not.toBe(oldInputId)
  expect(sent).toHaveProperty('reply.answers[0]', releaseDraft)
})

test('ignores discard events for another tab or a superseded confirmation', () => {
  const oldConsent = { ...approval, stale: true as const }
  const otherConsent = { ...oldConsent, request: { ...saveDecision, version: 'older' } }
  const renewedDecision = { ...saveDecision, version: 'v2' }
  const renewedConsent = { ...approval, request: renewedDecision }
  const renewed = { ...releaseDraft, decisionConsent: renewedConsent }
  const sendId = InputId.make('reviewed-decision')

  const story = Story.start(QuestionCardNoDeps, {
    ...form,
    questions: [ordinary, release],
    decisions: { ...snapshot, version: 'v2' },
    saved: { active: 0, drafts: [empty, stale], inputId: null, dismissed: false },
  })

  story
    .send(QuestionCardMessage.DiscardedDecision({ index: 1, consent: oldConsent }))
    .expectNone()
    .send(QuestionCardMessage.PickedTab({ index: 1 }))
    .emitted(edited([empty, stale], 1))
    .send(QuestionCardMessage.DiscardedDecision({ index: 1, consent: otherConsent }))
    .expectNone()
    .send(QuestionCardMessage.ToggledDecision({ index: 1, consent: renewedConsent, checked: true }))
    .emitted(edited([empty, renewed], 1))
    .send(QuestionCardMessage.DiscardedDecision({ index: 1, consent: oldConsent }))
    .expectNone()
    .send(QuestionCardMessage.PressedPrimary({ newInputId: sendId }))
    .emitted(
      edited([empty, renewed], 1, sendId, {
        inputId: sendId,
        reply: {
          _tag: 'Answered',
          answers: [{ choices: [] }, { ...releaseDraft, saveDecision: renewedDecision }],
        },
      }),
      QuestionCardEvents.Submitted({ inputId: sendId }),
    )
    .expectExact(AnswerThreadQuestion)

  expect(story.pending.at(-1)?.command.args).toHaveProperty('reply.answers[1]', {
    ...releaseDraft,
    saveDecision: renewedDecision,
  })
})
