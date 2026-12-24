import { test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { TrackRail, TrackTurns, TurnNavigator, TurnNavigatorMessage } from './TurnNavigator.ts'

const turns = [
  { sequence: 2, prompt: 'Fix the rounding.', reply: 'It rounds once now.' },
  { sequence: 6, prompt: 'Run the tests.', reply: 'They pass.' },
  { sequence: 9, prompt: 'Ship it.', reply: null },
]

const rail = HtmlLocator.role('slider', { name: 'Jump to turn' })

test('jumps again when the same turn is picked twice', () => {
  HtmlScene.start(TurnNavigator, { turns })
    .expectMount(TrackTurns({ turns: 3, jump: null }))
    .mounted(TrackRail, TurnNavigatorMessage.ClickedRail({ offset: 0 }))
    .expectMount(TrackTurns({ turns: 3, jump: { turn: 2, count: 1 } }))
    .expect(rail)
    .toHaveAttribute('aria-valuetext', '1 / 3: Fix the rounding.')
    .mounted(TrackRail, TurnNavigatorMessage.ClickedRail({ offset: 0 }))
    .expectMount(TrackTurns({ turns: 3, jump: { turn: 2, count: 2 } }))
})

test('keeps the turn chosen with the arrow keys while the pointer crosses the rail', () => {
  HtmlScene.start(TurnNavigator, { turns })
    .expectMount(TrackTurns({ turns: 3, jump: null }))
    .expectMount(TrackRail())
    .keydown(rail, 'Home')
    .mounted(TrackRail, TurnNavigatorMessage.PointedRail({ offset: 0.5 }))
    .mounted(TrackRail, TurnNavigatorMessage.PointedRail({ offset: null }))
    .mounted(TrackRail, TurnNavigatorMessage.ClickedRail({ offset: null }))
    .expectMount(TrackTurns({ turns: 3, jump: { turn: 2, count: 1 } }))
})

test('repeats a jump to its target until the timeline settles', () => {
  const passing = TurnNavigatorMessage.ReachedTurns({ inView: { active: 6, first: 6, last: 6 } })
  const activated = TurnNavigatorMessage.ClickedRail({ offset: null })

  HtmlScene.start(TurnNavigator, { turns })
    .expectMount(TrackTurns({ turns: 3, jump: null }))
    .expectMount(TrackRail())
    .keydown(rail, 'Home')
    .mounted(TrackRail, activated)
    .mounted(TrackTurns, passing)
    .mounted(TrackRail, activated)
    .expectMount(TrackTurns({ turns: 3, jump: { turn: 2, count: 2 } }))
    .mounted(TrackTurns, TurnNavigatorMessage.SettledTimeline())
    .mounted(TrackRail, activated)
    .expectMount(TrackTurns({ turns: 3, jump: { turn: 6, count: 3 } }))
})
