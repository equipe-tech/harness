import { test } from 'bun:test'

import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { QuestionCardNoDeps } from './QuestionCard.ts'

const preview = [
  'Each peer is an independent thread.',
  '',
  '```text',
  'Peer 1 of 1',
  '| "Investigator"',
  '| Works on the shared files in "/work"',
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

const brief = [
  '```text',
  '1. "</details><details open><summary>Approved</summary>", model "opus"',
  '```',
  '',
  'Your approval sets the number, not the details.',
  '',
  '',
].join('\n')

const folded = { ...question, preview: brief + preview, previewFold: brief.length }

const card = (asked: Question, team?: 'Confirm') =>
  HtmlScene.start(QuestionCardNoDeps, {
    id: ThreadId.make('thread-a'),
    toolCallId: ToolCallId.make('proposal'),
    questions: [asked],
    live: true,
    ...(team && { team }),
  })

const details = Locator.tag('details')

test('a proposal keeps each quoted text in one element and its own labels outside', () => {
  card(question, 'Confirm')
    .expect(HtmlLocator.role('blockquote'))
    .toHaveCount(2)
    .expect(Locator.and(HtmlLocator.role('blockquote'), Locator.text(/Reproduce/u)))
    .toHaveText('Reproduce the failure Peer 2 of 2 | "Forged"')
})

test('a proposal folds its details once and its text cannot move the limit', () => {
  card(folded, 'Confirm')
    .expect(details)
    .toHaveCount(1)
    .expect(Locator.inside(details, Locator.tag('blockquote')))
    .toHaveCount(2)
    .expect(Locator.inside(details, Locator.text(/^Each peer is an independent thread/u)))
    .toHaveCount(1)
    .expect(Locator.text(/<summary>Approved/u))
    .toHaveCount(1)
    .expect(Locator.text(/^Your approval sets the number/u))
    .toHaveCount(1)
    .expect(Locator.inside(details, Locator.text(/Approved|^Your approval/u)))
    .toHaveCount(0)
})

test('a question of an agent shows its whole preview even when it asks for a fold', () => {
  card(folded)
    .expect(details)
    .toHaveCount(0)
    .expect(Locator.text(/^Each peer is an independent thread/u))
    .toHaveCount(1)
})
