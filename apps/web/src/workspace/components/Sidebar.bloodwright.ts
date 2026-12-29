import { expect, test } from 'bloodwright-core/runner'
import type { Page } from 'bloodwright-core/runner'

import { fixturePage, until } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./Sidebar.window.fixture.ts'), {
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

const mount = (page: Page, projects = false) =>
  open(page, {
    head: '<meta http-equiv="Content-Security-Policy" content="style-src \'self\'">',
    body: `<body ${projects ? 'data-projects' : ''}>`,
  })

const sidebar = "document.getElementById('workspace-sidebar')"
const rowButton = (index: number) => `button[title^="Task ${index} ("]`
const row = (index: number) => `document.querySelector('${rowButton(index)}')`
const rows = "document.querySelectorAll('button[data-status]').length"
const fewRows = `${rows} < 80`
const search = "document.querySelector('input[type=search]')"

const focusedItem = (label: string) =>
  `document.activeElement.role === 'menuitem' && document.activeElement.textContent === '${label}'`

const complete = (index: number) =>
  `document.querySelector('[aria-label="Complete Task ${index}"]')`

const view = (page: Page, name: string) =>
  page.locator('.sidebar button').filter({ hasText: new RegExp(`^${name}`) })

const pickView = async (page: Page, label: string) => {
  await page.locator('[aria-label="View options"]').click()

  await page.getByRole('menuitem', { name: label, exact: true }).click()
}

test.describe('at phone width', () => {
  test.use({ viewport: { width: 360, height: 640 } })

  test('keeps set-aside threads in bounded shelves at the end of a narrow sidebar', async ({
    page,
  }) => {
    await open(page, { body: '<body data-lifecycle>' })

    expect([
      await view(page, 'Completed').textContent(),
      await view(page, 'Snoozed').textContent(),
      await view(page, 'Inbox').textContent(),
    ]).toEqual(['Completed120', 'Snoozed120', 'Inbox'])

    expect(await page.evaluate(`${rows} === 1 && ${row(120)}?.ariaCurrent === 'true'`)).toBe(true)

    await view(page, 'Completed').click()

    await until(page, `${rows} === 11 && !!${row(119)} && !${row(109)}`)

    await view(page, 'Show 10 more').click()

    await until(page, `${rows} === 21 && !!${row(100)} && !${row(99)}`)

    await view(page, 'Completed').click()

    await view(page, 'Snoozed').click()

    await until(page, `${row(121)}?.title.includes('Snoozed until')`)

    await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

    await until(page, `${row(239)}?.title.includes('Snoozed indefinitely')`)

    expect(await page.evaluate(`${sidebar}.scrollWidth <= ${sidebar}.clientWidth`)).toBe(true)

    expect(await page.evaluate(fewRows)).toBe(true)
  })

  test('windows the Inbox at phone width and reaches the oldest and newest unread results', async ({
    page,
  }) => {
    await open(page, { body: '<body data-inbox>' })

    await view(page, 'Inbox').click()

    await until(
      page,
      `${row(0)}?.hasAttribute('data-triaged') && ${row(120)}?.ariaCurrent === 'true'`,
    )

    expect(await page.evaluate(`${sidebar}.scrollWidth <= ${sidebar}.clientWidth`)).toBe(true)

    expect(await page.evaluate(fewRows)).toBe(true)

    await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

    await until(page, `${row(238)}?.closest('li').ariaSetSize === '240'`)

    expect(await page.evaluate(fewRows)).toBe(true)
  })

  test('bounds the narrow sidebar and keeps the focused thread, its neighbors and menu reachable on a deep scroll', async ({
    page,
  }) => {
    await mount(page)

    await expect(page.locator(rowButton(120))).toHaveAttribute('aria-current', 'true')

    expect(await page.evaluate(fewRows)).toBe(true)

    expect(
      await page.evaluate(
        `[${row(120)}.closest('li').ariaPosInSet, ${row(120)}.closest('li').ariaSetSize]`,
      ),
    ).toEqual(['121', '240'])

    const extent = await page.evaluate(`${sidebar}.scrollHeight`)

    await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight / 2`)

    await until(page, `${row(124)}`)

    await page.evaluate(`${row(124)}.focus()`)

    await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

    await until(page, `${row(238)}`)

    expect(await page.evaluate(`${sidebar}.scrollHeight`)).toBe(extent)

    expect(await page.evaluate(`document.activeElement === ${row(124)} && !!${row(125)}`)).toBe(
      true,
    )

    expect(await page.evaluate(fewRows)).toBe(true)

    const menu = 'document.querySelector(\'[aria-label="Task 238 options"]\')'

    await page.locator('[aria-label="Task 238 options"]').press('Enter')

    await until(
      page,
      `${menu}.ariaExpanded === 'true' && document.activeElement.role === 'menuitem'`,
    )

    await page.keyboard.press('Escape')

    await until(page, `${menu}.ariaExpanded === 'false'`)

    await page.locator(rowButton(238)).click()

    await expect(page.locator(rowButton(238))).toHaveAttribute('aria-current', 'true')
  })

  test('gives active and idle rows one height and keeps the scroll extent to the end', async ({
    page,
  }) => {
    await open(page, { body: '<body data-active>' })

    await expect(page.locator(rowButton(120))).toHaveAttribute('aria-current', 'true')

    expect(await page.evaluate(`[${row(0)}.offsetHeight, ${row(1)}.offsetHeight]`)).toEqual([
      48, 48,
    ])

    const extent = await page.evaluate(`${sidebar}.scrollHeight`)

    for (const { share, index } of [
      { share: '0.5', index: 124 },
      { share: '1', index: 239 },
    ]) {
      await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight * ${share}`)

      await until(page, `!!${row(index)}`)

      expect(await page.evaluate(`${sidebar}.scrollHeight`)).toBe(extent)

      expect(await page.evaluate(fewRows)).toBe(true)
    }
  })

  test('adds only the alert to the scroll extent while a failed rename stays offscreen', async ({
    page,
  }) => {
    const extent = `${sidebar}.scrollHeight`
    const field = 'document.querySelector(\'[aria-label="Rename Task 120"]\')'

    await open(page, { body: '<body data-active>' })

    await until(page, `${row(120)}?.ariaCurrent === 'true'`)

    const baseline = await page.evaluate<number>(extent)

    await open(page, { body: '<body data-active data-renaming>' })

    await until(page, `document.activeElement === ${field}`)

    expect(await page.evaluate(`${field}.closest('.inline-rename-row').offsetHeight`)).toBe(48)

    await until(page, `${extent} === ${baseline + 20}`)

    await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

    await until(page, `!!${row(239)}`)

    expect(await page.evaluate(`[!!${field}, ${extent}]`)).toEqual([true, baseline + 20])
  })

  test('windows project headings too and preserves collapse, preview permissions and scroll extent', async ({
    page,
  }) => {
    await mount(page, true)

    const project = 'document.querySelector(\'button[title="Project 124"]\')'

    const extent = await page.evaluate(`${sidebar}.scrollHeight`)

    expect(
      await page.evaluate("document.querySelectorAll('button[aria-expanded]').length < 80"),
    ).toBe(true)

    await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight / 2`)

    await until(page, `${project}?.ariaExpanded === 'true' && !!${row(124)}`)

    expect(await page.evaluate(`${row(124)}.closest('li').querySelector('[aria-haspopup]')`)).toBe(
      null,
    )

    await page.evaluate(`${project}.focus()`)

    await page.evaluate(`${project}.click()`)

    await until(
      page,
      `document.activeElement === ${project} && ${project}.ariaExpanded === 'false' && !${row(124)}`,
    )

    await page.evaluate(`${project}.click()`)

    await until(page, `${project}.ariaExpanded === 'true' && !!${row(124)}`)

    expect(await page.evaluate(`${sidebar}.scrollHeight`)).toBe(extent)

    await page.evaluate(`${row(124)}.focus()`)

    await page.evaluate(`${sidebar}.scrollTop = 0`)

    await until(page, `!!${row(2)} && !${row(119)}`)

    await page.keyboard.press('Tab')

    expect(
      await page.evaluate(`document.activeElement.matches('button[title="Project 125"]')`),
    ).toBe(true)
  })
})

test.describe('in a medium window', () => {
  test.use({ viewport: { width: 1000, height: 640 } })

  test('swaps the group status for New chat under the mouse unless the status is focused or New chat is disabled', async ({
    page,
  }) => {
    await open(page, { body: '<body data-grouped>' })

    await page.evaluate(`(() => {
    for (const rule of Array.from(document.styleSheets).flatMap((sheet) => Array.from(sheet.cssRules))) {
      if (rule.media?.mediaText === '(hover: hover) and (pointer: fine)') rule.media.mediaText = 'all'
      else if (rule.media?.mediaText === '(hover: none)') rule.media.mediaText = 'not all'
    }
  })()`)

    const status = 'document.querySelector(\'[aria-label^="Open Task 0 in Release"]\')'
    const newChat = 'document.querySelector(\'[aria-label="New chat in Release"]\')'

    const slot = `(() => {
    const { x, y, width, height } = ${status}.getBoundingClientRect()
    const target = document.elementFromPoint(x + width / 2, y + height / 2)?.closest('button')

    return [getComputedStyle(${status}).opacity, getComputedStyle(${newChat}).opacity, target?.ariaLabel?.split(' ')[0]]
  })()`

    await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

    await until(page, `!!${status} && !!${newChat}`)

    await page.evaluate(`${status}.scrollIntoView({ block: 'center' })`)

    await until(page, `${slot}[2] === 'New'`)

    expect(await page.evaluate(slot)).toEqual(['1', '0', 'New'])

    const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const { x, y, height } = ${status}.closest('.thread-group-heading').getBoundingClientRect()

    return { x: x + 40, y: y + height / 2 }
  })()`)

    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })

    await until(page, `getComputedStyle(${newChat}).opacity === '1'`)

    expect(await page.evaluate(slot)).toEqual(['0', '1', 'New'])

    await page.evaluate(
      `${status}.closest('.thread-group-heading').querySelector('.project-row').focus()`,
    )

    await page.keyboard.press('Tab')

    expect(await page.evaluate(`document.activeElement === ${status}`)).toBe(true)

    expect(await page.evaluate(slot)).toEqual(['1', '0', 'Open'])

    await page.keyboard.press('Tab')

    expect(await page.evaluate(`document.activeElement === ${newChat}`)).toBe(true)

    expect(await page.evaluate(slot)).toEqual(['0', '1', 'New'])

    await page.evaluate(`${newChat}.blur()`)

    await page.evaluate(`${newChat}.disabled = true`)

    expect(await page.evaluate(slot)).toEqual(['1', '0', 'Open'])
  })
})

test.describe('in a wide window', () => {
  test.use({ viewport: { width: 1200, height: 640 } })

  test('reaches the archive, complete and menu buttons of a row with the Tab key', async ({
    page,
  }) => {
    await mount(page)

    await expect(page.locator(rowButton(120))).toHaveAttribute('aria-current', 'true')

    const mouse = await page.evaluate("matchMedia('(hover: hover) and (pointer: fine)').matches")

    const actions = ['Archive Task 1', 'Complete Task 1', 'Task 1 options']

    await page.evaluate(`${row(1)}.focus()`)

    for (const label of mouse ? actions : ['Select Task 1', ...actions]) {
      await page.keyboard.press('Tab')

      await until(page, `document.activeElement.ariaLabel === '${label}'`)

      expect(
        await page.evaluate(
          "getComputedStyle(document.activeElement.closest('.row-actions') ?? document.activeElement).opacity",
        ),
      ).toBe('1')
    }

    await page.keyboard.press('Enter')

    await until(page, focusedItem('Pin to top'))

    await page.keyboard.press('End')

    await page.keyboard.press('ArrowUp')

    await page.keyboard.press('ArrowUp')

    await until(page, focusedItem('Copy'))

    await page.keyboard.press('ArrowRight')

    await until(page, focusedItem('Thread reference'))

    await page.keyboard.press('ArrowLeft')

    await until(page, focusedItem('Copy'))
  })

  test('moves the focus to the next row when the keyboard completes a thread', async ({ page }) => {
    await mount(page)

    await expect(page.locator(rowButton(120))).toHaveAttribute('aria-current', 'true')

    await page.evaluate(`${row(1)}.focus()`)

    while (!(await page.evaluate(`document.activeElement === ${complete(1)}`))) {
      await page.keyboard.press('Tab')
    }

    await page.keyboard.press('Enter')

    await until(page, `document.activeElement === ${row(2)}`)
  })

  test('filters across all threads without losing search focus or expanding the DOM on view changes', async ({
    page,
  }) => {
    await mount(page)

    await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

    await page.evaluate("document.querySelectorAll('aside button')[1].click()")

    await until(page, `document.activeElement === ${search} && !!${row(2)}`)

    expect(await page.evaluate(fewRows)).toBe(true)

    const filter = async (value: string) => {
      await page.evaluate('document.activeElement.select()')

      await (value === ''
        ? page.keyboard.press('Backspace')
        : page.send('Input.insertText', { text: value }))
    }

    await filter('tAsK 171')

    await until(page, `${rows} === 1 && !!${row(171)}`)

    expect(await page.evaluate(`${row(171)}.querySelector('mark')?.textContent`)).toBe('Task 171')

    await filter('71')

    await until(page, `${row(171)}?.querySelector('mark')?.textContent === '71'`)

    await filter('i')

    await until(page, `${rows} === 1`)

    expect(
      await page.evaluate(
        `Array.from(document.querySelectorAll('.thread-title mark'), mark => mark.textContent)`,
      ),
    ).toEqual(['İ', 'i', 'i'])

    await filter('\u0307i')

    await until(
      page,
      `document.querySelector('.thread-title mark')?.textContent.startsWith('\u0307')`,
    )

    expect(await page.evaluate("document.querySelector('.thread-title').textContent")).toBe(
      'A\u0307İizmir',
    )

    expect(await page.evaluate("document.querySelector('.thread-title mark').textContent")).toBe(
      '\u0307İi',
    )

    await filter('')

    await until(page, `document.activeElement === ${search} && ${row(120)}?.ariaCurrent === 'true'`)

    expect(await page.evaluate(fewRows)).toBe(true)

    await page.locator('aside button').nth(1).click()

    await until(page, `!${search}`)

    await pickView(page, 'Group by status')

    await until(page, `!${search} && !!${row(1)}`)

    expect(await page.evaluate(fewRows)).toBe(true)

    await pickView(page, 'Archived threads')

    await until(page, `${row(359)}?.closest('li').ariaSetSize === '120'`)

    expect(await page.evaluate(fewRows)).toBe(true)
  })
})
