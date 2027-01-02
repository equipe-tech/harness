import { expect, test } from 'bloodwright-core/runner'

import { fixturePage } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./InsetTimeline.fixture.ts'), {
  extraCss:
    '.timeline{height:200px;overflow:auto}.history{height:2000px}.composer-area{height:50px}',
})

test.use({ viewport: { width: 360, height: 600 } })

test('sending above the end reveals the pending message without resizing the composer', async ({
  page,
}) => {
  await open(page)

  const visible = await page.evaluate(`new Promise(resolve => {
    const timeline = document.querySelector('.timeline')
    timeline.scrollTop = 100
    const above = timeline.scrollTop + timeline.clientHeight < timeline.scrollHeight
    document.querySelector('button').click()
    const deadline = performance.now() + 2000
    const check = () => {
      const row = timeline.querySelector('[role=status]')?.getBoundingClientRect()
      const box = timeline.getBoundingClientRect()
      if (row && row.top >= box.top && row.bottom <= box.bottom) resolve(above)
      else if (performance.now() > deadline) resolve(false)
      else requestAnimationFrame(check)
    }
    check()
  })`)

  expect(visible).toBe(true)
})
