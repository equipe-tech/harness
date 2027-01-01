import { expect, test } from 'bun:test'

import { desktopFixture } from './desktop-browser.test-utils.ts'

const desktop = desktopFixture()

const repository = 'team/checkout-tools'
const repositoryField = 'document.querySelector(\'input[aria-label="GitHub repository"]\')'
const heading = 'document.querySelector("main h1")?.textContent.trim()'
const timeline = 'document.querySelector(\'main [aria-label="Conversation timeline"]\')'
const composer = 'document.querySelector(\'main [aria-label="New chat"]\')'
const project = 'document.querySelector("main button.project-context")'

const projectSearch =
  'document.querySelector(\'.menu-project input[placeholder="Search projects"]\')'

const option = (name: string) =>
  `[...document.querySelectorAll('.menu-project [role="option"]')].find(item =>
    item.textContent.trim() === ${JSON.stringify(name)})`

const startPreparation = async ({ page, click, until }: Awaited<ReturnType<typeof desktop>>) => {
  await click('Prepare repository')

  await until(`${repositoryField} !== null`)

  await page.evaluate(`${repositoryField}.focus()`)

  await page.cdp('Input.insertText', { text: repository })

  await click('Prepare')

  await until('document.body.dataset.prepared !== undefined')
}

const releasePreparation = async ({ signal, until }: Awaited<ReturnType<typeof desktop>>) => {
  await signal('deliver')

  await until('document.body.dataset.preparationRefreshed === "true"')
}

test('a late repository preparation keeps the newer thread open on Studio', async () => {
  const browser = await desktop('data-preparation')

  const { page, until, click, shown } = browser

  await click('Review checkout')

  await shown('Check the new checkout.')

  await startPreparation(browser)

  await click('Audit deployment')

  await until(
    `${heading} === 'Audit deployment' && ${timeline}?.innerText.includes('Audit the second checkout.')`,
  )

  await releasePreparation(browser)

  expect(
    await page.evaluate(`({
    heading: ${heading},
    transcript: ${timeline}?.innerText.includes('Audit the second checkout.'),
    newChat: ${composer} !== null
  })`),
  ).toEqual({ heading: 'Audit deployment', transcript: true, newChat: false })
})

test('a late repository preparation refreshes projects without changing the newer empty composer choice', async () => {
  const browser = await desktop('data-preparation')

  const { page, until, click } = browser

  await click('New chat in harness on Studio · bcf179fe')

  await until(`${project}?.textContent.trim() === 'harness'`)

  await startPreparation(browser)

  await page.evaluate(`${project}.click()`)

  await until(`document.activeElement === ${projectSearch}`)

  await page.cdp('Input.insertText', { text: 'Billing' })

  await until(`${projectSearch}.getAttribute('aria-activedescendant') === ${option('Billing')}?.id`)

  await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter' })

  await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter' })

  await until(`${project}?.textContent.trim() === 'Billing'`)

  expect(
    await page.evaluate(`${composer}?.querySelector('message-field')?.textContent.trim()`),
  ).toBe('')

  await releasePreparation(browser)

  await page.evaluate(`${project}.click()`)

  await until(`${option('checkout-tools')} !== undefined`)

  expect(await page.evaluate(`${project}?.textContent.trim()`)).toBe('Billing')
})
