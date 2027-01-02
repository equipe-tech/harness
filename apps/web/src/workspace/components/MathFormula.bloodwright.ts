import { expect, test } from 'bloodwright-core/runner'

import { bundleUrl, fetchText, serverUrl, until } from '../../bloodwright.test-utils.ts'

test.use({ viewport: { width: 360, height: 600 } })

const pageUrl = (css: string) =>
  `data:text/html,${encodeURIComponent(`<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-math'">
    <style nonce="math">${css}</style><body>`)}`

test('renders native math, preserves selection and restores literal source on rejected updates', async ({
  page,
}) => {
  const [fixture, css] = await Promise.all([
    fetchText(bundleUrl(import.meta.resolve('./MathFormula.fixture.ts'))),
    fetchText(serverUrl('/styles?names=math')),
  ])

  await page.goto(pageUrl(css))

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
    until(
      page,
      `(() => {
        const root = document.querySelector('p .math-typeset')?.shadowRoot
        return document.querySelector('.math-display .math-typeset')?.shadowRoot?.querySelector('math') &&
          document.querySelector('p .math-source').textContent === ${JSON.stringify(source)} &&
          root && (root.querySelector('math') !== null) === ${typeset}
      })()`,
    )

  await shows('$x^2$', true)

  expect(await read()).toEqual({
    inline: namespace,
    display: namespace,
    unsafe: false,
    selection: 'A $x^2$.',
  })

  const change = async (tex: string, typeset: boolean) => {
    await page.locator('input').fill(tex)

    await shows('$' + tex + '$', typeset)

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
