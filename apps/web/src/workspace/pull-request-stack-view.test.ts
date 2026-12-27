import { expect, test } from 'bun:test'

import { listedStatus, stackSummary } from './pull-request-stack-view.ts'
import { pullRequestVerdict } from './pull-request-verdict.ts'
import { layer, linked } from './pull-request.test-utils.ts'

const statuses = (below: Parameters<typeof layer>[1], top: Parameters<typeof layer>[1] = {}) => {
  const layers = [layer(1, below), layer(2, top)] as const
  const stack = { source: 'Native' as const, base: 'main', position: 2, layers }

  const { pullRequest } = linked({ ...top, number: 2, stack })

  return layers.map((entry) => listedStatus(undefined, entry, pullRequest).text)
}

test('names the layer that blocks a ready one and keeps the trouble of its own', () => {
  expect(statuses({})).toEqual(['Ready', 'Ready'])

  expect(statuses({ checks: 'Failing' })).toEqual(['Checks failing', 'Blocked by #1'])

  expect(statuses({ checks: 'Failing' }, { merge: 'Conflict' })).toEqual([
    'Checks failing',
    'Conflicts',
  ])
})

test('marks a linked pull request with the state of its own record', () => {
  const own = linked({ number: 2, state: 'Closed' })
  const holder = linked({ number: 1 }).pullRequest

  expect(listedStatus(own, layer(2), holder)).toMatchObject({
    text: 'Closed',
    tone: 'Failed',
    mark: { text: 'Closed', tone: 'Failed' },
  })
})

test('keeps the merge of a stack in its summary while comments are unresolved', () => {
  const layers = [layer(1), layer(2)] as const

  const subject = linked({
    number: 2,
    unresolved: 1,
    stack: { source: 'Native', base: 'main', position: 2, layers },
  })

  const verdict = pullRequestVerdict({
    linked: subject,
    owned: true,
    detail: null,
    hold: null,
    repository: null,
    merging: false,
    now: 0,
    time: String,
  })

  expect(stackSummary(subject, verdict)).toMatchObject({
    title: '1 unresolved comment',
    step: { label: 'Merge stack · 2' },
  })
})
