import { beforeAll, expect, test } from 'bun:test'

import { waitFor } from './Conversation.window.test-utils.ts'

let fixture: string
let pageUrl: string

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./MathFormula.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing math fixture bundle')
  }

  const css = await Bun.file(new URL('../../math.css', import.meta.url)).text()

  pageUrl =
    'data:text/html,' +
    encodeURIComponent(`<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-math'">
    <style nonce="math">${css}</style><body>`)

  fixture = await bundle.text()
})

test('renders native math, preserves selection and restores literal source on rejected updates', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360 })

  await page.navigate(pageUrl)

  await page.evaluate(`(() => { ${fixture} })()`)

  const read = () =>
    page.evaluate(`(() => {
    const selection = getSelection()
    selection.selectAllChildren(document.querySelector('p'))
    const inline = document.querySelector('p .math-typeset').shadowRoot
    const display = document.querySelector('.math-display .math-typeset').shadowRoot
    return {
      inline: inline.querySelector('math')?.namespaceURI ?? null,
      display: display.querySelector('math[display=block] mfrac')?.namespaceURI ?? null,
      unsafe: [document.body, inline, display].some(root => root.querySelector('[style], [href], [src], script')),
      selection: selection.toString()
    }
  })()`)

  const namespace = 'http://www.w3.org/1998/Math/MathML'

  const shows = (source: string, typeset: boolean) =>
    waitFor(
      page,
      `(() => {
      const root = document.querySelector('p .math-typeset')?.shadowRoot
      return document.querySelector('.math-display .math-typeset')?.shadowRoot?.querySelector('math') &&
        document.querySelector('p .math-source').textContent === ${JSON.stringify(source)} &&
        root && (root.querySelector('math') !== null) === ${typeset}
    })()`,
    )

  expect(await shows('$x^2$', true)).toBe(true)

  expect(await read()).toEqual({
    inline: namespace,
    display: namespace,
    unsafe: false,
    selection: 'A $x^2$.',
  })

  const change = async (tex: string, typeset: boolean) => {
    await page.evaluate(`(() => {
      const input = document.querySelector('input')
      input.value = ${JSON.stringify(tex)}
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)

    expect(await shows('$' + tex + '$', typeset)).toBe(true)

    return read()
  }

  for (const tex of [
    String.raw`\href{https://example.org}{link}`,
    String.raw`\frac{<img src=x>}`,
    'x'.repeat(4097),
  ]) {
    await change('z', true)

    expect(await change(tex, false)).toEqual({
      inline: null,
      display: namespace,
      unsafe: false,
      selection: 'A $' + tex + '$.',
    })
  }

  expect(await change(String.raw`\pmb{y}`, true)).toEqual({
    inline: namespace,
    display: namespace,
    unsafe: false,
    selection: String.raw`A $\pmb{y}$.`,
  })
})
