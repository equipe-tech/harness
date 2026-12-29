import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./ComposerContext.fit.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const page = async () => {
  const opened = await openPage({ width: 1000, height: 400 })

  expect(await waitFor(opened, "document.querySelector('.composer-context') !== null")).toBe(true)

  await opened.evaluate(`(() => {
    const strip = document.querySelector('.composer-context')

    window.settled = () =>
      new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))

    window.resize = async (width) => {
      document.body.style.width = width + 'px'

      await settled()
    }

    window.shown = () =>
      [...strip.querySelectorAll('.truncate, .model-usage-percent')]
        .filter((label) => label.getBoundingClientRect().width > 1)
        .map((label) => label.textContent)

    window.onOneLine = () => {
      const rows = [...strip.querySelectorAll('.icon')].map((icon) => {
        const { top, height } = icon.getBoundingClientRect()

        return Math.round(top + height / 2)
      })

      return new Set(rows).size === 1 && strip.scrollWidth === strip.clientWidth
    }
  })()`)

  return opened
}

const everyName = [
  'serra-corretora',
  'fix/responsive-data-line-wrapping',
  '6.2 Sol',
  '61%',
  'studio-macbook-air',
]

test('keeps one line and folds the machine, the project, then the quota as it narrows', async () => {
  const strip = await page()

  const narrowed = await strip.evaluate(`(async () => {
    const steps = []
    const broken = []

    for (let width = 900; width >= 280; width -= 20) {
      await resize(width)

      if (!onOneLine()) broken.push(width)

      if (steps.at(-1)?.join() !== shown().join()) steps.push(shown())
    }

    await resize(900)

    return { steps, broken, widened: shown() }
  })()`)

  expect(narrowed).toEqual({
    steps: [
      everyName,
      ['serra-corretora', 'fix/responsive-data-line-wrapping', '6.2 Sol', '61%'],
      ['fix/responsive-data-line-wrapping', '6.2 Sol', '61%'],
      ['fix/responsive-data-line-wrapping', '6.2 Sol'],
    ],
    broken: [],
    widened: everyName,
  })
})

test('shows the names again when a shorter branch leaves room for them', async () => {
  const strip = await page()

  const switched = await strip.evaluate(`(async () => {
    for (let width = 900; width >= 280 && shown().includes('studio-macbook-air'); width -= 20) {
      await resize(width)
    }

    const long = shown()

    document.querySelector('button').click()

    await settled()

    return { long, short: shown() }
  })()`)

  expect(switched).toEqual({
    long: ['serra-corretora', 'fix/responsive-data-line-wrapping', '6.2 Sol', '61%'],
    short: ['serra-corretora', 'next', '6.2 Sol', '61%', 'studio-macbook-air'],
  })
})
