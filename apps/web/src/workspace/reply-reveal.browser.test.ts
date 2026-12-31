import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./reply-reveal.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

test('writes a reply across its formatting while the full text stays readable', async () => {
  const page = await openPage({ width: 600, height: 160, reducedMotion: 'no-preference' })

  expect(await waitFor(page, "document.body.hasAttribute('data-hidden')")).toBe(true)

  expect(await page.evaluate("document.querySelector('p').textContent.length")).toBe(158)

  expect(
    await waitFor(
      page,
      'CSS.highlights.size > 0 && [...CSS.highlights.values()].every(({ size }) => size === 0)',
    ),
  ).toBe(true)
})

test('shows a reply at once with reduced motion', async () => {
  const page = await openPage({ width: 600, height: 160, reducedMotion: 'reduce' })

  expect(await waitFor(page, "document.querySelector('p') !== null")).toBe(true)

  expect(await page.evaluate('CSS.highlights.size')).toBe(0)
})
