import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./Conversation.window.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
  extraCss: 'main.sheet { height: 100dvh; }',
})

test.describe('on a narrow sheet', () => {
  test.use({ viewport: { width: 360, height: 640 } })

  test('keeps an expanded recent thought through both work range changes', async ({ page }) => {
    await open(page, { head: '<title>Range</title>', body: '<body data-count="54" data-thoughts>' })

    await page.evaluate(`(() => {
      window.rangeButton = document.querySelector('.work-range')
      rangeButton.click()
    })()`)

    await until(
      page,
      'rangeButton.ariaExpanded === "false" && document.querySelector(".thought-fold")',
    )

    await page.evaluate(`(() => {
      window.fold = document.querySelector('.thought-fold')
      fold.click()
    })()`)

    await until(page, 'fold.ariaExpanded === "true"')

    await page.locator('.work-range').click()

    await until(
      page,
      'rangeButton.ariaExpanded === "true" && document.querySelector(".work-steps-full [aria-setsize]")',
    )

    expect(await page.evaluate('fold.isConnected && fold.ariaExpanded')).toBe('true')

    await page.locator('.work-range').click()

    await until(page, 'rangeButton.ariaExpanded === "false"')

    expect(await page.evaluate('fold.isConnected && fold.ariaExpanded')).toBe('true')
  })

  test('keeps the focused thought when an append starts windowing the 49th step', async ({
    page,
  }) => {
    await open(page, { head: '<title>Append</title>', body: '<body data-count="48" data-middle>' })

    await page.evaluate('window.list = document.querySelector(".work-steps-full")')

    await until(page, 'list.childElementCount === 48 && list.querySelector(".thought-fold")')

    await page.evaluate(`(() => {
      window.fold = list.querySelector('.thought-fold')
      fold.focus({ preventScroll: true })
      document.querySelector('#append').click()
    })()`)

    await until(page, 'list.textContent.includes("Step 49") && list.childElementCount < 49')

    expect(await page.evaluate('document.activeElement === fold')).toBe(true)
  })

  test('removes virtual gaps and set positions when the full list shrinks to 48 steps', async ({
    page,
  }) => {
    await open(page, { head: '<title>Shrink</title>', body: '<body data-count="49">' })

    await page.evaluate(`(() => {
      window.list = document.querySelector('.work-steps-full')
      list.scrollTop = list.scrollHeight / 2
    })()`)

    await until(page, 'list.textContent.includes("file-26.ts") && list.childElementCount < 49')

    await page.locator('#remove').click()

    await until(page, 'list.childElementCount === 48')

    expect(
      await page.evaluate(`[...list.children].every((row, index) =>
    index === 0 || row.offsetTop === list.children[index - 1].offsetTop + list.children[index - 1].offsetHeight
  )`),
    ).toBe(true)

    expect(await page.evaluate('list.querySelector("[aria-posinset], [aria-setsize]")')).toBe(null)
  })

  test('finds the first Tab stop past batches of short thoughts without scrolling', async ({
    page,
  }) => {
    await open(page, { head: '<title>First thought</title>', body: '<body data-middle>' })

    await page.evaluate(`(() => {
      window.list = document.querySelector('.work-steps-full')
      list.focus()
    })()`)

    await until(page, 'list.querySelector(".thought-fold")')

    expect(await page.evaluate('list.scrollTop')).toBe(0)

    await page.keyboard.press('Tab')

    expect(
      await page.evaluate('document.activeElement === list.querySelector(".thought-fold")'),
    ).toBe(true)

    expect(await page.evaluate('list.childElementCount < 50')).toBe(true)
  })

  test('tabs in both directions through sparse thought controls without mounting every work step', async ({
    page,
  }) => {
    await open(page, { head: '<title>Thoughts</title>', body: '<body data-thoughts>' })

    await page.evaluate(`(() => {
      window.list = document.querySelector('.work-steps-full')
      window.thought = position => list.querySelector('[aria-posinset="' + position + '"] .thought-fold')
      window.focused = position => document.activeElement === thought(position)
    })()`)

    await until(page, 'thought(1)')

    await page.evaluate('thought(1).focus()')

    await page.keyboard.press('Tab')

    await until(page, 'focused(51)')

    await page.keyboard.press('Enter')

    await until(page, 'thought(51).ariaExpanded === "true"')

    await page.keyboard.press('Tab')

    await until(page, 'focused(101)')

    await page.keyboard.press('Shift+Tab')

    await until(page, 'focused(51) && thought(51).ariaExpanded === "true"')

    expect(await page.evaluate('list.childElementCount < 50')).toBe(true)
  })

  test('keeps an explicit work expansion when a new prompt moves the block into history', async ({
    page,
  }) => {
    await open(page, { head: '<title>New prompt</title>', body: '<body data-completed>' })

    await page.locator('.turn-latest .work-summary').click()

    await until(page, 'document.querySelector(".turn-latest .work-steps-full")')

    await page.locator('#prompt').click()

    const block =
      'document.querySelector(\'[data-history-window] [data-turn="601"] .work-summary\')'

    await until(page, block)

    expect(await page.evaluate(`${block}.ariaExpanded`)).toBe('true')

    await page.evaluate(`${block}.click()`)

    await until(page, `${block}.ariaExpanded === "false"`)
  })

  test('scrolls full work on a narrow sheet, follows an append at the bottom and leaves a reader in place', async ({
    page,
  }) => {
    await open(page, { head: '<title>Steps</title>' })

    await page.evaluate(`(() => {
      window.list = document.querySelector('.work-steps-full')
      window.append = document.querySelector('#append')
      window.atEnd = () => list.scrollHeight - list.clientHeight - list.scrollTop < 1
      list.scrollTop = list.scrollHeight
    })()`)

    await until(page, 'atEnd() && list.textContent.includes("file-147.ts")')

    expect(await page.evaluate('list.childElementCount < 50')).toBe(true)

    await page.locator('#append').click()

    await until(page, 'atEnd() && list.textContent.includes("file-150.ts")')

    await page.evaluate('list.scrollTop = list.scrollHeight / 2')

    await until(page, 'list.textContent.includes("file-76.ts")')

    const position = await page.evaluate('list.scrollTop')

    await page.locator('#append').click()

    await until(page, 'list.textContent.includes("file-151.ts")')

    expect(await page.evaluate('list.scrollTop')).toBe(position)
  })

  test('follows an append while a step above shrinks, and keeps a reader who scrolls in the same frame', async ({
    page,
  }) => {
    await open(page, { head: '<title>Shrinking step</title>' })

    await page.evaluate(`(() => {
      window.list = document.querySelector('.work-steps-full')
      window.row = (file) => [...list.children].find(node => node.textContent.includes(file))
      window.atEnd = () => list.scrollHeight - list.clientHeight - list.scrollTop < 1
      list.scrollTop = list.scrollHeight
    })()`)

    await until(page, 'atEnd() && row("file-139.ts") && !row("file-130.ts")')

    await page.evaluate(`(() => {
      const step = row('file-139.ts')
      const before = list.scrollTop
      step.style.cssText = 'min-height: 0; height: 4px'
      window.moved = list.scrollTop < before
      document.querySelector('#append').click()
    })()`)

    await until(page, 'moved && atEnd() && row("file-150.ts")')

    await page.evaluate(`requestAnimationFrame(() => {
      list.scrollTop = list.scrollHeight / 2
      window.place = list.scrollTop
      document.querySelector('#append').click()
    })`)

    await until(page, 'row("file-151.ts") && row("file-76.ts")')

    expect(await page.evaluate('list.scrollTop - place')).toBe(0)
  })
})
