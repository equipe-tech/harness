import { expect, test } from 'bun:test'

import { Effect } from 'effect'
import { View } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Scene } from 'effect/ui/testing'

import { tokenizingWorker } from '../code-highlight.fixture.ts'
import { HighlightCode, makeCodeHighlighter } from '../code-highlight.ts'
import { codeRuns } from '../code-tokenizer.ts'
import { CodeBlock } from './CodeBlock.ts'
import { CopyButton } from './CopyButton.ts'

const colorsOf = (source: string) => [
  { language: 'typescript', source, runs: codeRuns('typescript', source) },
]

test('reuses unchanged code across wrap changes', () => {
  const store = { lazy: undefined }

  const render = (wrapLines: boolean, code = 'const count = 3') => {
    const props = { language: 'ts', code }
    const model = { wrapLines, colored: [] }
    const view = CodeBlock.view(model, props, undefined, undefined, undefined, undefined, store)

    return View.nodes(view).find((node) => node._tag === 'Element' && node.tag === 'code')
  }

  const draft = render(false)

  expect(draft && View.textOf(draft)).toBe('const count = 3')

  expect(render(true)).toBe(draft)

  const updated = render(true, 'const count = 35')

  expect(updated && View.textOf(updated)).toBe('const count = 35')
})

test('colors a known language and keeps an unknown one as plain text', () => {
  HtmlScene.start(CodeBlock, { language: 'js', code: 'const steps = 1' })
    .expect(Locator.tag('code'))
    .toHaveText('const steps = 1')
    .expect(Locator.className('syntax-keyword'))
    .toBeAbsent()
    .mounted(HighlightCode, colorsOf('const steps = 1'))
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
    .mounted(HighlightCode, colorsOf('const name'))
    .click(wrap)
    .props({ language: 'js', code: 'const name = "Ada"\n' })
    .expect(wrap)
    .toHaveAttribute('aria-pressed', 'true')
    .expect(pre)
    .toHaveAttribute('data-wrap', '')
    .expect(pre)
    .toHaveAttribute('tabindex', '0')
    .mounted(HighlightCode, colorsOf('const name = "Ada"'))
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

test('opens a saved block with the colors its draft already had', async () => {
  const highlight = makeCodeHighlighter(() => tokenizingWorker())

  await Effect.runPromise(highlight({ language: 'typescript', sources: ['const draft = 1'] }))

  HtmlScene.start(CodeBlock, { language: 'ts', code: 'const draft = 1\nconst saved = 2' })
    .expect(Locator.className('syntax-constant'))
    .toHaveCount(2)
})
