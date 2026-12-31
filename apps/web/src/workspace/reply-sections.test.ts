import { expect, test } from 'bun:test'

import { replyHeadline } from './reply-sections.ts'

test.each([
  ['Renamed `__init__.py` to `main.py`. Tests pass.', 'Renamed __init__.py to main.py.'],
  ['## Read `src/**/x.ts` with **care**.', 'Read src/**/x.ts with care.'],
  ['1. See [the __plan__](https://a.test/1) first. Then go.', 'See the plan first.'],
  ['![Before and after](/tmp/shot.png)', 'Before and after'],
])('titles a reply with the visible text of its first sentence: %#', (reply, headline) => {
  expect(replyHeadline(reply)).toBe(headline)
})
