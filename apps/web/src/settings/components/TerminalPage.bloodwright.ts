import { test } from 'bloodwright-core/runner'

import { fixturePage, until } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./TerminalPage.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'terminal'],
})

const withoutWebgl = `HTMLCanvasElement.prototype.getContext = new Proxy(
  HTMLCanvasElement.prototype.getContext,
  { apply: (get, canvas, args) => (args[0] === 'webgl2' ? null : Reflect.apply(get, canvas, args)) },
)`

test.use({ viewport: { width: 900, height: 800 } })

test('keeps the sample text in the preview and redraws it at the chosen size', async ({ page }) => {
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: withoutWebgl })

  await open(page)

  const rows = "document.querySelector('.terminal-sample .xterm-rows')"

  const drawnAt = (size: string, timeoutMs?: number) =>
    until(
      page,
      `${rows}?.textContent.includes('storefront') && getComputedStyle(${rows}).fontSize === '${size}'`,
      timeoutMs,
    )

  await drawnAt('12px', 30_000)

  await page.evaluate(`(() => {
    const range = document.querySelector('#terminal-fontSize')
    range.value = '18'
    range.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)

  await drawnAt('18px')
})
