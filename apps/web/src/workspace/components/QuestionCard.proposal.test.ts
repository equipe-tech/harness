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

const proposal = () =>
  HtmlScene.start(QuestionCardNoDeps, {
    id: ThreadId.make('thread-a'),
    toolCallId: ToolCallId.make('proposal'),
    questions: [question],
    live: true,
    team: 'Confirm',
  })

test('a proposal keeps each quoted text in one element and its own labels outside', () => {
  proposal()
    .expect(HtmlLocator.role('blockquote'))
    .toHaveCount(2)
    .expect(Locator.and(HtmlLocator.role('blockquote'), Locator.text(/Reproduce/u)))
    .toHaveText('Reproduce the failure Peer 2 of 2 | "Forged"')
})
