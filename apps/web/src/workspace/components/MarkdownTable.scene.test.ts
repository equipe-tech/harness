import { test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { MarkdownTable, MeasureTableOverflow } from './MarkdownTable.ts'

test('adds a named table scroll stop only while the table overflows', () => {
  const wrapper = Locator.className('markdown-table')
  const region = HtmlLocator.role('region', { name: 'Scrollable table' })

  HtmlScene.start(MarkdownTable, {})
    .expect(wrapper)
    .toHaveAttribute('tabindex', false)
    .mounted(MeasureTableOverflow, true)
    .expect(region)
    .toHaveAttribute('tabindex', '0')
    .expect(Locator.inside(region, Locator.tag('table')))
    .toExist()
    .mounted(MeasureTableOverflow, false)
    .expect(wrapper)
    .toHaveAttribute('tabindex', false)
    .expect(region)
    .toBeAbsent()
})
