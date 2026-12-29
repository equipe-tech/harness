import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./ComposerContext.fit.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const page = async (body = '<body>') => {
  const opened = await openPage({ width: 1000, height: 400, body })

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
      [...strip.querySelectorAll('.truncate, .context-detail, .model-usage-percent')]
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

test('truncates a very long branch on a wide line without folding the other names', async () => {
  const branch = `feature/${'quarterly-reconciliation-'.repeat(12)}`

  const strip = await page(`<body data-branch="${branch}">`)

  const wide = await strip.evaluate(`(async () => {
    await resize(900)

    const label = document.querySelectorAll('.composer-place .truncate')[1]

    return {
      clipped: label.scrollWidth > label.clientWidth,
      readable: label.clientWidth >= 240,
      oneLine: onOneLine(),
      shown: shown(),
    }
  })()`)

  expect(wide).toEqual({
    clipped: true,
    readable: true,
    oneLine: true,
    shown: ['serra-corretora', branch, '6.2 Sol', '61%', 'studio-macbook-air'],
  })
})

test('hides the branch detail only while the line is too narrow for it', async () => {
  const strip = await page(
    '<body data-branch="release/quarterly-reconciliation" data-detail="current checkout">',
  )

  const samples = await strip.evaluate(`(async () => {
    const samples = []

    for (const width of [900, 280, 900]) {
      await resize(width)

      samples.push(shown())
    }

    return samples
  })()`)

  const everything = ['release/quarterly-reconciliation', 'current checkout', '6.2 Sol', '61%']

  expect(samples).toEqual([everything, ['release/quarterly-reconciliation', '6.2 Sol'], everything])
})

test('keeps a long machine name while the short project and branch leave room for it', async () => {
  const strip = await page(
    '<body data-project-name="app" data-branch="next" data-host="studio-macbook-air-of-design">',
  )

  const snug = await strip.evaluate(`(async () => {
    await resize(900)

    const line = document.querySelector('.composer-context')
    const [place, run] = [...line.children].map((side) => side.getBoundingClientRect())

    await resize(900 - Math.floor(run.left - place.right) + 10)

    const { width } = line.children[1].getBoundingClientRect()

    return { mostOfTheLine: width > line.clientWidth * 0.7, shown: shown() }
  })()`)

  expect(snug).toEqual({
    mostOfTheLine: true,
    shown: ['app', 'next', '6.2 Sol', '61%', 'studio-macbook-air-of-design'],
  })
})
