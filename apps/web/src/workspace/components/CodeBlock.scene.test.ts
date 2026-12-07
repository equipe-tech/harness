import { test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { CodeBlockMessage, CodeBlockNoDeps, CopyCode, HideCopyNotice } from './CodeBlock.ts'

const copyButton = HtmlLocator.role('button')

test('confirms a copy until its notice elapses, and an earlier notice keeps the latest result', () => {
  HtmlScene.start(CodeBlockNoDeps, { language: 'ts', code: 'const steps = saved.steps\n' })
    .expect(copyButton)
    .toHaveText('Copy')
    .click(copyButton)
    .resolve(CopyCode, CodeBlockMessage.SettledCopy({ copy: 1, copied: true }))
    .expect(copyButton)
    .toHaveText('Copied')
    .keepPending(HideCopyNotice)
    .click(copyButton)
    .expect(copyButton)
    .toHaveText('Copy')
    .resolve(CopyCode, CodeBlockMessage.SettledCopy({ copy: 2, copied: false }))
    .expect(copyButton)
    .toHaveText('Copy failed')
    .resolve(HideCopyNotice, CodeBlockMessage.ElapsedCopyNotice({ copy: 1 }))
    .expect(copyButton)
    .toHaveText('Copy failed')
    .resolve(HideCopyNotice, CodeBlockMessage.ElapsedCopyNotice({ copy: 2 }))
    .expect(copyButton)
    .toHaveText('Copy')
})

test('keeps the notice of the latest copy when an earlier copy settles after it', () => {
  HtmlScene.start(CodeBlockNoDeps, { language: 'ts', code: 'const steps = saved.steps\n' })
    .click(copyButton)
    .keepPending(CopyCode)
    .click(copyButton)
    .resolve(CopyCode, CodeBlockMessage.SettledCopy({ copy: 2, copied: true }))
    .expect(copyButton)
    .toHaveText('Copied')
    .resolve(CopyCode, CodeBlockMessage.SettledCopy({ copy: 1, copied: false }))
    .expect(copyButton)
    .toHaveText('Copied')
})

test('colors a known language and keeps an unknown one as plain text', () => {
  HtmlScene.start(CodeBlockNoDeps, { language: 'js', code: 'const steps = 1' })
    .expect(Locator.className('syntax-keyword'))
    .toHaveCount(2)
    .expect(Locator.className('syntax-constant'))
    .toHaveCount(2)

  HtmlScene.start(CodeBlockNoDeps, { language: 'brainfuck', code: 'const steps = 1' })
    .expect(Locator.className('syntax-keyword'))
    .toBeAbsent()
    .expect(Locator.tag('code'))
    .toHaveText('const steps = 1')
})
