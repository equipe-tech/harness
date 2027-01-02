import { expect, test } from 'bun:test'

import { element, focused, mounted, post, reply } from './App.room-page.fixture.ts'

const heading = (name: 'Room' | 'Board') => `aside[aria-label="${name}"] h2`

const tab = (name: string) =>
  `[...document.querySelectorAll('.worker-tab-select')].find(tab => tab.textContent === '${name}')`

const task = '.board-task-title'

const channel = async (width: number, body = '') => {
  const room = await mounted(width, `<body data-board ${body}>`)

  await room.click('[aria-label="Open room"]')

  await room.until(focused(heading('Room')))

  const press = async (name: string) => {
    await room.page.evaluate(`${tab(name)}.focus()`)

    await room.page.press('Enter')
  }

  return { ...room, press }
}

test('switching tabs by keyboard keeps the focus, the thread editor and both drafts', async () => {
  const { page, until, press } = await channel(1440)

  await page.evaluate(`(window.thread = ${element(reply)}).focus()`)

  await page.cdp('Input.insertText', { text: 'To the thread' })

  await page.evaluate(`${element(post)}.focus()`)

  await page.cdp('Input.insertText', { text: 'To the room' })

  await press('Board')

  await until(`!!${element(task)}`)

  expect(
    await page.evaluate(`[
      document.activeElement.textContent,
      thread === ${element(reply)},
      thread.textContent,
      !!${element(post)},
    ]`),
  ).toEqual(['Board', true, 'To the thread', false])

  await press('Room')

  await until(`${element(post)}?.textContent === 'To the room'`)

  expect(await page.evaluate('document.activeElement.textContent')).toBe('Room')
})

test('a task opens in its own row and keeps the focus', async () => {
  const { page, until, press } = await channel(1440)

  await press('Board')

  await until(`!!${element(task)}`)

  await page.evaluate(`(window.row = ${element(task)}).focus()`)

  await page.press('Enter')

  await until(`!!${element('.board-facts')}`)

  expect(
    await page.evaluate(`[
      row === document.activeElement,
      row.closest('.board-task').contains(${element('.board-facts')}),
      row.ariaExpanded,
    ]`),
  ).toEqual([true, true, 'true'])
})

test('the owner of a task opens that thread and keeps the Board on a wide screen', async () => {
  const { click, until, press } = await channel(1440)

  await press('Board')

  await click('.board-task .board-person')

  await until(`${element('.sheet h1')}?.textContent === 'Fix login' && !!${element(task)}`)
})

test('the owner of a task uncovers that thread on a narrow screen', async () => {
  const { click, until, press } = await channel(390)

  await press('Board')

  await click('.board-task .board-person')

  await until(
    `${element('.sheet h1')}?.textContent === 'Fix login' && !${element('.worker-panel')}`,
  )
})

test('a thread outside the group opens the channel, changes tabs and gets its focus back', async () => {
  const { page, click, until } = await mounted(1440, '<body data-board data-outside>')

  const row = '[aria-label="Room for Checkout"]'

  await page.evaluate(`window.thread = ${element(reply)}`)

  await click(row)

  await until(focused(heading('Room')))

  expect(
    await page.evaluate(
      "[...document.querySelectorAll('.worker-tab')].map(tab => tab.textContent)",
    ),
  ).toEqual(['Room', 'Board'])

  await page.evaluate(`${tab('Board')}.focus()`)

  await page.press('Enter')

  await until(`!!${element(task)}`)

  expect(
    await page.evaluate(
      `[document.activeElement.textContent, thread === ${element(reply)}, ${element('.sheet h1')}.textContent]`,
    ),
  ).toEqual(['Board', true, 'Billing'])

  await click('[aria-label="Close the board panel"]')

  await until(focused(row))

  await click(row)

  await until(focused(heading('Board')))
})

const rows = (width: number) => `(async () => {
  const dock = document.querySelector('.worker-dock')
  if (innerWidth > 1020) dock.style.setProperty('width', '${width}px')
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const tabs = [...document.querySelectorAll('.worker-tab')]
  const lines = Map.groupBy(tabs, tab => Math.round(tab.getBoundingClientRect().top))
  return [
    Math.round(document.querySelector('.worker-panel').getBoundingClientRect().width),
    [...lines.values()].map(line => line.map(tab => tab.textContent)),
    tabs.filter(tab => tab.firstElementChild.scrollWidth > tab.firstElementChild.clientWidth).length,
  ]
})()`

type Rows = [width: number, rows: Array<Array<string>>, clipped: number]

test.each([320, 390, 420, 480, 640])(
  'at %ipx Room and Board share a row, and seven tabs take two rows at most',
  async (width) => {
    const { page } = await channel(width < 420 ? width : 1440)

    const [shown, lines, clipped] = await page.evaluate<Rows>(rows(width))

    expect([shown, clipped, lines.flat().length]).toEqual([width, 0, 7])
    expect(lines.at(-1)?.slice(-2)).toEqual(['Room', 'Board'])
    expect(lines.length).toBeLessThanOrEqual(2)
  },
)

test.each([320, 390, 1440])(
  'at %ipx every tab, reason and task of the channel stays inside the panel',
  async (width) => {
    const { page, until, press } = await channel(width)

    await press('Board')

    await until(`!!${element(task)}`)

    expect(
      await page.evaluate(`(() => {
      const panel = ${element('.worker-panel')}.getBoundingClientRect()
      const inside = [...document.querySelectorAll('.worker-tab, .worker-actions button, .channel-attention :is(p, button), .board-task > *')]
        .filter(node => { const box = node.getBoundingClientRect(); return box.width === 0 || box.left < panel.left || box.right > panel.right + 1 })
        .map(node => node.textContent)
      const scrolls = [...document.querySelectorAll('.worker-panel, .worker-tabs, .worker-tab-list, .channel-attention, .board')]
        .filter(node => node.scrollWidth > node.clientWidth)
        .map(node => node.className)
      return [inside, scrolls, document.documentElement.scrollWidth <= innerWidth]
    })()`),
    ).toEqual([[], [], true])
  },
)
