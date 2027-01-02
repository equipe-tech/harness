import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./Conversation.window.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
  extraCss: 'main.sheet { height: 100dvh; }',
})

test.describe('on a narrow sheet', () => {
  test.use({ viewport: { width: 360, height: 640 } })

  test('keeps a cut URL inert until keyboard expansion and preserves the full link across scrolling', async ({
    page,
  }) => {
    await open(page, { head: '<title>Prompts</title>', body: '<body data-long-prompts>' })

    await page.evaluate(`(() => {
      window.timeline = document.querySelector('.timeline')
      window.middle = () => [...timeline.querySelectorAll('.prompt-fold')].find(node => {
        const { top, bottom } = node.getBoundingClientRect()
        return top > 40 && bottom < timeline.clientHeight - 40
      })
      timeline.scrollTop = timeline.scrollHeight / 2
    })()`)

    await until(page, 'middle()')

    await page.evaluate(`(() => {
      window.fold = middle()
      window.bubble = document.getElementById(fold.getAttribute('aria-controls'))
      fold.focus()
    })()`)

    expect(await page.evaluate('fold.ariaExpanded === "false" && !bubble.querySelector("a")')).toBe(
      true,
    )

    expect(await page.evaluate('bubble.textContent.endsWith("https://example.org/…")')).toBe(true)

    await page.keyboard.press('Enter')

    await until(page, 'fold.ariaExpanded === "true" && bubble.querySelector("a")')

    expect(await page.evaluate('bubble.querySelector("a").getAttribute("href")')).toBe(
      'https://example.org/details',
    )

    await page.evaluate('timeline.focus({ preventScroll: true })')

    await page.evaluate('timeline.scrollTop = 0')

    await until(page, 'timeline.querySelector(\'[data-turn="11"]\')')

    expect(await page.evaluate('fold.isConnected && fold.ariaExpanded')).toBe('true')

    await page.evaluate('fold.focus()')

    await page.keyboard.press('Space')

    await until(page, 'fold.ariaExpanded === "false" && !bubble.querySelector("a")')
  })

  test('keeps only the expanded prompt open when the next turn moves it into history', async ({
    page,
  }) => {
    await open(page, { body: '<body data-long-prompts data-completed>' })

    await page.locator('.turn-latest .prompt-fold').click()

    await expect(page.locator('.turn-latest .message-user a')).toHaveCount(1)

    await page.locator('#prompt').click()

    const fold = page.locator('[data-history-window] [data-turn="601"] .prompt-fold')
    const links = page.locator('.message-user a')

    await expect(fold).toHaveCount(1)

    expect(await fold.getAttribute('aria-expanded')).toBe('true')

    expect(await links.count()).toBe(1)

    await fold.click()

    await expect(links).toHaveCount(0)
  })
})

test.describe('on a wide sheet', () => {
  test.use({ viewport: { width: 1060, height: 720 } })

  test('carries wrapping only to the matching saved block, not the next draft', async ({
    page,
  }) => {
    await open(page, { body: '<body data-code data-count="1">' })

    const wraps = page.locator('.turn-latest').getByLabel('Wrap lines', { exact: true })

    const choices =
      '[...document.querySelectorAll(\'.turn-latest [aria-label="Wrap lines"]\')].map(button => button.ariaPressed)'

    await wraps.nth(0).click()

    await wraps.nth(1).click()

    await until(page, `${choices}.join() === 'true,true,false'`)

    await page.locator('#save').click()

    await expect(wraps).toHaveCount(6)

    expect(await page.evaluate(choices)).toEqual([
      'false',
      'true',
      'false',
      'false',
      'false',
      'false',
    ])

    await wraps.nth(1).click()

    await until(page, `${choices}.every(value => value === 'false')`)
  })
})
