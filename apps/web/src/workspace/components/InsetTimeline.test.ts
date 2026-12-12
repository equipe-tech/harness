import { beforeAll, expect, test } from 'bun:test'

let fixture: string

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./InsetTimeline.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing timeline fixture bundle')
  }

  fixture = await bundle.text()
})

test('sending above the end reveals the pending message without resizing the composer', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360 })

  await page.navigate(
    'data:text/html,<style>.timeline{height:200px;overflow:auto}.history{height:2000px}.composer-area{height:50px}</style>',
  )

  await page.evaluate(`(() => { ${fixture} })()`)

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
