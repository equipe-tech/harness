import { expect, test } from 'bun:test'

import { Story } from 'effect/ui/testing'

import {
  ControlTooltip,
  ControlTooltipMessage,
  WaitForHover,
  WaitForNeighbor,
} from './ControlTooltip.ts'

const hovered = (text: string) =>
  ControlTooltipMessage.HoveredControl({ hint: { anchor: text, text, keys: [], disabled: false } })

test('waits on the first control, opens its neighbor at once and waits again after a click', () => {
  const story = Story.start(ControlTooltip, {}).send(hovered('Copy'))

  expect(story.model.shown).toBeNull()

  story.resolve(WaitForHover, ControlTooltipMessage.ElapsedHoverDelay())

  expect(story.model.shown?.text).toBe('Copy')

  story.send(ControlTooltipMessage.LeftControl()).keepPending(WaitForNeighbor)

  expect(story.model.shown).toBeNull()

  story.send(hovered('Archive'))

  expect(story.model.shown?.text).toBe('Archive')

  story.send(ControlTooltipMessage.DismissedTooltip()).send(hovered('Complete'))

  expect(story.model.shown).toBeNull()

  story
    .resolve(WaitForHover, ControlTooltipMessage.ElapsedHoverDelay())
    .send(ControlTooltipMessage.LeftControl())
    .resolve(WaitForNeighbor, ControlTooltipMessage.ElapsedNeighborWindow())
    .send(hovered('Copy'))

  expect(story.model.shown).toBeNull()

  story.keepPending(WaitForHover)
})
