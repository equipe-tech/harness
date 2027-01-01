import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(
  import.meta.resolve('./App.starting-chat.browser.fixture.ts'),
  { stylesheets: ['tokens', 'styles'] },
)

const draft = 'document.querySelector("message-field")'
const send = 'document.querySelector(".composer .send:not(:disabled)")'
const sent = 'JSON.parse(document.body.dataset.sent ?? "[]")'

const desktop = async () => {
  const page = await openPage({ body: '<body data-environments>', width: 1240, height: 820 })

  const until = async (condition: string) => {
    expect([condition, await waitFor(page, condition, 30_000)]).toEqual([condition, true])
  }

  const shown = (text: string) => until(`document.body.innerText.includes('${text}')`)

  const click = async (name: string) => {
    const button = `[...document.querySelectorAll('button')].find(b =>
      b.textContent.includes('${name}') || b.getAttribute('aria-label') === '${name}')`

    await until(`${button} !== undefined`)

    await page.evaluate(`${button}.click()`)
  }

  const edit = async (text: string) => {
    await until(`${draft} !== null`)

    await page.evaluate(`${draft}.focus()`)

    await page.cdp('Input.insertText', { text })
  }

  const signal = (name: string) => page.evaluate(`document.dispatchEvent(new Event('${name}'))`)

  await shown('Review checkout')

  await shown('Index invoices')

  return { page, until, click, shown, edit, signal }
}

test('same thread and path, independent editors, delayed reply and a partial outage across rapid switches', async () => {
  const { page, until, click, shown, edit, signal } = await desktop()

  await shown('Import them')

  await edit('Local note')

  await click('Index invoices')

  await shown('Build an invoice index.')

  await edit('Only on Build')

  await until(`${send} !== null`)

  await page.evaluate(`${send}.click()`)

  await until(`${sent}.length === 1`)

  await click('Review checkout')

  await shown('Check the new checkout.')

  await edit('Studio note')

  await signal('deliver')

  await signal('offline')

  await shown('Showing the last update')

  await shown('Running at the last update')

  await edit(' offline')

  expect(await page.evaluate(`${send} === null`)).toBe(true)

  await click('Import customers')

  await shown('Import them')

  await until(`${draft}?.textContent === 'Local note'`)

  await click('Review checkout')

  await shown('Showing the last update')

  await until(`${draft}?.textContent === 'Studio note offline'`)

  await click('Reconnect')

  await until("!document.body.innerText.includes('Showing the last update')")

  await until(`${draft}?.textContent === 'Studio note offline'`)

  expect(await page.evaluate(sent)).toMatchObject([
    {
      id: '3a8c540b-626c-4d7d-a6e0-fd2927b86185',
      rpc: { tag: 'SubmitThreadInput', payload: { id: 'other', text: 'Only on Build' } },
    },
  ])
})

test('a remote start stays on its selected node while another authority is in front', async () => {
  const { page, until, click, shown, edit, signal } = await desktop()

  await click('New chat in harness on Build · 3a8c540b')

  await shown('From origin/next')

  await edit('Implement checkout')

  await until(`${send} !== null`)

  await page.evaluate(`${send}.click()`)

  await until(`${sent}.length === 1`)

  await click('Review checkout')

  await shown('Check the new checkout.')

  await signal('deliver')

  await edit('Review, not implement')

  expect(await page.evaluate(sent)).toMatchObject([
    {
      id: '3a8c540b-626c-4d7d-a6e0-fd2927b86185',
      rpc: {
        tag: 'CreateThread',
        payload: {
          project: '/work/harness',
          text: 'Implement checkout',
          remoteProject: { owner: 'team', name: 'harness' },
          checkout: {
            _tag: 'NewWorktree',
            base: 'next',
            fromRemote: true,
            source: { remote: 'origin', branch: 'next' },
          },
        },
      },
    },
  ])

  await until(`${draft}?.textContent === 'Review, not implement'`)
})
