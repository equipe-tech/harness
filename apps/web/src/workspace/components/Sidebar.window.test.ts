import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./Sidebar.window.fixture.ts'), {
  stylesheets: [
    'tokens',
    'styles',
    'sidebar-drag',
    'sidebar-selection',
    'bulk-threads',
    'inbox',
    'lifecycle-views',
  ],
})

const mount = (width: number, height: number, projects = false) =>
  openPage({
    width,
    height,
    head: '<meta http-equiv="Content-Security-Policy" content="style-src \'self\'">',
    body: `<body ${projects ? 'data-projects' : ''}>`,
  })

const sidebar = "document.getElementById('workspace-sidebar')"
const row = (index: number) => `document.querySelector('#thread-row-entry-${index} .thread-row')`

const complete = (index: number) =>
  `document.querySelector('[aria-label="Complete Task ${index}"]')`

const item = (label: string) =>
  `document.activeElement.role === 'menuitem' && document.activeElement.textContent === '${label}'`

const rows = "document.querySelectorAll('button[data-status]').length"
const search = "document.querySelector('input[type=search]')"

const view = (name: string) =>
  `Array.from(document.querySelectorAll('.sidebar button')).find(button => button.textContent.startsWith('${name}'))`

const pickView = async (page: Awaited<ReturnType<typeof openPage>>, label: string) => {
  await page.evaluate('document.querySelector(\'[aria-label="View options"]\').click()')

  const item = `Array.from(document.querySelectorAll('[role=menuitem]')).find(item => item.textContent === '${label}')`

  expect(await waitFor(page, `!!${item}`)).toBe(true)

  await page.evaluate(`${item}.click()`)
}

const recordMenus = `(() => {
  window.opened = []
  new MutationObserver((changes) => {
    for (const { target } of changes) {
      if (target.hasAttribute('data-menu-open')) window.opened.push(target.querySelector('.thread-title').textContent)
    }
  }).observe(document.body, { subtree: true, attributeFilter: ['data-menu-open'] })
})()`

test('leaves a held touch on a draggable row to the drag and opens the menu of a held heading', async () => {
  const page = await mount(360, 640)

  expect(await waitFor(page, `!!${row(1)}`)).toBe(true)

  await page.evaluate(recordMenus)

  const keepsDefault = await page.evaluate(`
    [${row(1)}, document.querySelector('.project-head > .project-row')].map((target) => {
      const { x, y } = target.getBoundingClientRect()
      const touch = new Touch({ identifier: 1, target, clientX: x + 9, clientY: y + 9 })
      return target.dispatchEvent(
        new TouchEvent('touchstart', { touches: [touch], bubbles: true, cancelable: true })
      )
    })`)

  expect(keepsDefault).toEqual([true, true])

  expect(await waitFor(page, 'window.opened.length > 0')).toBe(true)

  expect(await page.evaluate('window.opened')).toEqual(['Work'])
})

test('replaces the native menu of a normal row but not of a starting row or a rename field', async () => {
  const page = await openPage({ width: 360, height: 640, body: '<body data-renaming>' })

  const rename = 'document.querySelector(\'[aria-label="Rename Task 120"]\')'

  expect(await waitFor(page, `!!${row(119)} && !!${rename} && !!${row(121)}`)).toBe(true)

  await page.evaluate(recordMenus)

  const keepsNativeMenu = (target: string) =>
    page.evaluate(
      `${target}.dispatchEvent(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 300, pointerType: 'mouse' }))`,
    )

  expect(await keepsNativeMenu(row(119))).toBe(true)

  expect(await keepsNativeMenu(rename)).toBe(true)

  expect(await keepsNativeMenu(row(121))).toBe(false)

  expect(await waitFor(page, 'window.opened.length > 0')).toBe(true)

  expect(await page.evaluate('window.opened')).toEqual(['Task 121'])
})

test('keeps set-aside threads in bounded shelves at the end of a narrow sidebar', async () => {
  const page = await openPage({ width: 360, height: 640, body: '<body data-lifecycle>' })

  expect(
    await page.evaluate(
      `[${view('Completed')}.textContent, ${view('Snoozed')}.textContent, ${view('Inbox')}.textContent]`,
    ),
  ).toEqual(['Completed120', 'Snoozed120', 'Inbox'])

  expect(await page.evaluate(`${rows} === 1 && ${row(120)}?.ariaCurrent === 'true'`)).toBe(true)

  await page.evaluate(`${view('Completed')}.click()`)

  expect(await waitFor(page, `${rows} === 11 && !!${row(119)} && !${row(109)}`)).toBe(true)

  await page.evaluate(`${view('Show 10 more')}.click()`)

  expect(await waitFor(page, `${rows} === 21 && !!${row(100)} && !${row(99)}`)).toBe(true)

  await page.evaluate(`${view('Completed')}.click()`)

  await page.evaluate(`${view('Snoozed')}.click()`)

  expect(await waitFor(page, `${row(121)}?.ariaDescription.includes('Snoozed until')`)).toBe(true)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

  expect(await waitFor(page, `${row(239)}?.ariaDescription.includes('Snoozed indefinitely')`)).toBe(
    true,
  )

  expect(await page.evaluate(`${sidebar}.scrollWidth <= ${sidebar}.clientWidth`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)
})

test('windows the Inbox at phone width and reaches the oldest and newest unread results', async () => {
  const page = await openPage({ width: 360, height: 640, body: '<body data-inbox>' })

  await page.evaluate(`${view('Inbox')}.click()`)

  expect(
    await waitFor(
      page,
      `${row(0)}?.hasAttribute('data-triaged') && ${row(120)}?.ariaCurrent === 'true'`,
    ),
  ).toBe(true)

  expect(await page.evaluate(`${sidebar}.scrollWidth <= ${sidebar}.clientWidth`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

  expect(await waitFor(page, `${row(238)}?.closest('li').ariaSetSize === '240'`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)
})

test('bounds the narrow sidebar and keeps the focused thread, its neighbors and menu reachable on a deep scroll', async () => {
  const page = await mount(360, 640)

  expect(await waitFor(page, `${row(120)}?.ariaCurrent === 'true'`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)

  expect(
    await page.evaluate(
      `[${row(120)}.closest('li').ariaPosInSet, ${row(120)}.closest('li').ariaSetSize]`,
    ),
  ).toEqual(['121', '240'])

  const extent = await page.evaluate(`${sidebar}.scrollHeight`)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight / 2`)

  expect(await waitFor(page, `${row(124)}`)).toBe(true)

  await page.evaluate(`${row(124)}.focus()`)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

  expect(await waitFor(page, `${row(238)}`)).toBe(true)

  expect(await page.evaluate(`${sidebar}.scrollHeight`)).toBe(extent)

  expect(await page.evaluate(`document.activeElement === ${row(124)} && !!${row(125)}`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)

  const menu = 'document.querySelector(\'[aria-label="Task 238 options"]\')'

  await page.evaluate(`${menu}.click()`)

  expect(
    await waitFor(
      page,
      `${menu}.ariaExpanded === 'true' && document.activeElement.role === 'menuitem'`,
    ),
  ).toBe(true)

  await page.press('Escape')

  expect(await waitFor(page, `${menu}.ariaExpanded === 'false'`)).toBe(true)

  await page.evaluate(`${row(238)}.click()`)

  expect(await waitFor(page, `${row(238)}.ariaCurrent === 'true'`)).toBe(true)
})

test('reaches the archive, complete and menu buttons of a row with the Tab key', async () => {
  const page = await mount(1200, 640)

  expect(await waitFor(page, `${row(120)}?.ariaCurrent === 'true'`)).toBe(true)

  const mouse = await page.evaluate("matchMedia('(hover: hover) and (pointer: fine)').matches")

  const actions = ['Archive Task 1', 'Complete Task 1', 'Task 1 options']

  await page.evaluate(`${row(1)}.focus()`)

  for (const label of mouse ? actions : ['Select Task 1', ...actions]) {
    await page.press('Tab')

    expect(await waitFor(page, `document.activeElement.ariaLabel === '${label}'`)).toBe(true)

    expect(
      await page.evaluate(
        "getComputedStyle(document.activeElement.closest('.row-actions') ?? document.activeElement).opacity",
      ),
    ).toBe('1')
  }

  await page.press('Enter')

  expect(await waitFor(page, item('Pin to top'))).toBe(true)

  await page.press('End')

  await page.press('ArrowUp')

  await page.press('ArrowUp')

  expect(await waitFor(page, item('Copy'))).toBe(true)

  await page.press('ArrowRight')

  expect(await waitFor(page, item('Thread reference'))).toBe(true)

  await page.press('ArrowLeft')

  expect(await waitFor(page, item('Copy'))).toBe(true)
})

test('moves the focus to the next row when the keyboard completes a thread', async () => {
  const page = await mount(1200, 640)

  expect(await waitFor(page, `${row(120)}?.ariaCurrent === 'true'`)).toBe(true)

  await page.evaluate(`${row(1)}.focus()`)

  while (!(await page.evaluate(`document.activeElement === ${complete(1)}`))) {
    await page.press('Tab')
  }

  await page.press('Enter')

  expect(await waitFor(page, `document.activeElement === ${row(2)}`)).toBe(true)
})

test('gives active and idle rows one height and keeps the scroll extent to the end', async () => {
  const page = await openPage({ width: 360, height: 640, body: '<body data-active>' })

  expect(await waitFor(page, `${row(120)}?.ariaCurrent === 'true'`)).toBe(true)

  expect(await page.evaluate(`[${row(0)}.offsetHeight, ${row(1)}.offsetHeight]`)).toEqual([48, 48])

  const extent = await page.evaluate(`${sidebar}.scrollHeight`)

  for (const [share, index] of [
    ['0.5', 124],
    ['1', 239],
  ] as const) {
    await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight * ${share}`)

    expect(await waitFor(page, `!!${row(index)}`)).toBe(true)

    expect(await page.evaluate(`${sidebar}.scrollHeight`)).toBe(extent)

    expect(await page.evaluate(rows)).toBeLessThan(80)
  }
})

test('adds only the alert to the scroll extent while a failed rename stays offscreen', async () => {
  const extent = `${sidebar}.scrollHeight`
  const field = 'document.querySelector(\'[aria-label="Rename Task 120"]\')'

  const plain = await openPage({ width: 360, height: 640, body: '<body data-active>' })

  expect(await waitFor(plain, `${row(120)}?.ariaCurrent === 'true'`)).toBe(true)

  const baseline = await plain.evaluate<number>(extent)

  const page = await openPage({ width: 360, height: 640, body: '<body data-active data-renaming>' })

  expect(await waitFor(page, `document.activeElement === ${field}`)).toBe(true)

  expect(await page.evaluate(`${field}.closest('.inline-rename-row').offsetHeight`)).toBe(48)

  expect(await waitFor(page, `${extent} === ${baseline + 20}`)).toBe(true)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

  expect(await waitFor(page, `!!${row(239)}`)).toBe(true)

  expect(await page.evaluate(`[!!${field}, ${extent}]`)).toEqual([true, baseline + 20])
})

test('filters across all threads without losing search focus or expanding the DOM on view changes', async () => {
  const page = await mount(1200, 640)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

  await page.evaluate("document.querySelectorAll('aside button')[1].click()")

  expect(await waitFor(page, `document.activeElement === ${search} && !!${row(2)}`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)

  const filter = (value: string) =>
    page.evaluate(`(() => {
      const field = ${search}
      field.value = ${JSON.stringify(value)}
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)

  await filter('tAsK 171')

  expect(await waitFor(page, `${rows} === 1 && !!${row(171)}`)).toBe(true)

  expect(await page.evaluate(`${row(171)}.querySelector('mark')?.textContent`)).toBe('Task 171')

  await filter('71')

  expect(await waitFor(page, `${row(171)}?.querySelector('mark')?.textContent === '71'`)).toBe(true)

  await filter('i')

  expect(await waitFor(page, `${rows} === 1`)).toBe(true)

  expect(
    await page.evaluate(
      `Array.from(document.querySelectorAll('.thread-title mark'), mark => mark.textContent)`,
    ),
  ).toEqual(['İ', 'i', 'i'])

  await filter('\u0307i')

  expect(
    await waitFor(
      page,
      `document.querySelector('.thread-title mark')?.textContent.startsWith('\u0307')`,
    ),
  ).toBe(true)

  expect(await page.evaluate("document.querySelector('.thread-title').textContent")).toBe(
    'A\u0307İizmir',
  )

  expect(await page.evaluate("document.querySelector('.thread-title mark').textContent")).toBe(
    '\u0307İi',
  )

  await filter('')

  expect(
    await waitFor(
      page,
      `document.activeElement === ${search} && ${row(120)}?.ariaCurrent === 'true'`,
    ),
  ).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)

  await page.evaluate("document.querySelectorAll('aside button')[1].click()")

  expect(await waitFor(page, `!${search}`)).toBe(true)

  await pickView(page, 'Group by status')

  expect(await waitFor(page, `!${search} && !!${row(1)}`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)

  await pickView(page, 'Archived threads')

  expect(await waitFor(page, `${row(359)}?.closest('li').ariaSetSize === '120'`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)
})

test('windows project headings too and preserves collapse, preview permissions and scroll extent', async () => {
  const page = await mount(360, 640, true)

  const project = 'document.querySelector(\'button[title="Project 124"]\')'

  const extent = await page.evaluate(`${sidebar}.scrollHeight`)

  expect(
    await page.evaluate("document.querySelectorAll('button[aria-expanded]').length"),
  ).toBeLessThan(80)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight / 2`)

  expect(await waitFor(page, `${project}?.ariaExpanded === 'true' && !!${row(124)}`)).toBe(true)

  expect(
    await page.evaluate(`${row(124)}.closest('li').querySelector('[aria-haspopup]')`),
  ).toBeNull()

  await page.evaluate(`${project}.focus()`)

  await page.evaluate(`${project}.click()`)

  expect(
    await waitFor(
      page,
      `document.activeElement === ${project} && ${project}.ariaExpanded === 'false' && !${row(124)}`,
    ),
  ).toBe(true)

  await page.evaluate(`${project}.click()`)

  expect(await waitFor(page, `${project}.ariaExpanded === 'true' && !!${row(124)}`)).toBe(true)

  expect(await page.evaluate(`${sidebar}.scrollHeight`)).toBe(extent)

  await page.evaluate(`${row(124)}.focus()`)

  await page.evaluate(`${sidebar}.scrollTop = 0`)

  expect(await waitFor(page, `!!${row(2)} && !${row(119)}`)).toBe(true)

  await page.press('Tab')

  expect(await page.evaluate(`document.activeElement.matches('button[title="Project 125"]')`)).toBe(
    true,
  )
})
