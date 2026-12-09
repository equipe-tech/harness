import { expect, test } from 'bun:test'

import { worktreeSlug } from './git-checkout.ts'

test('names a worktree after the prompt and gives each input without one its own name', () => {
  expect(worktreeSlug('Fix the login form', 'first-input')).toBe('fix-the-login-form')
  expect(worktreeSlug('', 'first-input')).toBe('thread-f1f7eee744cf')
  expect(worktreeSlug('', 'second-input')).toBe('thread-525ec5b3187e')
})
