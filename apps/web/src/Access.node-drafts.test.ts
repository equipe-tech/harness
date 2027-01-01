import { expect, test } from 'bun:test'

import { sessionTests } from './access-browser.test-utils.ts'

const { sessionTab } = sessionTests()

test('locks every node draft, rejects delayed writes and preserves a newer group version', async () => {
  const result = await sessionTab(`
    const node = 'harness/node/3a8c540b-626c-4d7d-a6e0-fd2927b86185/'
    const key = node + draft + '/group'
    const tabAccess = tab.contentWindow.openTab('old', 'bound')
    const other = tab.contentWindow.openTab()
    const store = tabAccess.storage
    store.setItem(key, 'old draft')
    other.storage.setItem(key, 'new draft')
    store.removeItem(key)
    const kept = other.storage.getItem(key)
    for (const area of ['drafts/other','new-chat-draft','room-drafts/room']) {
      store.setItem(node + 'harness/' + area, 'private')
    }
    let revoked = false
    tab.contentWindow.harnessDesktop = {nodes:{revoke: () => revoked = true}}
    const lockedWrite = await navigator.locks.request(draft, () => {
      tabAccess.lock()
      return [failureOf(() => store.setItem(key, 'later')),revoked]
    })
    return [kept,lockedWrite,await locked,Object.keys(localStorage).filter(key=>key.includes(node))]
  `)

  expect(result).toEqual(['new draft', ['InvalidStateError', true], '/locked', []])
})

test('replacing a local pairing hides the previous node replies before the storage event arrives', async () => {
  const result = await sessionTab(`
    const key = 'harness/node/3a8c540b-626c-4d7d-a6e0-fd2927b86185/harness/drafts/other'
    const first = tab.contentWindow.openTab('old', 'bound')
    first.storage.setItem(key, 'first')
    const second = tab.contentWindow.openTab('new', 'replacement')
    const initial = second.storage.getItem(key)
    second.storage.setItem(key, 'second')
    return [initial, failureOf(() => first.storage.setItem(key, 'later')),
     failureOf(() => first.storage.removeItem(key)), second.storage.getItem(key)]
  `)

  expect(result).toEqual([null, 'InvalidStateError', 'InvalidStateError', 'second'])
})
