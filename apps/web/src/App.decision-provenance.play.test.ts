import { expect, test } from 'bun:test'

import type { DecisionProposal } from '@harness/contracts/project-decisions'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import {
  mountDecisionApp,
  proposal,
  snapshot,
  source,
  standing,
  thread,
} from './app-decisions.test-utils.ts'
import { run } from './app-play.test-utils.ts'
import { button } from './button-locator.fixture.ts'

const card = HtmlLocator.role('region', { name: 'Suggested decision' })
const quotation = Locator.inside(card, Locator.tag('q'))
const timeline = HtmlLocator.role('region', { name: 'Conversation timeline' })

const agentTimeline: ReadonlyArray<TimelineEntry> = [
  { _tag: 'Message', role: 'User', text: 'Use metric.', sentAt: null, sequence: 4 },
  {
    _tag: 'Work',
    sequence: 5,
    steps: [
      {
        _tag: 'Tool',
        sequence: 5,
        name: 'decide',
        kind: 'Other',
        target: '',
        status: 'Completed',
        startedAt: null,
        finishedAt: null,
      },
    ],
    open: false,
    startedAt: null,
    finishedAt: null,
  },
  { _tag: 'Message', role: 'Assistant', text: 'Done.', sentAt: null, sequence: 7, final: true },
]

const agentProposal = {
  ...proposal,
  id: 'agent-proposal',
  author: 'Agent',
  source: { ...source, sequence: 6 },
  choice: 'Use litres',
  quote: null,
} satisfies DecisionProposal

test('shows an agent draft without a quote and preserves its provenance after edited approval', () =>
  run(
    Effect.gen(function* () {
      const { play, push, reply, updates } = yield* mountDecisionApp({ timeline: agentTimeline })

      yield* push({ ...snapshot, proposal: agentProposal })

      yield* play.expect(card).toHaveText(/Drafted by the agent.*Use litres/su)

      yield* play.expect(quotation).toBeAbsent()

      yield* play.expect(card).toHaveText(/^(?!.*[“”]|.*null|.*Based on user input).*$/su)

      yield* play.click(Locator.inside(card, button('Edit')))

      yield* play.expect(card).toHaveText(/Drafted by the agent/u)

      yield* play.type(HtmlLocator.label('Decision'), 'Use millilitres')

      yield* play.click(Locator.inside(card, button('Approve')))

      expect(updates).toEqual([
        {
          project: '/work/shop',
          thread,
          version: 'v1',
          change: {
            _tag: 'Accept',
            id: 'agent-proposal',
            text: { choice: 'Use millilitres', instead: 'feet', why: 'Consistent scaling' },
          },
        },
      ])

      yield* reply({
        ...snapshot,
        version: 'v2',
        proposal: null,
        decisions: [
          {
            ...standing,
            author: 'Agent',
            source: agentProposal.source,
            choice: 'Use millilitres',
          },
        ],
      })

      yield* play.expect(card).toBeAbsent()

      yield* play.click(
        Locator.inside(timeline, HtmlLocator.role('button', { name: /Use millilitres/u })),
      )

      yield* play.expect(timeline).toHaveText(/Done\..*Drafted by the agent.*This thread · #6 ·/su)
    }),
  ))

test('quotes human input for both legacy and explicit proposals and dismisses the current card', () =>
  run(
    Effect.gen(function* () {
      const { play, push, reply, updates } = yield* mountDecisionApp()

      yield* push(snapshot)

      yield* play.expect(card).toHaveText(/Based on user input: Use metric\./u)

      yield* play.expect(quotation).toHaveText('Use metric.')

      yield* push({
        ...snapshot,
        proposal: { ...proposal, id: 'user-proposal', author: 'User' },
      })

      yield* play.expect(card).toHaveText(/Based on user input: Use metric\./u)

      yield* play.expect(quotation).toHaveText('Use metric.')

      yield* play.click(Locator.inside(card, button('Dismiss')))

      expect(updates.map(({ change }) => change)).toEqual([
        { _tag: 'Dismiss', id: 'user-proposal' },
      ])

      yield* reply({ ...snapshot, proposal: null })

      yield* play.expect(card).toBeAbsent()
    }),
  ))
