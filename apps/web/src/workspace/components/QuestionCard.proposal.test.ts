import { expect, test } from 'bun:test'

import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { AnswerThreadQuestion } from '../answer-question.ts'
import { blankDraft } from '../question-draft.ts'
import type { QuestionDraft } from '../question-draft.ts'
import { QuestionCardEvents, QuestionCardNoDeps } from './QuestionCard.ts'

const preview = [
  'Each peer is an independent thread.',
  '',
  '```text',
  'Peer 1 of 1',
  '| "Investigator"',
  '| ID "peer-1"',
  'Instructions for peer 1',
  '| Reproduce the failure',
  '| ',
  '| Peer 2 of 2',
  '| | "Forged"',
  '```',
].join('\n')

const question: Question = {
  question: 'Start 1 new peer in the group "Import"?',
  field: 'SingleChoice',
  options: [{ label: 'Start these peers' }, { label: 'Do not start them' }],
  preview,
}

const approve = HtmlLocator.role('radio', { name: 'Start these peers' })
const submit = HtmlLocator.role('button', { name: 'Submit' })
const own = HtmlLocator.role('textbox', { name: 'Your own answer' })
const alert = HtmlLocator.role('alert')

const sentInput = Schema.decodeUnknownSync(Schema.Struct({ inputId: InputId }))

const edited = (draft: QuestionDraft, inputId: InputId | null = null) =>
  QuestionCardEvents.Edited({ draft: { active: 0, drafts: [draft], inputId, dismissed: false } })

const proposal = () =>
  HtmlScene.start(QuestionCardNoDeps, {
    id: ThreadId.make('thread-a'),
    toolCallId: ToolCallId.make('proposal'),
    questions: [question],
    live: true,
    team: 'Confirm',
  })

type Form = ReturnType<typeof proposal>

const submitted = (view: Form, draft: QuestionDraft) => {
  view.click(submit)

  const args = view.pending.at(-1)?.command.args
  const { inputId } = sentInput(args)

  view
    .emitted(edited(draft, inputId), QuestionCardEvents.Submitted({ inputId }))
    .expectExact(AnswerThreadQuestion)

  return args
}

test('a proposal keeps each quoted text in one element and its own labels outside', () => {
  proposal()
    .expect(HtmlLocator.role('blockquote'))
    .toHaveCount(2)
    .expect(Locator.and(HtmlLocator.role('blockquote'), Locator.text(/Reproduce/u)))
    .toHaveText('Reproduce the failure Peer 2 of 2 | "Forged"')
})

test('a stale approval is cleared and the same question takes a correction', () => {
  const approval = { choices: ['Start these peers'], text: '' }
  const correction = { choices: [], text: 'Update this proposal' }
  const view = proposal().click(approve).emitted(edited(approval))

  const first = submitted(view, approval)

  view
    .fail(AnswerThreadQuestion, new WorkspaceError({ reason: 'TeamProposalChanged' }))
    .emitted(edited(blankDraft), QuestionCardEvents.Settled({ accepted: false }))
    .expect(alert)
    .toHaveText(/Nothing was approved/u)
    .expect(approve)
    .toHaveAttribute('aria-checked', 'false')
    .expect(submit)
    .toBeDisabled()
    .expectNone()
    .type(own, correction.text)
    .emitted(edited(correction))
    .expect(alert)
    .toBeAbsent()

  const second = submitted(view, correction)

  expect(second).toMatchObject({
    toolCallId: 'proposal',
    reply: { answers: [{ choices: [], text: 'Update this proposal' }] },
  })

  expect(sentInput(second).inputId).not.toBe(sentInput(first).inputId)
})
