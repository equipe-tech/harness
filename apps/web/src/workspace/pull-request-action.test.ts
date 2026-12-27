import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { CheckoutChanges, PullRequestStack } from '@harness/contracts/pull-request'

import { actionLabel, fixAction, menuActions, pullRequestAction } from './pull-request-action.ts'
import type { ActionScope } from './pull-request-action.ts'
import { layer, linked } from './pull-request.test-utils.ts'

const clean: CheckoutChanges = {
  files: [],
  total: 0,
  additions: 0,
  deletions: 0,
  published: true,
  ahead: 0,
  behind: 0,
}

const dirty = { ...clean, total: 2 }

const scope = (change: Partial<ActionScope> = {}): ActionScope => {
  const primary = linked()

  return {
    linked: [primary],
    primary,
    changes: clean,
    repository: { owner: 'acme', name: 'app' },
    merging: false,
    ...change,
  }
}

const of = (...items: ReadonlyArray<ReturnType<typeof linked>>) =>
  scope({ linked: items, primary: items[0] })

const stack = (
  source: PullRequestStack['source'],
  below: ReturnType<typeof layer>,
): PullRequestStack => ({
  source,
  base: 'main',
  position: 2,
  layers: [below, layer(236)],
})

const blocked = layer(227, { checks: 'Failing' })

const cases: ReadonlyArray<readonly [string, ActionScope, string]> = [
  ['merged and nothing uncommitted', of(linked({ state: 'Merged' })), 'Archive'],
  [
    'merged beside a closed one',
    of(linked({ state: 'Merged' }), linked({ number: 2, state: 'Closed' })),
    'Archive',
  ],
  [
    'merged with uncommitted work',
    { ...of(linked({ state: 'Merged' })), changes: dirty },
    'Create pull request',
  ],
  ['closed without a merge', of(linked({ state: 'Closed' })), ''],
  ['a running merge before local work', scope({ merging: true, changes: dirty }), 'Merging…'],
  ['uncommitted work without a pull request', of(), ''],
  [
    'uncommitted work and no pull request',
    scope({ linked: [], primary: undefined, changes: dirty }),
    'Create pull request',
  ],
  [
    'uncommitted work without a GitHub repository',
    scope({ linked: [], primary: undefined, changes: dirty, repository: null }),
    '',
  ],
  [
    'uncommitted work over a conflict',
    { ...of(linked({ merge: 'Conflict' })), changes: dirty },
    'Push changes',
  ],
  ['unpushed commits', scope({ changes: { ...clean, ahead: 1 } }), 'Push changes'],
  ['a restack', of(linked({ merge: 'Conflict' }, { restack: 'BelowMoved' })), 'Rebase stack'],
  ['a conflict', of(linked({ merge: 'Conflict', checks: 'Failing' })), 'Resolve conflicts'],
  ['failing checks', of(linked({ checks: 'Failing', review: 'ChangesRequested' })), 'Fix checks'],
  [
    'requested changes',
    of(linked({ review: 'ChangesRequested', state: 'Draft' })),
    'Address review',
  ],
  ['unresolved comments', of(linked({ unresolved: 1 })), 'Address review'],
  ['a draft', of(linked({ state: 'Draft', stack: stack('Native', blocked) })), 'Mark as ready'],
  [
    'a blocked layer below',
    of(linked({ checks: 'Pending', stack: stack('Native', blocked) })),
    'Open #227',
  ],
  [
    'the queue before pending checks',
    of(linked({ checks: 'Pending', queue: { position: 2 } })),
    'In the merge queue, position 2',
  ],
  [
    'pending checks of a layer that lands too',
    of(linked({ stack: stack('Native', layer(227, { checks: 'Pending' })) })),
    'Checks running',
  ],
  [
    'a queued pull request',
    of(linked({ queue: { position: 2 } })),
    'In the merge queue, position 2',
  ],
  ['a required review', of(linked({ review: 'Required', merge: 'Blocked' })), 'Review required'],
  ['a blocking rule', of(linked({ merge: 'Blocked' })), 'Blocked by repository rules'],
  [
    'an unknown merge state',
    of(linked({ merge: 'Unknown', canMerge: false })),
    'Checking mergeability',
  ],
  ['no right to merge', of(linked({ canMerge: false })), 'You cannot merge this pull request'],
  ['a mergeable pull request', scope(), 'Merge'],
  ['a merge queue', of(linked({ usesQueue: true })), 'Add to queue'],
  [
    'a pull request that only a merge queue can take',
    of(linked({ usesQueue: true, merge: 'Blocked' })),
    'Add to queue',
  ],
  [
    'a branch behind the base of a merge queue',
    of(linked({ usesQueue: true, merge: 'Behind' })),
    'Add to queue',
  ],
  [
    'a native stack with an open layer below',
    of(linked({ stack: stack('Native', layer(227)) })),
    'Merge stack on GitHub',
  ],
  [
    'a queued native stack with an open layer below',
    of(linked({ usesQueue: true, stack: stack('Native', layer(227)) })),
    'Merge stack on GitHub',
  ],
  [
    'a native stack whose layer below already merged',
    of(linked({ stack: stack('Native', layer(227, { state: 'Merged', merge: 'Unknown' })) })),
    'Merge',
  ],
  ['an inferred stack', of(linked({ stack: stack('Inferred', layer(227)) })), 'Merge'],
  [
    'committed work on an unpublished branch',
    scope({ linked: [], primary: undefined, changes: { ...clean, published: false, ahead: 2 } }),
    'Create pull request',
  ],
  ['merged with unknown changes', { ...of(linked({ state: 'Merged' })), changes: null }, ''],
  [
    'merged with unpushed commits',
    { ...of(linked({ state: 'Merged' })), changes: { ...clean, ahead: 1 } },
    'Create pull request',
  ],
  ['a branch behind its base', of(linked({ merge: 'Behind' })), 'Update branch'],
  [
    'a layer below behind the base',
    of(linked({ stack: stack('Native', layer(227, { merge: 'Behind' })) })),
    'Update branch',
  ],
  [
    'uncommitted work beside the pull request of another branch',
    { ...of(linked({}, { current: false })), changes: dirty },
    'Create pull request',
  ],
  [
    'failing checks of another branch',
    of(linked({ checks: 'Failing' }, { current: false })),
    'Open #236 in a new thread',
  ],
  [
    'a conflict of a branch that has a thread',
    of(
      linked(
        { merge: 'Conflict' },
        { current: false, layerThreads: [{ number: 236, thread: ThreadId.make('layer') }] },
      ),
    ),
    'Go to the thread of #236',
  ],
  [
    'a conflict of a linked repository that is not checked out',
    of(linked({ owner: 'other', merge: 'Conflict' }, { current: false, source: 'Manual' })),
    'Its branch is not checked out here',
  ],
  ['a mergeable pull request of another branch', of(linked({}, { current: false })), 'Merge'],
]

test.each(cases)('offers the one action for %s', (_name, input, label) => {
  expect(actionLabel(pullRequestAction(input))).toBe(label)
})

test('never aims an agent action at the checkout for the pull request of another branch', () => {
  const other = linked(
    { state: 'Draft', checks: 'Failing', merge: 'Behind' },
    { current: false, restack: 'BelowMoved' },
  )

  const offered = { ...of(other), changes: dirty }

  expect(fixAction(offered)).toBeUndefined()

  expect(menuActions(offered).map(actionLabel)).toEqual([
    'Create pull request',
    'Open #236 in a new thread',
    'Mark as ready',
  ])
})

test('offers no new thread for a pull request whose fork was deleted', () => {
  const orphan = of(
    linked({ checks: 'Failing', headRepository: null }, { current: false, layerThreads: [] }),
  )

  expect(actionLabel(pullRequestAction(orphan))).toBe('Its branch is not checked out here')
})

test('offers one fix and leaves the other legal actions to the menu', () => {
  const draft = {
    ...of(linked({ state: 'Draft', checks: 'Failing', merge: 'Conflict' })),
    changes: dirty,
  }

  expect(fixAction(draft)).toEqual({ _tag: 'Agent', action: 'Conflicts' })

  expect(menuActions(draft).map(actionLabel)).toEqual([
    'Push changes',
    'Fix checks',
    'Mark as ready',
  ])

  expect(fixAction(scope())).toBeUndefined()
  expect(menuActions(scope()).map(actionLabel)).toEqual(['Merge'])

  expect(menuActions({ ...scope(), changes: dirty }).map(actionLabel)).toEqual([
    'Push changes',
    'Merge',
  ])

  const stacked = of(linked({ stack: stack('Native', layer(227)) }))

  expect(menuActions({ ...stacked, changes: dirty }).map(actionLabel)).toEqual(['Push changes'])

  expect(menuActions(stacked).map(actionLabel)).toEqual(['Merge stack on GitHub'])

  const unapproved = of(linked({ usesQueue: true, review: 'ChangesRequested', merge: 'Blocked' }))

  expect(fixAction(unapproved)).toEqual({ _tag: 'Agent', action: 'Review' })
  expect(menuActions(unapproved)).toEqual([])
})

test('offers no fix while the pull request merges or after it merged', () => {
  const failing = of(linked({ checks: 'Failing' }))

  expect(fixAction({ ...failing, merging: true })).toBeUndefined()
  expect(fixAction(of(linked({ checks: 'Failing', state: 'Merged' })))).toBeUndefined()
})
