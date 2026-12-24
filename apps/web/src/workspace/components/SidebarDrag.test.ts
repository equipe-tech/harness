import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./SidebarDrag.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'sidebar-drag'],
})

const gesture = (page: Bun.WebView, steps: string) =>
  page.evaluate(`(async () => {
    let transfer
    const fire = (selector, type, dataTransfer = transfer) => !document.querySelector(selector).dispatchEvent(
      new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true })
    )
    const start = selector => {
      transfer = new DataTransfer()
      return fire(selector, 'dragstart')
    }
    const highlight = () => document.querySelector('[data-sidebar-drop]')?.id ?? null
    const refresh = () => new Promise(resolve => {
      const control = document.querySelector('#refresh')
      const observer = new MutationObserver(() => {
        observer.disconnect()
        resolve()
      })
      observer.observe(control, { subtree: true, childList: true, characterData: true })
      control.click()
    })
    ${steps}
  })()`)

const result = async (page: Bun.WebView) => {
  expect(await waitFor(page, "document.querySelector('output')?.textContent")).toBe(true)

  return page.evaluate(
    String.raw`document.querySelector('output').textContent.split('\n').map(JSON.parse)`,
  )
}

test('keeps the picked memberships including an offscreen row when live data and selection change', async () => {
  const page = await openPage({ width: 360, height: 640 })

  expect(
    await gesture(
      page,
      `
    start('#picked')
    await refresh()
    const over = fire('#heading span', 'dragover')
    const before = highlight()
    const dropped = fire('#heading span', 'drop')
    return { over, before, dropped, after: highlight(), repeat: fire('#heading', 'drop') }
  `,
    ),
  ).toEqual({ over: true, before: 'heading', dropped: true, after: null, repeat: false })

  expect(await result(page)).toEqual([
    {
      project: '/one',
      group: 'second',
      expectedMemberships: [
        { thread: 'hidden', group: 'original' },
        { thread: 'picked', group: null },
      ],
    },
  ])
})

test('moves an unpicked thread from its drag-start group to the current group of a pinned member', async () => {
  const page = await openPage()

  expect(
    await gesture(
      page,
      `
    start('#single')
    await refresh()
    fire('#member span', 'dragenter')
    return [highlight(), fire('#member span', 'drop')]
  `,
    ),
  ).toEqual(['member', true])

  expect(await result(page)).toEqual([
    {
      project: '/one',
      group: 'new-target',
      expectedMemberships: [{ thread: 'single', group: 'first' }],
    },
  ])
})

test('refuses a drop on a row that changed group until another dragover approves the new group', async () => {
  const page = await openPage()

  expect(
    await gesture(
      page,
      `
    start('#single')
    fire('#member span', 'dragover')
    const before = highlight()
    await refresh()
    const moved = [highlight(), fire('#member span', 'drop')]
    start('#single')
    fire('#member span', 'dragover')
    return { before, moved, approved: [highlight(), fire('#member span', 'drop')] }
  `,
    ),
  ).toEqual({ before: 'member', moved: [null, false], approved: ['member', true] })

  expect(await result(page)).toEqual([
    {
      project: '/one',
      group: 'new-target',
      expectedMemberships: [{ thread: 'single', group: 'changed' }],
    },
  ])
})

test('clears invalid targets and removes membership only on the source project heading', async () => {
  const page = await openPage()

  expect(
    await gesture(
      page,
      `
    start('#single')
    fire('#heading', 'dragover')
    const foreign = fire('#other', 'dragover')
    const invalid = highlight()
    const ungrouped = fire('#picked', 'dragover')
    const same = fire('#single', 'dragover')
    fire('#project', 'dragover')
    const rejected = fire('#foreign', 'drop')
    const after = highlight()
    const stale = fire('#project', 'drop')
    start('#single')
    fire('#project', 'dragover')
    return { foreign, invalid, ungrouped, same, rejected, after, stale,
      target: highlight(), removed: fire('#project', 'drop') }
  `,
    ),
  ).toEqual({
    foreign: false,
    invalid: null,
    ungrouped: false,
    same: false,
    rejected: false,
    after: null,
    stale: false,
    target: 'project',
    removed: true,
  })

  expect(await result(page)).toEqual([
    {
      project: '/one',
      group: null,
      expectedMemberships: [{ thread: 'single', group: 'first' }],
    },
  ])
})

test('drag leave clears the target and Escape or drag end cancels the gesture', async () => {
  const page = await openPage()

  expect(
    await gesture(
      page,
      `
    start('#single')
    fire('#heading', 'dragover')
    fire('#heading', 'dragleave')
    const left = highlight()
    fire('#heading', 'dragover')
    const escape = () => !document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true
    }))
    const before = highlight()
    const handled = escape()
    const cancelled = [highlight(), fire('#heading', 'drop'), escape()]
    start('#single')
    fire('#heading', 'dragover')
    fire('#single', 'dragend')
    return { left, before, handled, cancelled, ended: [highlight(), fire('#heading', 'drop')] }
  `,
    ),
  ).toEqual({
    left: null,
    before: 'heading',
    handled: true,
    cancelled: [null, false, false],
    ended: [null, false],
  })
})

test('refuses mixed selections and inactive rows without claiming file or text drags', async () => {
  const page = await openPage({ body: '<body data-mixed>' })

  expect(
    await gesture(
      page,
      `
    const invalid = ['#picked', '#worker', '#archived', '#starting'].map(start)
    const text = new DataTransfer()
    text.setData('text/plain', 'single')
    const files = new DataTransfer()
    files.items.add(new File(['hello'], 'note.txt'))
    const external = [text, files].map(data => {
      start('#single')
      fire('#heading', 'dragover')
      return [fire('#heading', 'dragover', data), highlight(), fire('#heading', 'drop', data)]
    })
    return { invalid, external }
  `,
    ),
  ).toEqual({
    invalid: [true, true, true, true],
    external: [
      [false, null, false],
      [false, null, false],
    ],
  })
})
