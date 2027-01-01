import { expect, test } from 'bun:test'

import { desktopFixture } from './desktop-browser.test-utils.ts'

const desktop = desktopFixture()

const draft = 'document.querySelector("message-field")'
const send = 'document.querySelector(".composer .send:not(:disabled)")'
const sent = 'JSON.parse(document.body.dataset.sent ?? "[]")'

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

test('a paired window flushes Local and parked replies with the same thread ID and restores each on reload', async () => {
  const { page, until, click, shown, edit, signal } = await desktop('data-paired')

  await click('Review checkout')

  await shown('Check the new checkout.')

  await edit('Node note')

  await click('Import customers')

  await shown('Import them')

  await edit('Local note')

  await signal('flush')

  await until('document.body.dataset.flushed !== undefined')

  expect(await page.evaluate('document.body.dataset.flushed')).toBe('true')

  await page.navigate(await page.evaluate<string>('location.href'))

  await shown('Import them')

  await until(`${draft} !== null`)

  expect(await page.evaluate(`${draft}.textContent`)).toBe('Local note')

  await click('Review checkout')

  await shown('Check the new checkout.')

  await until(`${draft} !== null`)

  expect(await page.evaluate(`${draft}.textContent`)).toBe('Node note')

  expect(
    await page.evaluate("Object.keys(localStorage).filter(key => key.includes('/drafts/')).sort()"),
  ).toEqual([
    'harness/workspace/bound/harness/drafts/other',
    'harness/workspace/bound/harness/node/bcf179fe-3e16-428f-9194-fe42f314e454/harness/drafts/other',
  ])
})
