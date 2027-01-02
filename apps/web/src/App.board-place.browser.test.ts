import { expect, test } from 'bun:test'

import { element, focused, mounted, reply } from './App.room-page.fixture.ts'

const scroller = '.board'
const loading = '[aria-label="Loading the board"]'
const row = '[aria-label="Task 20, In progress"]'

const boardTab = `[...document.querySelectorAll('.worker-tab-select')].find(tab => tab.textContent === 'Board')`

const button = (text: string) =>
  `[...document.querySelectorAll('.board button')].find(button => button.textContent === '${text}')`

const opened = async (body = '') => {
  const room = await mounted(1440, `<body data-board data-tasks="40" ${body}>`)

  const emit = (name: string, detail: unknown) =>
    room.page.evaluate(
      `document.dispatchEvent(new CustomEvent('${name}', { detail: ${JSON.stringify(detail)} }))`,
    )

  const press = async (control: string, key = 'Enter') => {
    await room.until(`!!${control}`)

    await room.page.evaluate(`${control}.focus()`)

    await room.page.press(key)
  }

  const board = (shown: 'Opened' | 'Held' | 'Off', change = {}) =>
    emit('board-page', { shown, ...change })

  await room.click('[aria-label="Open room"], [aria-label="Room for Checkout"]')

  await press(boardTab)

  await room.until(`!!${element(row)}`)

  return { ...room, emit, press, board, reader: (id: string | null) => emit('board-reader', id) }
}

const reading = async () => {
  const room = await opened()

  const { page, until, press } = room

  await press(element(row))

  await until(`!!${element('.board-facts')}`)

  await page.evaluate(`new Promise((resolve) => {
    const board = ${element(scroller)}
    board.addEventListener('scrollend', resolve, { once: true })
    board.scrollTop = 420
  })`)

  return room
}

const place = `[document.activeElement.ariaLabel, ${element(scroller)}.scrollTop, ${element(row)}?.ariaExpanded]`
const inPanel = "document.activeElement.closest('.worker-panel') !== null"

test('a new reader of the same Board gives the open task its focus and scroll back', async () => {
  const { page, until, board, reader } = await reading()

  await board('Held')

  await reader('search')

  await until(`!!${element(loading)}`)

  await until("document.body.dataset.reader === 'search'")

  expect(
    await page.evaluate(
      `[document.body.dataset.reader, document.querySelectorAll('.board button, .board h3').length, ${inPanel}]`,
    ),
  ).toEqual(['search', 0, true])

  await board('Opened')

  await until(`!!${element(row)}`)

  expect(await page.evaluate(place)).toEqual(['Task 20, In progress', 420, 'true'])
})

test('a focus the user moved while the Board loads is never taken back', async () => {
  const { page, until, board, reader } = await reading()

  await board('Held')

  await reader('search')

  await until(`!!${element(loading)}`)

  await page.evaluate(`${element(reply)}.focus()`)

  await board('Opened')

  await until(`!!${element(row)}`)

  expect(await page.evaluate(`[${focused(reply)}, ${element(scroller)}.scrollTop]`)).toEqual([
    true,
    420,
  ])
})

test('a task that is gone for the new reader gives its focus to nothing else', async () => {
  const { page, until, board, reader } = await reading()

  await board('Held')

  await reader('search')

  await until(`!!${element(loading)}`)

  await board('Opened', { tasks: 3 })

  await until(`!!${element('.board-task-title')}`)

  expect(await page.evaluate(focused('.channel-board'))).toBe(true)

  await board('Opened', { tasks: 40 })

  await until(`!!${element(row)}`)

  expect(await page.evaluate(focused('.channel-board'))).toBe(true)
})

const recorded = (page: Bun.WebView) =>
  page.evaluate(`(() => {
    const panel = document.querySelector('.worker-panel')
    window.states = []
    window.texts = []
    const record = () => {
      const board = panel.querySelector('.board')
      if (!board) return
      const state = board.dataset.state
      if (states.at(-1) !== state) states.push(state)
      for (const node of board.querySelectorAll('.board-ended, [role=alert]')) texts.push(node.textContent)
      if (state === 'Empty') window.left = [board.childNodes.length, board.textContent]
    }
    new MutationObserver(record).observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-state'] })
    record()
  })()`)

test('a new reader after Off passes through an empty Board and never through recovery', async () => {
  const { page, until } = await reading()

  await recorded(page)

  await page.evaluate(`new Promise((resolve) => {
    const emit = (name, detail) => document.dispatchEvent(new CustomEvent(name, { detail }))
    const observer = new MutationObserver(() => {
      if (document.querySelector('.board .board-task')) return
      observer.disconnect()
      emit('board-page', { shown: 'Opened' })
      emit('board-reader', 'search')
      resolve()
    })
    observer.observe(document.querySelector('.worker-panel'), { childList: true, subtree: true, attributes: true })
    emit('board-page', { shown: 'Off' })
  })`)

  await until(`!!${element(row)}`)

  expect(await page.evaluate('texts')).toEqual([])

  expect(await page.evaluate('states')).toEqual(['Opened', 'Empty', 'Loading', 'Opened'])

  expect(await page.evaluate('left')).toEqual([0, ''])

  expect(await page.evaluate(place)).toEqual(['Task 20, In progress', 420, 'true'])
})

test('a lasting Off shows an empty Board, then recovery, and asks for nothing by itself', async () => {
  const { page, until, board, reader } = await reading()

  const watches = await page.evaluate('document.body.dataset.watches')

  await recorded(page)

  await board('Off')

  await until(`!!${button('Load again')}`)

  expect(await page.evaluate('states')).toEqual(['Opened', 'Empty', 'Closed'])

  expect(
    await page.evaluate(
      `[document.body.dataset.watches, ${element(row)}, ${focused('.channel-board')}, !!${element('.worker-panel [role=alert]')}]`,
    ),
  ).toEqual([watches, null, true, false])

  await board('Opened')

  await reader('search')

  await until(`!!${element(row)}`)

  expect(await page.evaluate(place)).toEqual(['Task 20, In progress', 420, 'true'])
})

test('Load again brings a chosen task back where it was', async () => {
  const { page, until, press, board } = await reading()

  await board('Off')

  await until(`!!${button('Load again')}`)

  await board('Opened')

  await press(button('Load again'))

  await until(`!!${element(row)}`)

  expect(await page.evaluate(`${element(row)}.ariaExpanded`)).toBe('true')
})

test('Load again keeps the keyboard in the panel, and on the button if the Board stays closed', async () => {
  const { page, until, press, board } = await opened()

  await board('Off')

  await press(button('Load again'))

  await until("document.body.dataset.watches === '2'")

  await until(`document.activeElement === ${button('Load again')}`)

  await board('Held')

  await page.press('Enter')

  await until(`!!${element(loading)}`)

  expect(await page.evaluate(focused('.channel-board'))).toBe(true)

  await board('Opened')

  await until(`!!${element(row)}`)

  expect(await page.evaluate(focused('.channel-board'))).toBe(true)
})

test('a Board that stops being offered keeps its tab and the keyboard, and comes back in place', async () => {
  const { page, until, reader } = await reading()

  await reader(null)

  await until("document.querySelector('.channel-board').textContent.includes('no board right now')")

  expect(await page.evaluate(focused('.channel-board'))).toBe(true)

  await reader('Fix login')

  await until(`!!${element(row)}`)

  expect(await page.evaluate(place)).toEqual(['Task 20, In progress', 420, 'true'])
})

test('without a Board its own tab stays, and Room keeps the keyboard outside the group', async () => {
  const { page, until, press, reader } = await opened('data-outside')

  await reader(null)

  await press(boardTab)

  expect(
    await page.evaluate(`[document.activeElement === ${boardTab}, ${boardTab}.ariaPressed]`),
  ).toEqual([true, 'true'])

  await page.evaluate(
    "[...document.querySelectorAll('.worker-tab-select')].find(tab => tab.textContent === 'Room').focus()",
  )

  await page.press('Enter')

  await until(focused('aside[aria-label="Room"] h2'))
})
