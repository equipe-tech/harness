import { test } from 'bun:test'

import { HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { CodeBlock } from './CodeBlock.ts'

test('colors a known language and keeps an unknown one as plain text', () => {
  HtmlScene.start(CodeBlock, { language: 'js', code: 'const steps = 1' })
    .expect(Locator.className('syntax-keyword'))
    .toHaveCount(2)
    .expect(Locator.className('syntax-constant'))
    .toHaveCount(2)

  HtmlScene.start(CodeBlock, { language: 'brainfuck', code: 'const steps = 1' })
    .expect(Locator.className('syntax-keyword'))
    .toBeAbsent()
    .expect(Locator.tag('code'))
    .toHaveText('const steps = 1')
})
