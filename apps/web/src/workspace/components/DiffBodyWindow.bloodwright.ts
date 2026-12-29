import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./DiffBodyWindow.fixture.ts'), {
  extraCss:
    'body { margin: 0 } .diff-scroll { height: 400px; overflow: auto } .content { display: block; box-sizing: border-box; height: 1000px }',
})

const mounted = `[...document.querySelectorAll('.content')].map(node => node.ariaLabel).join()`

test.use({ viewport: { width: 600, height: 400 } })

test('mounts only the files near the viewport and keeps the height, the focus and the open editor', async ({
  page,
}) => {
  await open(page, { head: '<title>Diff</title>' })

  await until(page, `${mounted} === '0,1'`)

  await page.evaluate(`document.querySelector('.content').focus({ preventScroll: true })`)

  for (const index of [5, 10, 15]) {
    await page.evaluate(
      `document.querySelectorAll('.diff-body')[${index}].scrollIntoView({ block: 'start' })`,
    )

    await until(page, `${mounted}.split(',').includes('${index}')`)
  }

  await until(page, `!${mounted}.split(',').some(name => name === '5' || name === '10')`)

  expect(await page.evaluate(`${mounted}.split(',').slice(0, 2)`)).toEqual(['0', '1'])

  expect(
    await page.evaluate(
      `document.querySelectorAll('.diff-body')[5].getBoundingClientRect().height`,
    ),
  ).toBe(1000)
})
