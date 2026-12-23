import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./DiffBodyWindow.fixture.ts'), {
  extraCss:
    'body { margin: 0 } .diff-scroll { height: 400px; overflow: auto } .content { display: block; box-sizing: border-box; height: 1000px }',
})

const mounted = `[...document.querySelectorAll('.content')].map(node => node.ariaLabel).join()`

test('mounts only the files near the viewport and keeps the height, the focus and the open editor', async () => {
  const page = await openPage({ width: 600, height: 400, head: '<title>Diff</title>' })

  expect(await waitFor(page, `${mounted} === '0,1'`)).toBe(true)

  await page.evaluate(`document.querySelector('.content').focus({ preventScroll: true })`)

  for (const index of [5, 10, 15]) {
    await page.evaluate(
      `document.querySelectorAll('.diff-body')[${index}].scrollIntoView({ block: 'start' })`,
    )

    expect(await waitFor(page, `${mounted}.split(',').includes('${index}')`)).toBe(true)
  }

  expect(
    await waitFor(page, `!${mounted}.split(',').some(name => name === '5' || name === '10')`),
  ).toBe(true)

  expect(await page.evaluate(`${mounted}.split(',').slice(0, 2)`)).toEqual(['0', '1'])

  expect(
    await page.evaluate(
      `document.querySelectorAll('.diff-body')[5].getBoundingClientRect().height`,
    ),
  ).toBe(1000)
})
