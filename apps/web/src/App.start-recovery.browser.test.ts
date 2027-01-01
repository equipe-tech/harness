import { expect, test } from 'bun:test'

import { desktopFixture } from './desktop-browser.test-utils.ts'

const desktop = desktopFixture()

type Sent = ReadonlyArray<{ readonly rpc: { readonly payload: unknown } }>

const studio = 'bcf179fe-3e16-428f-9194-fe42f314e454'
const field = 'document.querySelector("main message-field")'
const send = 'document.querySelector("main .composer .send:not(:disabled)")'
const sent = 'JSON.parse(document.body.dataset.sent ?? "[]")'
const heading = 'document.querySelector("main h1")?.textContent.trim()'
const model = 'document.querySelector("main .model-selector")'
const modelSearch = 'document.querySelector(\'.menu-model input[placeholder="Search models"]\')'
const modelOptions = '[...document.querySelectorAll(\'.menu-model [role="option"]\')]'

const grouped = {
  entry: 'New chat in Release',
  tag: 'CreateThreadInGroup',
  scope: { project: '/work/harness', group: 'release' },
}

const single = {
  entry: 'New chat in harness',
  tag: 'CreateThread',
  scope: { project: '/work/harness' },
}

const open = async (
  { click, shown, until }: Awaited<ReturnType<typeof desktop>>,
  entry: string,
) => {
  await click('Review checkout')

  await shown('Check the new checkout.')

  await click(entry)

  await until(`${field} !== null && ${heading} === 'New chat'`)
}

const submit = async ({ page, until }: Awaited<ReturnType<typeof desktop>>, count: number) => {
  await until(`${field}?.textContent === 'Implement checkout' && ${send} !== null`)

  await page.evaluate(`${send}.click()`)

  await until(`${sent}.length === ${count}`)

  return await page.evaluate<Sent>(sent)
}

const offeredModels = async (
  { page, until }: Awaited<ReturnType<typeof desktop>>,
  name: string,
) => {
  await until(`${model} !== null`)

  await page.evaluate(`${model}.click()`)

  await until(
    `document.activeElement === ${modelSearch} &&
      ${modelOptions}.some((option) => option.textContent.trim() === '${name}')`,
  )

  const selected = await page.evaluate<ReadonlyArray<string>>(
    `${modelOptions}.filter((option) => option.ariaSelected === 'true')
      .map((option) => option.textContent.trim())`,
  )

  await page.press('Escape')

  await until(`${model}.ariaExpanded === 'false' && document.activeElement === ${model}`)

  return selected
}

test.each([grouped, single])(
  'Send after a lost $tag reply checks the same start on its node when the default model changed',
  async ({ entry, tag, scope }) => {
    const browser = await desktop('data-grouped')

    const { page, until, click, shown, edit, signal } = browser

    await open(browser, entry)

    await edit('Implement checkout')

    await submit(browser, 1)

    await signal('offline')

    await shown('The node did not confirm this chat, and it may have started.')

    await click('Index invoices')

    await shown('Build an invoice index.')

    await click(entry)

    await edit('Only on Build')

    await signal('default')

    await click('Review checkout')

    await click('Reconnect')

    await until("!document.body.innerText.includes('Showing the last update')")

    await signal('deliver')

    await open(browser, entry)

    expect(await offeredModels(browser, 'gpt-6.2-terra')).toEqual(['gpt-6.2-sol'])

    expect(await page.evaluate<string>(`${model}.innerText`)).toContain('6.2 Sol')

    const requests = await submit(browser, 2)

    const [created, recovered] = requests

    expect(created).toMatchObject({
      id: studio,
      rpc: { tag, payload: { ...scope, text: 'Implement checkout', model: 'gpt-6.2-sol' } },
    })

    expect(recovered).toMatchObject({ id: studio, rpc: { tag: 'GetRemoteThreadStart' } })

    expect(recovered?.rpc.payload).toEqual(created?.rpc.payload)

    await until(`${heading} === 'Started once'`)

    await click('Index invoices')

    await shown('Build an invoice index.')

    await click(entry)

    await until(`${field}?.textContent === 'Only on Build'`)

    expect(await page.evaluate<Sent>(sent)).toEqual(requests)
  },
)

test('a grouped start left in flight by a reload is checked on its node, not created again', async () => {
  const browser = await desktop('data-grouped data-paired')

  const { page, until, edit } = browser

  await open(browser, grouped.entry)

  await edit('Implement checkout')

  const [created] = await submit(browser, 1)

  await until(
    `Object.entries(localStorage).some(([key, value]) =>
      key.includes('/node/${studio}/harness/new-chat-draft/') && value.includes('"submitted"'))`,
  )

  await page.navigate(await page.evaluate<string>('location.href'))

  await open(browser, grouped.entry)

  expect(await submit(browser, 1)).toMatchObject([
    { id: studio, rpc: { tag: 'GetRemoteThreadStart', payload: created?.rpc.payload } },
  ])

  await until(`${heading} === 'Started once'`)
})
