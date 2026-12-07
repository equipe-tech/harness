import { test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { TrackTurns, TurnNavigator } from './TurnNavigator.ts'

const turns = [
  { sequence: 2, prompt: 'Fix the rounding.', reply: 'It rounds once now.' },
  { sequence: 6, prompt: 'Run the tests.', reply: 'They pass.' },
  { sequence: 9, prompt: 'Ship it.', reply: null },
]

const dash = (name: string) => HtmlLocator.role('button', { name })

test('marks the latest turn until the conversation reports the turn in view', () => {
  HtmlScene.start(TurnNavigator, { turns })
    .expectMount(TrackTurns({ turns: 3, jump: null }))
    .expect(dash('Ship it.'))
    .toHaveAttribute('aria-current', 'true')
    .mounted(TrackTurns, 6)
    .expect(dash('Run the tests.'))
    .toHaveAttribute('aria-current', 'true')
    .expect(dash('Ship it.'))
    .toHaveAttribute('aria-current', false)
})

test('jumps again when the same turn is picked twice', () => {
  HtmlScene.start(TurnNavigator, { turns })
    .expectMount(TrackTurns({ turns: 3, jump: null }))
    .click(dash('Fix the rounding.'))
    .expectMount(TrackTurns({ turns: 3, jump: { turn: 2, count: 1 } }))
    .expect(dash('Fix the rounding.'))
    .toHaveAttribute('aria-current', 'true')
    .click(dash('Fix the rounding.'))
    .expectMount(TrackTurns({ turns: 3, jump: { turn: 2, count: 2 } }))
})
