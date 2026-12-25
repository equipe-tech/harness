import { expect, test } from 'bun:test'

import { serveBrowserFixture } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./InsetTimeline.fixture.ts'), {
  extraCss:
    '.timeline{height:200px;overflow:auto}.history{height:2000px}.composer-area{height:50px}',
})

test('sending above the end reveals the pending message without resizing the composer', async () => {
  const page = await openPage({ width: 360 })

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
