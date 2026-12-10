import { test } from 'bun:test'

import { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { issued } from '../../app-scene.test-utils.ts'
import { CopyText } from '../thread-organization.ts'
import { CopyButtonMessage, CopyButtonNoDeps, HideCopyNotice } from './CopyButton.ts'

const copyButton = HtmlLocator.role('button')

test('confirms a copy until its notice elapses, and an earlier notice keeps the latest result', () => {
  HtmlScene.start(CopyButtonNoDeps, { text: 'const steps = saved.steps\n' })
    .expect(copyButton)
    .toHaveText('Copy')
    .click(copyButton)
    .resolve(CopyText, Component.noop)
    .expect(copyButton)
    .toHaveText('Copied')
    .keepPending(HideCopyNotice)
    .click(copyButton)
    .expect(copyButton)
    .toHaveText('Copy')
    .fail(CopyText, 'Denied')
    .expect(copyButton)
    .toHaveText('Copy failed')
    .resolve(HideCopyNotice, CopyButtonMessage.ElapsedCopyNotice({ copy: 1 }))
    .expect(copyButton)
    .toHaveText('Copy failed')
    .resolve(HideCopyNotice, CopyButtonMessage.ElapsedCopyNotice({ copy: 2 }))
    .expect(copyButton)
    .toHaveText('Copy')
})

test('keeps the notice of the latest copy when an earlier copy settles while it runs', () => {
  HtmlScene.start(CopyButtonNoDeps, { text: 'const steps = saved.steps\n' })
    .click(copyButton)
    .keepPending(CopyText)
    .click(copyButton)
    .fail(CopyText, 'Denied')
    .expect(copyButton)
    .toHaveText('Copy')
    .resolve(CopyText, Component.noop)
    .expect(copyButton)
    .toHaveText('Copied')
})

test('keeps the success notice of the latest copy when an earlier copy fails after it', () => {
  HtmlScene.start(CopyButtonNoDeps, { text: 'const steps = saved.steps\n' })
    .click(copyButton)
    .keepPending(CopyText)
    .props({ text: 'const steps = loaded.steps\n' })
    .click(copyButton)
    .resolve(issued(CopyText.make({ text: 'const steps = loaded.steps\n' })), Component.noop)
    .expect(copyButton)
    .toHaveText('Copied')
    .keepPending(HideCopyNotice)
    .fail(issued(CopyText.make({ text: 'const steps = saved.steps\n' })), 'Denied')
    .expect(copyButton)
    .toHaveText('Copied')
})

test('copies the whole text from a labelled button and announces the result', () => {
  const text = '## Totals\n\nThe fix is **in** `progress.ts`.'

  HtmlScene.start(CopyButtonNoDeps, { text, label: 'Copy message' })
    .click(HtmlLocator.role('button', { name: 'Copy message' }))
    .expectExact(issued(CopyText.make({ text })))
    .resolve(CopyText, Component.noop)
    .expect(HtmlLocator.role('status'))
    .toHaveText('Copied')
})
