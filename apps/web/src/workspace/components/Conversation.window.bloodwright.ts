import { expect, test } from 'bloodwright-core/runner'

import { emulateMedia, fixturePage, until } from '../../bloodwright.test-utils.ts'
import { alignedTurn, currentTurn, pickTurn } from './Conversation.turns.test-utils.ts'

const open = fixturePage(import.meta.resolve('./Conversation.window.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
  extraCss: 'main.sheet { height: 100dvh; }',
})

test.describe('on a wide sheet', () => {
  test.use({ viewport: { width: 1060, height: 633 } })

  test('aligns the chosen turn after tall preceding replies are measured with reduced motion', async ({
    page,
  }) => {
    await emulateMedia(page, { 'prefers-reduced-motion': 'reduce' })

    await open(page, { head: '<title>Reduced motion</title>', body: '<body data-tall>' })

    await page.evaluate(`(() => {
      window.timeline = document.querySelector('.timeline')
      window.previous = () => timeline.querySelector('[data-turn="41"]')
      window.target = () => timeline.querySelector('[data-turn="43"]')
      window.aligned = () => ${alignedTurn('target()')}
    })()`)

    await until(page, 'timeline.scrollTop > 0 && !target()')

    await page.evaluate(pickTurn(21))

    await until(page, `previous() && aligned() && ${currentTurn} === 'Task 21'`)
  })

  test('keeps the reading position when a mounted reply above it wraps onto more lines', async ({
    page,
  }) => {
    await open(page, { head: '<title>Reflow</title>' })

    await page.evaluate(`(() => {
      window.timeline = document.querySelector('.timeline')
      window.turns = () => [...timeline.querySelectorAll('[data-history-window] [data-turn]')]
      window.line = timeline.getBoundingClientRect().top
      timeline.scrollTop = timeline.scrollHeight / 2
    })()`)

    await until(
      page,
      'turns().some(row => row.getBoundingClientRect().top <= line && row.getBoundingClientRect().bottom > line)',
    )

    await page.evaluate(`(() => {
      window.reading = turns().find(row => row.getBoundingClientRect().bottom > line)
      window.offset = reading.getBoundingClientRect().top
      window.above = reading.previousElementSibling.querySelector('.message-assistant')
      window.heightBefore = above.offsetHeight
      above.style.width = '48px'
    })()`)

    await until(
      page,
      'above.offsetHeight > heightBefore && Math.abs(reading.getBoundingClientRect().top - offset) < 1',
    )
  })

  test('keeps a scroll made in the same frame that a reply above the reader grows', async ({
    page,
  }) => {
    await open(page, { head: '<title>Scroll and grow</title>' })

    await page.evaluate(`(() => {
      window.timeline = document.querySelector('.timeline')
      window.line = timeline.getBoundingClientRect().top
      window.reading = () => [...timeline.querySelectorAll('[data-history-window] [data-turn]')]
        .find(row => row.getBoundingClientRect().top <= line && row.getBoundingClientRect().bottom > line)
      timeline.scrollTop = timeline.scrollHeight / 2
    })()`)

    await until(page, 'reading()?.previousElementSibling')

    const moved = await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
      const row = reading()
      const above = row.previousElementSibling
      const top = row.getBoundingClientRect().top
      const height = above.offsetHeight
      timeline.scrollTop += 60
      above.firstElementChild.style.paddingBlockEnd = '80px'
      const grown = above.offsetHeight - height
      requestAnimationFrame(() => requestAnimationFrame(() =>
        resolve({ grown, moved: Math.round(row.getBoundingClientRect().top - top) })))
    }))`)

    expect(moved).toEqual({ grown: 80, moved: -60 })
  })

  for (const { anchoring, growth } of [
    { anchoring: 'auto', growth: 0 },
    { anchoring: 'none', growth: 40 },
  ]) {
    test(`corrects the reading position once when history and the latest turn resize together with ${anchoring} scroll anchoring and the read page growing ${growth} px`, async ({
      page,
    }) => {
      await open(page, {
        head: `<title>Shared viewport</title><style>.timeline { overflow-anchor: ${anchoring} }</style>`,
        body: '<body data-paged>',
      })

      await page.evaluate(`(() => {
        window.timeline = document.querySelector('.timeline')
        window.pages = kind => [...timeline.querySelectorAll('[data-history-window="' + kind + '"] > *')]
      })()`)

      await until(page, 'pages("History").length > 1 && pages("Latest").length > 1')

      await page.evaluate(`timeline.scrollTop += pages('Latest')[0].getBoundingClientRect().top -
    timeline.getBoundingClientRect().top - 100`)

      await until(
        page,
        `Math.abs(pages('Latest')[0].getBoundingClientRect().top - timeline.getBoundingClientRect().top - 100) < 1`,
      )

      const moved = await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
        const row = pages('History').at(-1)
        const above = pages('History').at(-2)
        const top = row.getBoundingClientRect().top
        const height = above.offsetHeight
        above.firstElementChild.style.paddingBlockEnd = '80px'
        row.lastElementChild.style.paddingBlockEnd = '${growth}px'
        timeline.style.blockSize = timeline.offsetHeight - 1 + 'px'
        const grown = above.offsetHeight - height
        requestAnimationFrame(() => requestAnimationFrame(() =>
          resolve({ grown, moved: Math.round(row.getBoundingClientRect().top - top) })))
      }))`)

      expect(moved).toEqual({ grown: 80, moved: 0 })
    })
  }

  test('reaches an unmounted turn from the rail, then returns to live work without mounting the full history', async ({
    page,
  }) => {
    await open(page, { head: '<title>History</title>' })

    await page.evaluate(`(() => {
      window.timeline = document.querySelector('.timeline')
      window.jump = document.querySelector('.jump-latest')
      window.rail = document.querySelector('.turn-rail')
      window.currentMarks = () => {
        const marks = [...rail.querySelectorAll('.turn-mark')]
        return marks.flatMap((mark, index) =>
          mark.matches('[data-current]') ? [index + 1 + ' / ' + marks.length] : []).join()
      }
      window.atEnd = node => node.scrollHeight - node.clientHeight - node.scrollTop < 1
      window.target = () => timeline.querySelector('[data-turn="301"]')
      window.atTarget = () => ${alignedTurn('target()')}
    })()`)

    await until(page, 'atEnd(timeline) && jump.inert')

    expect(await page.evaluate("timeline.querySelectorAll('.message').length < 80")).toBe(true)

    expect(await page.evaluate("rail.querySelectorAll('.turn-mark').length < 100")).toBe(true)

    expect(await page.evaluate('target()')).toBe(null)

    await page.evaluate(pickTurn(150))

    await until(page, `atTarget() && !jump.inert && currentMarks() === '37 / 73'`)

    expect(await page.evaluate("target().querySelector('strong').textContent")).toBe('Reply 150')

    await page.locator('#append').click()

    await until(page, "jump.querySelector('[data-unseen]')")

    await page.evaluate("jump.querySelector('button').click()")

    await until(page, 'atEnd(timeline) && jump.inert')

    expect(await page.evaluate("timeline.querySelectorAll('.message').length < 80")).toBe(true)
  })
})

test.describe('on a narrow sheet', () => {
  test.use({ viewport: { width: 360, height: 640 } })

  test('keeps an expanded historical work block open when scrolled away and back without focus', async ({
    page,
  }) => {
    await open(page, { head: '<title>Expansion</title>', body: '<body data-worker>' })

    await page.evaluate(`(() => {
      window.worker = document.querySelector('.timeline')
      window.summary = () => [...worker.querySelectorAll('.work-summary')].find(node => {
        const { top, bottom } = node.getBoundingClientRect()
        return top > 40 && bottom < worker.clientHeight - 40
      })
      window.middle = () => worker.scrollTop = (worker.scrollHeight - worker.clientHeight) / 2
      middle()
    })()`)

    await until(page, 'summary()')

    await page.evaluate('summary().click()')

    await until(page, 'summary().ariaExpanded === "true"')

    await page.evaluate('worker.focus({ preventScroll: true })')

    await page.evaluate('worker.scrollTop = worker.scrollHeight')

    await until(
      page,
      'worker.textContent.includes("source-293.ts") && !worker.textContent.includes("source-143.ts")',
    )

    await page.evaluate('middle()')

    await until(page, 'worker.textContent.includes("source-143.ts") && summary()')

    expect(await page.evaluate('summary().ariaExpanded')).toBe('true')

    expect(await page.evaluate('worker.textContent.includes("history-151-b.ts")')).toBe(true)
  })

  test('keeps the middle of a work-only worker history reachable by scrolling without the turn rail', async ({
    page,
  }) => {
    await open(page, { head: '<title>Worker</title>', body: '<body data-worker>' })

    await page.evaluate(`(() => {
      window.worker = document.querySelector('[aria-label="Worker conversation"]')
      window.visible = (file) => [...worker.querySelectorAll('.step-target')].some(node => {
        const { top, bottom } = node.getBoundingClientRect()
        return node.textContent === file && top > 40 && bottom < worker.clientHeight - 40
      })
    })()`)

    await until(page, 'worker.scrollTop + worker.clientHeight >= worker.scrollHeight - 1')

    expect(await page.evaluate('worker.textContent.includes("source-150.ts")')).toBe(false)

    await page.evaluate('worker.scrollTop = (worker.scrollHeight - worker.clientHeight) / 2')

    await until(page, 'visible("source-150.ts")')

    expect(await page.evaluate('worker.querySelectorAll(".step-target").length < 100')).toBe(true)
  })
})
