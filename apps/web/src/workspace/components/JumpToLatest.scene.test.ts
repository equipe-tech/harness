import { test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { FollowTimeline, JumpToLatest } from './JumpToLatest.ts'

const progress = { sequence: 7, streamed: 120, notice: null }

const jumpButton = HtmlLocator.role('button', { name: /^Jump to latest/u })

const named = (name: string) => HtmlLocator.role('button', { name })

test('offers a jump while following is paused and hides it when the jump reaches the end', () => {
  HtmlScene.start(JumpToLatest, { progress })
    .expectMount(FollowTimeline({ jump: 0, progress }))
    .expect(jumpButton)
    .toBeAbsent()
    .mounted(FollowTimeline, 'Paused')
    .mounted(FollowTimeline, 'Missed')
    .expect(jumpButton)
    .toExist()
    .click(jumpButton)
    .expectMount(FollowTimeline({ jump: 1, progress }))
    .expect(jumpButton)
    .toHaveAttribute('data-unseen', '')
    .mounted(FollowTimeline, 'Resumed')
    .expect(jumpButton)
    .toBeAbsent()
})

test('marks content that arrived while paused until the reader returns to the end', () => {
  HtmlScene.start(JumpToLatest, { progress })
    .mounted(FollowTimeline, 'Paused')
    .expect(jumpButton)
    .toHaveAttribute('data-unseen', false)
    .mounted(FollowTimeline, 'Missed')
    .expect(jumpButton)
    .toHaveAttribute('data-unseen', '')
    .mounted(FollowTimeline, 'Resumed')
    .expect(jumpButton)
    .toBeAbsent()
    .mounted(FollowTimeline, 'Paused')
    .expect(jumpButton)
    .toHaveAttribute('data-unseen', false)
})

test('names the unseen mark for screen readers', () => {
  HtmlScene.start(JumpToLatest, { progress })
    .mounted(FollowTimeline, 'Paused')
    .expect(named('Jump to latest'))
    .toExist()
    .mounted(FollowTimeline, 'Missed')
    .expect(named('Jump to latest, new content'))
    .toExist()
})
