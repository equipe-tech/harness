import { expect, test } from 'bun:test'

import { Schema } from 'effect'

import { Checkout } from './checkout.ts'

const worktree = { _tag: 'NewWorktree', base: 'main' } as const

test('preserves an optional manual worktree name with valid Git branch components', () => {
  const named = { ...worktree, name: 'feature/ajusté-4.2' }
  const decode = Schema.decodeUnknownSync(Checkout)

  expect(decode(named)).toEqual(named)
  expect(decode(worktree)).toEqual(worktree)
})

test.each([
  '',
  'HEAD',
  '@',
  '-flag',
  '/root',
  'trailing/',
  'two//parts',
  '.hidden',
  'a/.b',
  'demo.lock/path',
  'a..b',
  'tail.',
  'ref@{1}',
  'with space',
  'fix/login\u00a0',
  '\u00a0fix/login',
  'fix/line\u2028break',
  'fix/paragraph\u2029break',
  'fix/invalid\ud800',
  'with\tcontrol',
  'del\u007f',
  'a~b',
  'a^b',
  'a:b',
  'a?b',
  'a*b',
  'a[b',
  String.raw`a\b`,
])('rejects invalid manual worktree name %j', (name) => {
  expect(Schema.is(Checkout)({ ...worktree, name })).toBe(false)
})
