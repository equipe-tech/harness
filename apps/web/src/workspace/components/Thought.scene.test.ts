import { test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { MeasureLines, Thought } from './Thought.ts'

const text = 'The saved dossier keeps completedSteps, but the empty draft wins.'

const fold = HtmlLocator.role('button')

test('folds a thought only after it measures longer than four lines and names its full length', () => {
  HtmlScene.start(Thought, { text })
    .expectMount(MeasureLines({ text }))
    .expect(Locator.className('thought-text'))
    .toHaveAttribute('data-folded', false)
    .mounted(MeasureLines, 4)
    .expect(fold)
    .toBeAbsent()
    .expect(Locator.className('thought-text'))
    .toHaveAttribute('data-folded', false)
    .mounted(MeasureLines, 9)
    .expect(fold)
    .toHaveText('Show all 9 lines')
    .expect(Locator.className('thought-text'))
    .toHaveAttribute('data-folded', '')
    .click(fold)
    .expect(fold)
    .toHaveText('Show less')
    .expect(Locator.className('thought-text'))
    .toHaveAttribute('data-folded', false)
})
