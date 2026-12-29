import { expect, test } from 'bloodwright-core/runner'
import type { Page } from 'bloodwright-core/runner'

import { emulateMedia, fixturePage, until } from '../../bloodwright.test-utils.ts'
import { alignedTurn, pickTurn } from './Conversation.turns.test-utils.ts'

const open = fixturePage(import.meta.resolve('./Conversation.window.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
  extraCss: 'main.sheet { height: 100dvh; }',
})

const openConversation = async (page: Page, attributes = '') => {
  await open(page, {
    head: '<title>Reading</title>',
    body: `<body data-tall data-reading data-completed ${attributes}>`,
  })

  await page.evaluate(`(() => {
    window.view = () => document.querySelector('.timeline')
    window.atEnd = () => view().scrollHeight - view().scrollTop - view().clientHeight < 1
    window.reply = () => view().querySelector('[data-turn="43"] .message-assistant')
    window.offset = () => reply().getBoundingClientRect().top - view().getBoundingClientRect().top
    window.click = id => document.getElementById(id).click()
  })()`)
}

const restoreLatestPage = async (page: Page, attributes: string) => {
  await openConversation(page, attributes)

  await page.evaluate(`(() => {
    window.latest = () => view().querySelector('[data-history-window="Latest"]')
    window.target = () => latest().querySelector('[data-entry="850"]')
    window.position = () => target().getBoundingClientRect().top - view().getBoundingClientRect().top
    window.settled = () => {
      const layout = [view().scrollTop, view().scrollHeight, latest().childElementCount].join()
      const same = layout === window.previousLayout
      window.previousLayout = layout
      return same
    }
  })()`)

  await until(page, 'latest() && atEnd() && !target()')

  await page.evaluate(`view().scrollTop += latest().getBoundingClientRect().top -
    view().getBoundingClientRect().top + latest().clientHeight / 2`)

  await until(page, 'target() && settled()')

  await page.evaluate(`new Promise(resolve => {
    view().addEventListener('scroll', () => resolve(true), { once: true })
    view().scrollTop += position() + 12
  })`)

  await until(page, 'target() && Math.abs(position() + 12) < 1')

  await page.locator('#switch').click()

  await until(page, 'document.querySelector("#back") && latest() && !target()')

  await page.locator('#back').click()

  await until(page, 'target() && Math.abs(position() + 12) < 1')
}

test.describe('on a narrow sheet', () => {
  test.use({ viewport: { width: 360, height: 640 } })

  test('opens a long reply at its end and follows the updated end on return', async ({ page }) => {
    await openConversation(page)

    await until(page, 'view().scrollTop > 0 && atEnd()')

    await page.locator('#switch').click()

    await until(page, 'document.querySelector("#back") && atEnd()')

    await page.locator('#back').click()

    await until(page, 'document.querySelector("#switch") && atEnd()')

    await page.locator('#prompt').click()

    await until(
      page,
      `view().textContent.includes("Next task") && atEnd() &&
       view().querySelector('.turn-latest .user-message').getBoundingClientRect().bottom <
       view().getBoundingClientRect().top`,
    )
  })

  test('aligns a local prompt when its matching echo replaces pending input above a long reply', async ({
    page,
  }) => {
    await openConversation(page, 'data-echo')

    await until(page, 'view().querySelector(".message-pending") && atEnd()')

    await page.locator('#prompt').click()

    await until(
      page,
      `(() => {
        const turn = view().querySelector('.turn-latest')
        return !view().querySelector('.message-pending') && turn.textContent.includes('Next task') &&
          turn.clientHeight > view().clientHeight && ${alignedTurn('turn')}
      })()`,
    )
  })

  test('restores a page outside the initial window of the latest turn', ({ page }) =>
    restoreLatestPage(page, 'data-paged'))

  test('restores an unmounted reply on a different page after switching to Zen', ({ page }) =>
    restoreLatestPage(page, 'data-paged data-return-zen'))

  test('opens at the end or saved offset when a conversation mounted behind Settings becomes visible', async ({
    page,
  }) => {
    await openConversation(page, 'style="display:none"')

    await until(page, 'view() && view().clientHeight === 0')

    await page.evaluate('document.body.style.display = ""')

    await until(page, 'view().scrollTop > 0 && atEnd()')

    await page.evaluate(`new Promise(resolve => {
      window.answer = () => view().querySelector('.turn-latest .message-assistant')
      window.answerTop = () => answer().getBoundingClientRect().top - view().getBoundingClientRect().top
      view().addEventListener('scroll', () => resolve(true), { once: true })
      view().scrollTop += answerTop() + 80
    })`)

    await until(page, 'Math.abs(answerTop() + 80) < 1')

    await page.locator('#switch').click()

    await until(page, 'document.querySelector("#back") && atEnd()')

    await page.evaluate('(() => { document.body.style.display = "none"; click("back") })()')

    await until(page, 'document.querySelector("#switch") && !view().clientHeight')

    await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        document.body.style.display = ''
        resolve(true)
      })
    }))`)

    await until(page, 'Math.abs(answerTop() + 80) < 1')
  })

  test('remembers where the worker was left after a reply grows without scrolling', async ({
    page,
  }) => {
    await openConversation(page, 'data-worker')

    await until(page, 'view().scrollTop > 0 && atEnd()')

    await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
      window.before = view().scrollTop
      const content = view().querySelector('.timeline-content')
      const height = content.clientHeight
      const observer = new ResizeObserver(() => {
        if (content.clientHeight <= height) return
        observer.disconnect()
        resolve(true)
      })
      observer.observe(content)
      click('append')
    }))`)

    expect(await page.evaluate('view().scrollTop === before && !atEnd()')).toBe(true)

    await page.locator('#switch').click()

    await until(page, 'document.querySelector("#back")')

    await page.locator('#back').click()

    await until(
      page,
      `view().querySelector('[data-entry="603"]') && Math.abs(view().scrollTop - before) < 1`,
    )
  })

  test('remembers the newly visible reply after one scroll into an unmounted range', async ({
    page,
  }) => {
    await openConversation(page, 'data-paged data-return-zen')

    await until(page, 'view().scrollTop > 0 && atEnd()')

    await page.evaluate(`(() => {
      const list = view().querySelector('[data-history-window="Latest"]')
      const line = () => view().getBoundingClientRect().top
      const visible = () => [...list.querySelectorAll('[data-entry]')].find(node => {
        const box = node.getBoundingClientRect()
        return box.bottom > line() && box.top < line() + view().clientHeight
      })
      view().addEventListener('harness:rendered-turns', () => {
        const row = visible()
        if (window.restored || !row || !row.matches('.message-assistant')) return
        const entry = row.dataset.entry
        const offset = row.getBoundingClientRect().top - line()
        window.restored = () => {
          const target = view().querySelector('[data-entry="' + entry + '"]')
          return target && Math.abs(target.getBoundingClientRect().top - line() - offset) < 1
        }
        click('switch')
      })
      view().scrollTop += list.getBoundingClientRect().top - line() + list.clientHeight / 2
      window.inGap = !visible()
    })()`)

    expect(await page.evaluate('inGap')).toBe(true)

    await until(page, 'document.querySelector("#back")')

    await page.locator('#back').click()

    await until(page, 'document.querySelector("#switch") && restored()')
  })
})

test.describe('on a wide sheet', () => {
  test.use({ viewport: { width: 1060, height: 720 } })

  test('restores the visible part of an offscreen reply after another thread and a new turn', async ({
    page,
  }) => {
    await emulateMedia(page, { 'prefers-reduced-motion': 'reduce' })

    await openConversation(page)

    await until(page, 'view().scrollTop > 0 && !reply()')

    await page.evaluate(pickTurn(21))

    await until(
      page,
      `reply() && view().querySelector('[data-turn="41"]') && offset() > 0 && offset() < 250`,
    )

    await page.evaluate(`new Promise(resolve => {
      view().addEventListener('scroll', () => resolve(true), { once: true })
      view().scrollTop += offset() + 93
    })`)

    await until(page, 'Math.abs(offset() + 93) < 1')

    await page.locator('#switch').click()

    await until(page, 'document.querySelector("#back") && !reply()')

    await page.locator('#back').click()

    await until(
      page,
      'reply() && Math.abs(offset() + 93) < 1 && !document.querySelector(".jump-latest").inert',
    )

    await page.evaluate(`new Promise(resolve => {
      view().addEventListener('scroll', () => resolve(true), { once: true })
      view().scrollTop += 60
    })`)

    await page.locator('#prompt').click()

    await until(
      page,
      'view().textContent.includes("Next task") && reply() && Math.abs(offset() + 153) < 1',
    )

    await page.evaluate('document.querySelector(".jump-latest-button").click()')

    await until(page, 'atEnd() && document.querySelector(".jump-latest").inert')
  })

  test('keeps an inline turn jump when the first live snapshot arrives before its first scroll', async ({
    page,
  }) => {
    await emulateMedia(page, { 'prefers-reduced-motion': 'no-preference' })

    await openConversation(page, 'data-inline')

    await until(page, 'view().scrollTop > 0 && atEnd()')

    await page.locator('#switch').click()

    await until(page, 'document.querySelector("#back")')

    await page.locator('#back').click()

    await until(page, 'document.querySelector("#switch") && atEnd()')

    const beforeScroll = await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
      const start = view().scrollTop
      view().addEventListener('harness:release-follow', () => queueMicrotask(() => {
        click('prompt')
        resolve(view().scrollTop === start)
      }), { once: true })
      ${pickTurn(1)}
    }))`)

    expect(beforeScroll).toBe(true)

    await until(
      page,
      `view().textContent.includes('Next task') &&
       ${alignedTurn(`view().querySelector('[data-turn="3"]')`)}`,
    )
  })
})
