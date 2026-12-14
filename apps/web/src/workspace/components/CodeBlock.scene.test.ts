import { expect, test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Scene } from 'effect/ui/testing'

import { CodeBlock } from './CodeBlock.ts'
import { CopyButton } from './CopyButton.ts'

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

test('keeps wrapping selected as code streams in and copies the unmodified source', () => {
  const wrap = HtmlLocator.role('button', { name: 'Wrap lines' })
  const pre = Locator.tag('pre')
  const scene = HtmlScene.start(CodeBlock, { language: 'js', code: 'const name' })

  scene
    .expect(wrap)
    .toHaveAttribute('aria-pressed', 'false')
    .click(wrap)
    .props({ language: 'js', code: 'const name = "Ada"\n' })
    .expect(wrap)
    .toHaveAttribute('aria-pressed', 'true')
    .expect(pre)
    .toHaveAttribute('data-wrap', '')
    .expect(pre)
    .toHaveAttribute('tabindex', '0')
    .expect(Locator.className('syntax-string'))
    .toHaveText('"Ada"')

  expect(Scene.children(scene.view, CopyButton)[0]?.props).toMatchObject({
    text: 'const name = "Ada"\n',
  })

  scene
    .click(wrap)
    .expect(wrap)
    .toHaveAttribute('aria-pressed', 'false')
    .expect(pre)
    .toHaveAttribute('data-wrap', false)
})
