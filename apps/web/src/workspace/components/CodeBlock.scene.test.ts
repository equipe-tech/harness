import { expect, test } from 'bun:test'

import { View } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Scene } from 'effect/ui/testing'

import { CodeBlock } from './CodeBlock.ts'
import { CopyButton } from './CopyButton.ts'

test('reuses streaming code across wrap changes but not for a saved block', () => {
  const store = { lazy: undefined }

  const render = (wrapLines: boolean, streaming: boolean, code = 'const count = 3') => {
    const props = { language: 'ts', code, streaming }
    const model = { wrapLines }
    const view = CodeBlock.view(model, props, undefined, undefined, undefined, undefined, store)

    return View.nodes(view).find((node) => node._tag === 'Element' && node.tag === 'code')
  }

  const draft = render(false, true)

  expect(draft && View.textOf(draft)).toBe('const count = 3')

  expect(render(true, true)).toBe(draft)

  const updated = render(true, true, 'const count = 35')

  expect(updated && View.textOf(updated)).toBe('const count = 35')

  expect(render(true, false, 'const count = 35')).not.toBe(updated)
})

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
