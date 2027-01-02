import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./BoardBody.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'room-members', 'room-log', 'board-panel'],
  extraCss: 'main { height: 100dvh; display: grid; grid-template-rows: minmax(0, 1fr) auto; }',
})

const row = (label: string) => `document.querySelector('[aria-label="Port the parser, ${label}"]')`

test('a focused task keeps the keyboard while it moves to the folded ones, and folds once left', async () => {
  const page = await openPage({ width: 420, height: 800 })

  expect(await waitFor(page, `!!${row('In progress')}`)).toBe(true)

  await page.evaluate(`${row('In progress')}.focus()`)

  await page.evaluate("document.getElementById('move').click()")

  expect(await waitFor(page, `document.activeElement === ${row('Finished')}`)).toBe(true)

  await page.press('Tab')

  expect(
    await page.evaluate(
      `document.activeElement === ${row('Finished')}?.parentElement.querySelector('.board-person')`,
    ),
  ).toBe(true)

  await page.evaluate("document.getElementById('move').focus()")

  expect(await waitFor(page, `${row('Finished')} === null`)).toBe(true)
})

test.each([320, 390, 420, 640])('a full board of unbroken text fits %d pixels', async (width) => {
  const page = await openPage({ width, height: 800, body: '<body data-full>' })

  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  })

  expect(await waitFor(page, `!!${row('In progress')}`)).toBe(true)

  expect(
    await page.evaluate(`(() => {
      const board = document.querySelector('.board')
      const edge = board.getBoundingClientRect()
      const outside = [...board.querySelectorAll('button, h3, p, dd')].filter((node) => {
        const { left, right, width } = node.getBoundingClientRect()
        return width === 0 || left < edge.left || right > edge.right
      })
      const label = document.createRange()
      const note = board.querySelector('.board-reviewer')
      label.setStart(note.firstChild, 0)
      label.setEndBefore(note.querySelector('.board-person'))
      const reviewer = board.querySelector('.board-reviewer > .board-person')
      return {
        width: innerWidth,
        label: [label.toString(), new Set([...label.getClientRects()].map(({ top }) => top)).size === 1],
        reviewer: reviewer.getBoundingClientRect().left >= label.getBoundingClientRect().right && reviewer.clientWidth > innerWidth / 2,
        tasks: board.querySelectorAll('.board-task').length,
        overflow: board.scrollWidth - board.clientWidth,
        outside: outside.map((node) => node.textContent.slice(0, 40)),
        scrolls: board.scrollHeight > board.clientHeight && document.documentElement.scrollHeight <= innerHeight,
        firstLine: board.querySelector('dd').innerText.split('\\n')[0],
      }
    })()`),
  ).toEqual({
    width,
    label: ['Reviewer: ', true],
    reviewer: true,
    tasks: 128,
    overflow: 0,
    outside: [],
    scrolls: true,
    firstLine: 'First line',
  })
})
