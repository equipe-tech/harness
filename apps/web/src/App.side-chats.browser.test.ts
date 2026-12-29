import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./App.side-chats.browser.fixture.ts'), {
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

const openParent = async (width: number) => {
  const page = await openPage({ width, height: 800, head: policy })

  const until = async (condition: string) =>
    expect([condition, await waitFor(page, condition)]).toEqual([condition, true])

  const click = async (label: string) => {
    await until(`${button(label)} !== undefined`)

    await page.evaluate(`${button(label)}.click()`)
  }

  const press = async (key: string) => {
    const printed = key.length === 1 ? { text: key } : {}

    await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, ...printed })

    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key })
  }

  const strayKey = async (key: string) => {
    await page.evaluate('document.activeElement.blur()')

    await press(key)
  }

  const announce = (name: string) => page.evaluate(`document.dispatchEvent(new Event('${name}'))`)

  const mouse = async (at: { readonly x: number; readonly y: number }, clickCount: number) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.cdp('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount })
    }
  }

  const centre = async (label: string) => {
    const [x = 0, y = 0] = String(
      await page.evaluate(
        `(({ left, top, width, height }) => left + width / 2 + ' ' + (top + height / 2))(${button(label)}.getBoundingClientRect())`,
      ),
    )
      .split(' ')
      .map(Number)

    return { x, y }
  }

  await until(`${parentField} !== null`)

  await click('Open the environment panel')

  return { page, until, click, press, strayKey, announce, mouse, centre }
}

const openSideChat = async (width: number) => {
  const opened = await openParent(width)

  await opened.click('Side chats')

  await opened.click('Why half to even?')

  await opened.until(`document.activeElement === ${sideField}`)

  return opened
}

test.each(['Stop run', 'Continue run'])(
  'the double click that sends a question never presses %s, and one click later does',
  async (label) => {
    const { page, until, announce, mouse, centre } = await openParent(1280)

    if (label === 'Continue run') {
      await announce('stop-parent')
    }

    await until(`${button(label)} !== undefined`)

    await page.evaluate(`${parentField}.focus()`)

    await page.cdp('Input.insertText', { text: '/btw Why?' })

    await until(`${button('Send message')} !== undefined`)

    const at = await centre('Send message')

    await mouse(at, 1)

    await until(`${button(label)} !== undefined && ${sideField} !== null`)

    await mouse(at, 2)

    await page.evaluate(frame)

    expect(await page.evaluate(requests)).toBe('Start ')

    await mouse(await centre(label), 1)

    await until(`(${requests}).includes(', ')`)
  },
)

test('typing goes to the parent as soon as the side chat is not the shown chat', async () => {
  const { until, click, strayKey } = await openSideChat(1280)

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

test.each([
  ['ask-parent', ''],
  ['finish-parent', '2'],
])('triage back to the parent after %s never types into the side chat', async (change, reply) => {
  const { page, until, click, press, announce } = await openSideChat(1280)

  await announce(change)

  await announce('ask-other')

  await click('Inbox')

  await until("document.querySelector('[data-inbox-thread=other]') !== null")

  await page.evaluate("document.querySelector('[data-inbox-thread=other]').click()")

  await until("document.querySelector('main h1')?.textContent === 'Import customers'")

  await until("document.querySelector('main [role=radio], main input[type=radio]') !== null")

  await page.evaluate("document.querySelector('main [role=radio], main input[type=radio]').click()")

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

test('stray typing, focus and Escape follow the chat used last and never cross over', async () => {
  const { page, until, click, press, strayKey } = await openSideChat(1280)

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

test.each([
  ['wide', 1600],
  ['default', 1600],
  ['default', 560],
] as const)(
  'the conversation fades out behind a question before the context row in %s width at %i pixels',
  async (chatWidth, width) => {
    const { page, until, announce } = await openParent(width)

    await page.evaluate(`document.querySelector('.shell').dataset.chatWidth = '${chatWidth}'`)

    await announce('ask-parent')

    await until("document.querySelector('.sheet > .composer-area > .composer-context') !== null")

    const { fadeEnd, card, context } = await page.evaluate<{
      readonly fadeEnd: number
      readonly card: number
      readonly context: number
    }>(`(() => {
      const timeline = document.querySelector('.sheet > .timeline')
      const top = (name) => document.querySelector(name).getBoundingClientRect().top
      const [, cover = 0] = getComputedStyle(timeline).maskImage.match(/100%(?: - ([0-9.]+)px[)])?[)]$/)

      return {
        fadeEnd: timeline.getBoundingClientRect().bottom - Number(cover),
        card: top('.sheet > .composer-area .question-card'),
        context: top('.sheet > .composer-area > .composer-context'),
      }
    })()`)

    expect(fadeEnd).toBeGreaterThan(card)

    expect(fadeEnd).toBeLessThanOrEqual(context)
  },
)

test('a question that arrives in the parent leaves the side chat and its focus in place', async () => {
  const { page, until, click, strayKey } = await openSideChat(1280)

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

test('a passage selected in a reply opens a side chat that quotes it and sends nothing', async () => {
  const { page, until, click } = await openSideChat(1280)

  await page.evaluate(`(() => {
    const lines = [...document.querySelectorAll('main .message-assistant p')].slice(-6)
    const range = document.createRange()
    range.setStart(lines[0].firstChild, 0)
    range.setEnd(lines[2].firstChild, 'Paragraph 56'.length)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
  })()`)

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

const selectLines = (from: number, to: number, belowComposer: number) => `(() => {
  const lines = [...document.querySelectorAll('main .message-assistant')].at(-1).querySelectorAll('p')
  const range = document.createRange()
  range.setStart(lines[${from}].firstChild, 0)
  range.setEnd(lines[${to}].firstChild, 12)
  const composer = document.querySelector('main > .composer-area').getBoundingClientRect()
  document.querySelector('main > .timeline').scrollTop += range.getBoundingClientRect().bottom - composer.top - ${belowComposer}
  getSelection().removeAllRanges()
  getSelection().addRange(range)
})()`

test('the button for a passage larger than the view stays whole above the composer', async () => {
  const { page, until } = await openParent(1280)

  await page.evaluate(selectLines(5, 50, 24))

  await until(`(({ ask, passage, composer, timeline }) =>
    ask && passage.top < timeline.top && passage.bottom > composer.top && ask.bottom <= composer.top &&
    Boolean(document.elementFromPoint(ask.left + ask.width / 2, ask.top + ask.height / 2)?.closest('.passage-action'))
  )(${placement})`)
})

test('the button moves above a passage that has no room below it', async () => {
  const { page, until } = await openParent(1280)

  await page.evaluate(selectLines(48, 50, -10))

  await until(`(({ ask, passage, composer }) =>
    ask && passage.bottom < composer.top && ask.bottom <= passage.top && passage.top - ask.bottom < 16
  )(${placement})`)
})

test('the button leaves the composer when a shorter window takes the room below the passage', async () => {
  const { page, until } = await openParent(1280)

  await page.evaluate(selectLines(38, 40, -200))

  await until(`(({ ask, passage }) => ask && ask.top >= passage.bottom)(${placement})`)

  const height = Number(await page.evaluate('innerHeight'))

  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: height - 190,
    deviceScaleFactor: 1,
    mobile: false,
  })

  await until(`innerHeight === ${height - 190} && (({ ask, passage, composer }) =>
    ask && passage.bottom < composer.top && ask.bottom <= passage.top
  )(${placement})`)
})

test('a drag passes through the button, which takes a click after the release', async () => {
  const { page, until, mouse, centre } = await openParent(1280)

  const word = async (line: number, edge: 'left' | 'right') => {
    const [x = 0, y = 0] = String(
      await page.evaluate(`(() => {
        const words = [...document.querySelectorAll('main .message-assistant p')].at(${line}).firstChild
        const range = document.createRange()
        range.setStart(words, 0)
        range.setEnd(words, 'Paragraph 50'.length)
        const place = range.getBoundingClientRect()
        return place.${edge} + ' ' + (place.top + place.height / 2)
      })()`),
    )
      .split(' ')
      .map(Number)

    return { x, y }
  }

  const drag = (type: string, at: { readonly x: number; readonly y: number }, buttons: number) =>
    page.cdp('Input.dispatchMouseEvent', { type, ...at, button: 'left', buttons, clickCount: 1 })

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

test('a narrow window shows the question of the parent on return, and one key moves both ways', async () => {
  const { page, until, press, click, announce } = await openSideChat(700)

  expect(await page.evaluate(`${sideField}.getBoundingClientRect().right <= innerWidth`)).toBe(true)

  await press('F6')

  await until(`document.activeElement === ${parentField}`)

  await press('F6')

  await until(`document.activeElement === ${sideField}`)

  await click('Import customers')

  await until(`${sideField} === null`)

  await announce('ask-parent')

  await click('Audit money rounding')

  await until(`(() => {
    const question = document.querySelector('main .question-text')
    const place = question?.getBoundingClientRect()
    return place && question.contains(document.elementFromPoint(place.left + 5, place.top + 5))
  })()`)

  expect(await page.evaluate(`${sideField} === null`)).toBe(true)
})

test('a long side chat scrolls inside the panel and never moves its tabs', async () => {
  const { page } = await openSideChat(1280)

  expect(
    await page.evaluate(
      "(() => { const panel = document.querySelector('.worker-panel'); panel.scrollTop = 200; return panel.scrollTop })()",
    ),
  ).toBe(0)
})
