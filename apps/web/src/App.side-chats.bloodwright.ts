import type { Page } from 'bloodwright-core/runner'
import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until as untilTrue } from './bloodwright.test-utils.ts'

const openFixture = fixturePage(import.meta.resolve('./App.side-chats.browser.fixture.ts'), {
  stylesheets: [
    'tokens',
    'styles',
    'inbox',
    'lifecycle-views',
    'lifecycle-actions',
    'pull-request',
  ],
})

const policy = '<meta http-equiv="Content-Security-Policy" content="style-src \'self\'">'

const field = (label: string) => `document.querySelector('message-field[aria-label="${label}"]')`

const parentField = field('Message draft')
const sideField = field('Side chat message')

const button = (label: string) =>
  `[...document.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? node.textContent).startsWith('${label}'))`

const frame =
  'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'

const requests =
  "document.dispatchEvent(new Event('list-requests')) && document.querySelector('#app').dataset.requests"

test.use({ viewport: { width: 1280, height: 800 } })

const openParent = async (page: Page) => {
  await openFixture(page, { head: policy })

  const until = (condition: string) => untilTrue(page, condition)

  const click = (label: string) =>
    page
      .getByRole('button', { name: new RegExp(`^${label.replace('?', String.raw`\?`)}`) })
      .first()
      .click()

  const press = (key: string) => page.keyboard.press(key)

  const strayKey = async (key: string) => {
    await page.evaluate('document.activeElement.blur()')

    await press(key)
  }

  const announce = (name: string) => page.evaluate(`document.dispatchEvent(new Event('${name}'))`)

  const mouse = async (at: { readonly x: number; readonly y: number }, clickCount: number) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount })
    }
  }

  const centre = (label: string) =>
    page.evaluate<{ readonly x: number; readonly y: number }>(
      `(({ left, top, width, height }) => ({ x: left + width / 2, y: top + height / 2 }))(${button(label)}.getBoundingClientRect())`,
    )

  await untilTrue(page, `${parentField} !== null`, 30_000)

  await click('Open the environment panel')

  return { until, click, press, strayKey, announce, mouse, centre }
}

const openSideChat = async (page: Page) => {
  const opened = await openParent(page)

  await opened.click('Side chats')

  await opened.click('Why half to even?')

  await opened.until(`document.activeElement === ${sideField}`)

  return opened
}

const selectPassage = (page: Page, place: string) =>
  untilTrue(
    page,
    `(() => {
    const range = document.createRange()
    ${place}
    getSelection().removeAllRanges()
    getSelection().addRange(range)
    return document.querySelector('.passage-action button') !== null
  })()`,
  )

for (const label of ['Stop run', 'Continue run']) {
  test(`the double click that sends a question never presses ${label}, and one click later does`, async ({
    page,
  }) => {
    const { until, announce, mouse, centre } = await openParent(page)

    if (label === 'Continue run') {
      await announce('stop-parent')
    }

    await until(`${button(label)} !== undefined`)

    await page.locator('message-field[aria-label="Message draft"]').fill('/btw Why?')

    await until(`${button('Send message')} !== undefined`)

    const at = await centre('Send message')

    await mouse(at, 1)

    await until(`${button(label)} !== undefined && ${sideField} !== null`)

    await mouse(at, 2)

    await page.evaluate(frame)

    expect(await page.evaluate(requests)).toBe('Start ')

    await mouse(await centre(label), 1)

    await until(`(${requests}).includes(', ')`)
  })
}

test('typing goes to the parent as soon as the side chat is not the shown chat', async ({
  page,
}) => {
  const { until, click, strayKey } = await openSideChat(page)

  await click('Overview')

  await until(`${sideField} === null`)

  await strayKey('q')

  await until(`${parentField}.textContent === 'q'`)

  await click('Side chats')

  await until(`document.activeElement === ${sideField}`)

  await click('Close the environment panel')

  await until(`${sideField} === null`)

  await strayKey('w')

  await until(`${parentField}.textContent === 'qw'`)
})

for (const [change, reply] of [
  ['ask-parent', ''],
  ['finish-parent', '2'],
] satisfies ReadonlyArray<readonly [string, string]>) {
  test(`triage back to the parent after ${change} never types into the side chat`, async ({
    page,
  }) => {
    const { until, click, press, announce } = await openSideChat(page)

    await announce(change)

    await announce('ask-other')

    await click('Inbox')

    await page.locator('[data-inbox-thread=other]').click()

    await until("document.querySelector('main h1')?.textContent === 'Import customers'")

    await page.locator('main [role=radio], main input[type=radio]').first().click()

    await click('Submit')

    await until("document.querySelector('main h1')?.textContent === 'Audit money rounding'")

    await until(`${sideField} !== null && document.activeElement.matches('[data-arrival]')`)

    await press('2')

    await page.evaluate(frame)

    expect(await page.evaluate(`${sideField}.textContent`)).toBe('')

    await until(
      reply === ''
        ? `${button('Submit')}.disabled === false`
        : `${parentField}.textContent === '${reply}'`,
    )
  })
}

test('stray typing, focus and Escape follow the chat used last and never cross over', async ({
  page,
}) => {
  const { until, click, press, strayKey } = await openSideChat(page)

  await strayKey('a')

  await until(`${sideField}.textContent === 'a' && ${parentField}.textContent === ''`)

  await page.evaluate(`window.sideNode = ${sideField}`)

  await page.evaluate("document.dispatchEvent(new Event('stream-parent'))")

  await until("document.querySelector('main').textContent.includes('Still auditing')")

  expect(
    await page.evaluate(
      `window.sideNode === ${sideField} && document.activeElement === window.sideNode`,
    ),
  ).toBe(true)

  await page.evaluate(`${parentField}.focus()`)

  await strayKey('b')

  await until(`${parentField}.textContent === 'b' && ${sideField}.textContent === 'a'`)

  await press('F6')

  await until(`document.activeElement === ${sideField}`)

  await click('Import customers')

  await until(`${sideField} === null`)

  await click('Audit money rounding')

  await until(`${sideField}?.textContent === 'a'`)

  await strayKey('a')

  await until(`document.activeElement === ${sideField} && ${sideField}.textContent === 'aa'`)

  await page.evaluate(`${button('Allow changes')}.focus()`)

  await press('Escape')

  await until(
    "document.dispatchEvent(new Event('list-requests')) && document.querySelector('#app').dataset.requests.trim() === 'Cancel side'",
  )

  await click('Finish side chat')

  await until("document.activeElement.getAttribute('aria-label')?.startsWith('Side chats')")

  await press('z')

  await page.evaluate(frame)

  expect(await page.evaluate(`${parentField}.textContent`)).toBe('b')

  await strayKey('c')

  await until(`${parentField}.textContent === 'bc'`)
})

test('a question that arrives in the parent leaves the side chat and its focus in place', async ({
  page,
}) => {
  const { until, click, strayKey } = await openSideChat(page)

  await strayKey('a')

  await until(`${sideField}.textContent === 'a'`)

  await page.evaluate("document.dispatchEvent(new Event('ask-parent'))")

  await until("document.querySelector('main').textContent.includes('Which layout?')")

  await until(`document.activeElement === ${sideField}`)

  await strayKey('b')

  await until(`${sideField}.textContent === 'ab'`)

  await click('Import customers')

  await until(`${sideField} === null`)

  await click('Audit money rounding')

  await until(`${sideField} !== null`)

  await strayKey('2')

  await page.evaluate(frame)

  expect(await page.evaluate(`${sideField}.textContent`)).toBe('ab')
})

test('a passage selected in a reply opens a side chat that quotes it and sends nothing', async ({
  page,
}) => {
  const { until, click } = await openSideChat(page)

  await selectPassage(
    page,
    `
    const lines = [...document.querySelectorAll('main .message-assistant p')].slice(-6)
    range.setStart(lines[0].firstChild, 0)
    range.setEnd(lines[2].firstChild, 'Paragraph 56'.length)
  `,
  )

  await until(`(() => {
    const words = [...document.querySelectorAll('main .message-assistant p')].at(-4).firstChild
    const last = document.createRange()
    last.setStart(words, 'Paragraph '.length)
    last.setEnd(words, 'Paragraph 56'.length)
    const word = last.getBoundingClientRect()
    const ask = document.querySelector('.passage-action button')?.getBoundingClientRect()
    return ask && ask.top >= word.bottom && ask.top - word.bottom < 16 && Math.abs(ask.left - word.right) < 2
  })()`)

  await click('Ask in side chat')

  await until(
    `document.activeElement === ${sideField} && ${sideField}.textContent.includes('> Paragraph 56')`,
  )

  expect(
    await page.evaluate(
      `document.dispatchEvent(new Event('list-requests')) && document.querySelector('#app').dataset.requests + ${parentField}.textContent`,
    ),
  ).toBe('')
})

const placement = `(() => {
  const box = (node) => node?.getBoundingClientRect()
  return {
    ask: box(document.querySelector('.passage-action button')),
    passage: getSelection().rangeCount ? box(getSelection().getRangeAt(0)) : undefined,
    composer: box(document.querySelector('main > .composer-area')),
    timeline: box(document.querySelector('main > .timeline')),
  }
})()`

const selectLines = (page: Page, from: number, to: number, belowComposer: number) =>
  selectPassage(
    page,
    `
    const lines = [...document.querySelectorAll('main .message-assistant')].at(-1).querySelectorAll('p')
    range.setStart(lines[${from}].firstChild, 0)
    range.setEnd(lines[${to}].firstChild, 12)
    const composer = document.querySelector('main > .composer-area').getBoundingClientRect()
    document.querySelector('main > .timeline').scrollTop += range.getBoundingClientRect().bottom - composer.top - ${belowComposer}
  `,
  )

test('the button for a passage larger than the view stays whole above the composer', async ({
  page,
}) => {
  const { until } = await openParent(page)

  await selectLines(page, 5, 50, 24)

  await until(`(({ ask, passage, composer, timeline }) =>
    ask && passage.top < timeline.top && passage.bottom > composer.top && ask.bottom <= composer.top &&
    Boolean(document.elementFromPoint(ask.left + ask.width / 2, ask.top + ask.height / 2)?.closest('.passage-action'))
  )(${placement})`)
})

test('the button moves above a passage that has no room below it', async ({ page }) => {
  const { until } = await openParent(page)

  await selectLines(page, 48, 50, -10)

  await until(`(({ ask, passage, composer }) =>
    ask && passage.bottom < composer.top && ask.bottom <= passage.top && passage.top - ask.bottom < 16
  )(${placement})`)
})

test('the button leaves the composer when a shorter window takes the room below the passage', async ({
  page,
}) => {
  const { until } = await openParent(page)

  await selectLines(page, 38, 40, -200)

  await until(`(({ ask, passage }) => ask && ask.top >= passage.bottom)(${placement})`)

  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 610,
    deviceScaleFactor: 1,
    mobile: false,
  })

  await until(`innerHeight === 610 && (({ ask, passage, composer }) =>
    ask && passage.bottom < composer.top && ask.bottom <= passage.top
  )(${placement})`)
})

test('a drag passes through the button, which takes a click after the release', async ({
  page,
}) => {
  const { until, mouse, centre } = await openParent(page)

  const word = (line: number, edge: 'left' | 'right') =>
    page.evaluate<{ readonly x: number; readonly y: number }>(`(() => {
      const words = [...document.querySelectorAll('main .message-assistant p')].at(${line}).firstChild
      const range = document.createRange()
      range.setStart(words, 0)
      range.setEnd(words, 'Paragraph 50'.length)
      const place = range.getBoundingClientRect()
      return { x: place.${edge}, y: place.top + place.height / 2 }
    })()`)

  const drag = (type: string, at: { readonly x: number; readonly y: number }, buttons: number) =>
    page.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', buttons, clickCount: 1 })

  await drag('mousePressed', await word(-8, 'left'), 1)

  await drag('mouseMoved', await word(-6, 'right'), 1)

  await until("document.querySelector('.passage-action button') !== null")

  const crossed = await centre('Ask in side chat')

  expect(
    await page.evaluate(
      `document.elementFromPoint(${crossed.x}, ${crossed.y}).closest('main > .timeline') !== null`,
    ),
  ).toBe(true)

  await drag('mouseMoved', crossed, 1)

  await until("getSelection().toString().includes('Paragraph 55')")

  await drag('mouseReleased', crossed, 0)

  await until(
    `(({ ask, passage }) => ask && ask.top >= passage.bottom && ask.top - passage.bottom < 16)(${placement})`,
  )

  await mouse(await centre('Ask in side chat'), 1)

  await until(`${sideField}?.textContent.includes('> Paragraph 55')`)
})

test.describe('narrow window', () => {
  test.use({ viewport: { width: 700, height: 800 } })

  test('a narrow window shows the question of the parent on return, and one key moves both ways', async ({
    page,
  }) => {
    const { until, press, announce } = await openSideChat(page)

    const openHidden = (label: string) => page.evaluate(`${button(label)}.click()`)

    expect(await page.evaluate(`${sideField}.getBoundingClientRect().right <= innerWidth`)).toBe(
      true,
    )

    await press('F6')

    await until(`document.activeElement === ${parentField}`)

    await press('F6')

    await until(`document.activeElement === ${sideField}`)

    await openHidden('Import customers')

    await until(`${sideField} === null`)

    await announce('ask-parent')

    await openHidden('Audit money rounding')

    await until(`(() => {
    const question = document.querySelector('main .question-text')
    const place = question?.getBoundingClientRect()
    return place && question.contains(document.elementFromPoint(place.left + 5, place.top + 5))
  })()`)

    expect(await page.evaluate(`${sideField} === null`)).toBe(true)
  })
})

test('a long side chat scrolls inside the panel and never moves its tabs', async ({ page }) => {
  await openSideChat(page)

  expect(
    await page.evaluate(
      "(() => { const panel = document.querySelector('.worker-panel'); panel.scrollTop = 200; return panel.scrollTop })()",
    ),
  ).toBe(0)
})
