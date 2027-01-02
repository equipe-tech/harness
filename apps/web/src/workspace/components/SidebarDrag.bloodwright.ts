import { expect, test } from 'bloodwright-core/runner'
import type { Page } from 'bloodwright-core/runner'

import { fixturePage } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./SidebarDrag.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'sidebar-drag'],
})

const gesture = (page: Page, steps: string) =>
  page.evaluate(`(async () => {
    let transfer
    const fire = (selector, type, dataTransfer = transfer, half = 'lower') => {
      const target = document.querySelector(selector)
      const { top, height } = target.getBoundingClientRect()
      const clientY = top + height * (half === 'upper' ? 0.25 : 0.75)
      return !target.dispatchEvent(
        new DragEvent(type, { dataTransfer, clientY, bubbles: true, cancelable: true })
      )
    }
    const look = selector => document.querySelector(selector).dataset.sidebarDrop ?? null
    const start = selector => {
      transfer = new DataTransfer()
      return fire(selector, 'dragstart')
    }
    const highlight = () => document.querySelector('[data-sidebar-drop]')?.id ?? null
    const refresh = () => new Promise(resolve => {
      const control = document.querySelector('#refresh')
      const observer = new MutationObserver(() => {
        observer.disconnect()
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      })
      observer.observe(control, { subtree: true, childList: true, characterData: true })
      control.click()
    })
    ${steps}
  })()`)

const result = async (page: Page) => {
  await expect(page.locator('output')).toHaveText(/./)

  return page.evaluate(
    String.raw`document.querySelector('output').textContent.split('\n').map(JSON.parse)`,
  )
}

test.describe('at phone width', () => {
  test.use({ viewport: { width: 360, height: 640 } })

  test('keeps the picked memberships including an offscreen row when live data and selection change', async ({
    page,
  }) => {
    await open(page)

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
})

test.describe('at the default size', () => {
  test.use({ viewport: { width: 800, height: 600 } })

  test('moves an unpicked thread from its drag-start group to the current group of a pinned member', async ({
    page,
  }) => {
    await open(page)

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

  test('refuses a drop on a row that changed group until another dragover approves the new group', async ({
    page,
  }) => {
    await open(page)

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

  test('clears invalid targets and removes membership only on the source project heading', async ({
    page,
  }) => {
    await open(page)

    expect(
      await gesture(
        page,
        `
    start('#single')
    fire('#heading', 'dragover')
    const foreign = fire('#other', 'dragover')
    const invalid = highlight()
    const same = fire('#single', 'dragover')
    fire('#project', 'dragover')
    const rejected = fire('#foreign', 'drop')
    const after = highlight()
    const stale = fire('#project', 'drop')
    start('#single')
    fire('#project', 'dragover')
    return { foreign, invalid, same, rejected, after, stale,
      target: highlight(), removed: fire('#project', 'drop') }
  `,
      ),
    ).toEqual({
      foreign: false,
      invalid: null,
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

  test('drag leave clears the target and Escape or drag end cancels the gesture', async ({
    page,
  }) => {
    await open(page)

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

  test('refuses mixed selections and inactive rows without claiming file or text drags', async ({
    page,
  }) => {
    await open(page, { body: '<body data-mixed>' })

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

  test('places a thread above or below the row under the pointer and joins the group of that row', async ({
    page,
  }) => {
    await open(page)

    expect(
      await gesture(
        page,
        `
    start('#single')
    const self = fire('#single', 'dragover')
    fire('#picked', 'dragover', transfer, 'upper')
    const above = look('#picked')
    const stale = fire('#picked', 'drop', transfer, 'lower')
    start('#single')
    fire('#picked', 'dragover', transfer, 'upper')
    fire('#picked', 'dragover', transfer, 'lower')
    return { self, above, stale, below: look('#picked'), dropped: fire('#picked', 'drop') }
  `,
      ),
    ).toEqual({ self: false, above: 'above', stale: false, below: 'below', dropped: true })

    expect(await result(page)).toEqual([
      {
        project: '/one',
        group: null,
        place: { anchor: 'picked', side: 'Below' },
        expectedMemberships: [{ thread: 'single', group: 'first' }],
      },
    ])
  })

  test('reorders pinned threads among themselves without changing their groups', async ({
    page,
  }) => {
    await open(page)

    expect(
      await gesture(
        page,
        `
    start('#pinned')
    const loose = [fire('#picked', 'dragover'), look('#picked')]
    fire('#member', 'dragover', transfer, 'upper')
    return { loose, member: look('#member'), dropped: fire('#member', 'drop', transfer, 'upper') }
  `,
      ),
    ).toEqual({ loose: [false, null], member: 'above', dropped: true })

    expect(await result(page)).toEqual([
      {
        project: '/one',
        place: { anchor: 'member', side: 'Above' },
        expectedMemberships: [{ thread: 'pinned', group: null }],
      },
    ])
  })

  test('moves a thread whose drag also carries a reference', async ({ page }) => {
    await open(page)

    expect(
      await gesture(
        page,
        `
    start('#single')
    transfer.setData(
      'application/x-harness-reference',
      JSON.stringify({ _tag: 'Thread', id: 'single' }),
    )
    return [fire('#heading', 'dragover'), fire('#heading', 'drop')]
  `,
      ),
    ).toEqual([true, true])

    expect(await result(page)).toEqual([
      {
        project: '/one',
        group: 'second',
        expectedMemberships: [{ thread: 'single', group: 'first' }],
      },
    ])
  })
})
