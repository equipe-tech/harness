import { test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { FollowTimeline, JumpToLatest } from './JumpToLatest.ts'

const progress = { sequence: 7, streamed: 120, notice: null }

const jumpButton = HtmlLocator.role('button', { name: /^Jump to latest/u })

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
