import { expect, test } from 'bun:test'

import { EnvironmentId } from '@harness/contracts/ids'

import { environmentRoster } from './desktop-roster.ts'
import { calm, entry, waiting } from './window-attention.test-utils.ts'
import { isTrusted } from './workspace/environments.ts'

const shown = (roster: ReturnType<typeof environmentRoster>, owner: string, front: string) =>
  roster.directory(owner, front, null)?.entries.map(({ id }) => id)

const paired = () => {
  const roster = environmentRoster(entry('Local'))

  roster.entries.set('studio', entry('Studio'))

  return roster
}

test('a removed node serves no action and leaves the list at once, before its draft is saved', () => {
  const roster = paired()

  expect([roster.serves('studio'), shown(roster, 'local', 'local')]).toEqual([
    true,
    ['local', 'studio'],
  ])

  roster.remove('studio')

  expect([roster.serves('studio'), shown(roster, 'local', 'local')]).toEqual([false, undefined])
  expect(roster.entries.has('studio')).toBe(true)
})

test('a node removed while it is in front stays listed for every editor until the user leaves', () => {
  const roster = paired()

  roster.remove('studio')

  expect([shown(roster, 'studio', 'studio'), shown(roster, 'local', 'studio')]).toEqual([
    ['local', 'studio'],
    ['local', 'studio'],
  ])
})

test('a node that returns before its editor closed serves again', () => {
  const roster = paired()

  roster.remove('studio')

  roster.restore('studio')

  expect([roster.serves('studio'), roster.serves('unknown')]).toEqual([true, false])

  roster.forget('studio')

  expect(roster.serves('studio')).toBe(false)
})

const node = EnvironmentId.make('bcf179fe-3e16-428f-9194-fe42f314e454')
const asking = { preview: false, threads: [waiting(4)] }

const connected = () => {
  const roster = environmentRoster(entry('Local'))

  roster.entries.set(node, { ...entry('Studio'), id: node, state: 'Connecting' })

  roster.observe({ id: node, state: 'Online' })

  roster.confirm(node, asking)

  const trusts = () => {
    const current = roster.entries.get(node)

    return current !== undefined && isTrusted(current)
  }

  return { roster, trusts }
}

test.each([
  ['an ended session', { state: 'Revalidate', reason: 'Pairing' }],
  ['a removed node', { state: 'Unavailable', reason: 'NotFound' }],
] as const)('%s is trusted again only after the node confirms its rows', (_, lost) => {
  const { roster, trusts } = connected()
  const seen: Array<boolean> = []

  for (const next of [
    lost,
    { state: 'Connecting' },
    { state: 'Offline', reason: 'Connection' },
    { state: 'Online' },
  ] as const) {
    roster.observe({ id: node, ...next })

    seen.push(trusts())
  }

  expect(seen).toEqual([false, false, false, false])
  expect(roster.confirm(node, { ...asking, reconnecting: true })).toBe('Ignored')
  expect(trusts()).toBe(false)
  expect(roster.confirm(node, { preview: false, threads: [calm] })).toBe('Changed')
  expect([trusts(), roster.entries.get(node)?.threads]).toEqual([true, [calm]])
})

test('a plain network drop keeps the last rows trusted', () => {
  const { roster, trusts } = connected()

  roster.observe({ id: node, state: 'Offline', reason: 'Connection' })

  roster.observe({ id: node, state: 'Connecting' })

  expect([trusts(), roster.entries.get(node)?.stale, roster.entries.get(node)?.threads]).toEqual([
    true,
    true,
    [waiting(4)],
  ])
})

test('rows that arrive before the node is online confirm nothing', () => {
  const { roster, trusts } = connected()

  roster.observe({ id: node, state: 'Revalidate', reason: 'Pairing' })

  expect([roster.confirm(node, asking), trusts()]).toEqual(['Ignored', false])
})

test('a refused first connection reports its first confirmed rows to its own editor', () => {
  const roster = environmentRoster(entry('Local'))

  roster.entries.set(node, { ...entry('Studio'), id: node, state: 'Connecting' })

  roster.observe({ id: node, state: 'Revalidate', reason: 'Pairing' })

  roster.observe({ id: node, state: 'Online' })

  expect([
    roster.confirm(node, { ...asking, reconnecting: true }),
    roster.confirm(node, asking),
    roster.confirm(node, asking),
  ]).toEqual(['Ignored', 'Changed', 'Kept'])
})
