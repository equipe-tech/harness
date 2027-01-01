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

test.each([
  {
    change: 'an appended chunk',
    apply: `const node = document.createElement('strong'); node.textContent = ' It ran twice.'; paragraph.append(node)`,
    visible: 158,
    length: 172,
  },
  {
    change: 'a replaced ending of the same length',
    apply: "paragraph.lastChild.data = paragraph.lastChild.data.replace('the fix.', 'the bug.')",
    visible: 154,
    length: 158,
  },
])('hides only the new text of $change in a settled reply', async ({ apply, visible, length }) => {
  const page = await openPage({ width: 600, height: 160, reducedMotion: 'no-preference' })

  const settled =
    'CSS.highlights.size > 0 && [...CSS.highlights.values()].every(({ size }) => size === 0)'

  expect(await waitFor(page, "document.body.hasAttribute('data-hidden')")).toBe(true)

  expect(await waitFor(page, settled)).toBe(true)

  const first = await page.evaluate<number>(`new Promise((resolve) => {
    const paragraph = document.querySelector('p')
    const place = ({ startContainer, startOffset }) => {
      const before = document.createRange()
      before.setStart(paragraph, 0)
      before.setEnd(startContainer, startOffset)
      return before.toString().length
    }
    new MutationObserver((_, observer) => {
      observer.disconnect()
      resolve(Math.min(...[...CSS.highlights.values()].flatMap((marks) => [...marks].map(place))))
    }).observe(paragraph, { childList: true, characterData: true, subtree: true })
    ${apply}
  })`)

  expect(first).toBe(visible)

  expect(await waitFor(page, settled)).toBe(true)

  expect(await page.evaluate("document.querySelector('p').textContent.length")).toBe(length)
})
