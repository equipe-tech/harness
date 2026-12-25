import type { PullRequest, PullRequestTarget } from '@harness/contracts/pull-request'
import type {
  DiffFiles,
  PullRequestActivity,
  PullRequestDetail,
} from '@harness/contracts/pull-request-detail'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

import { minute } from './preview-pull-request.ts'

const totalsPatch = `@@ -12,5 +12,9 @@
 export function expiredLogs(logs, now) {
-  const oldest = logs.map(roundedAge)
-  return oldest.filter((age) => age > limit)
+  const ages = logs.map((log) => now - log.closedAt)
+  const expired = ages.filter((age) => age > retention)
+  return expired.length
 }
${' '}
+export function retentionFor(command) {
+  return command.pinned ? Infinity : retention
+}`

const logsPatch = `@@ -1,8 +1,8 @@
 import { retention } from './retention.ts'
${' '}
-type LogView = { command: string; age: number }
+type LogView = { command: string; age: number; pinned: boolean }
${' '}
 export const logView = (log: Log, now: number): LogView => ({
   command: log.command,
-  age: roundedAge(log),
+  age: now - log.closedAt,
@@ -42,6 +42,9 @@ export const logList = (logs: ReadonlyArray<Log>) =>
   const open = logs.filter((log) => log.closedAt === null)
   const closed = logs.filter((log) => log.closedAt !== null)
${' '}
-  return [...open, ...closed]
+  const pinned = closed.filter((log) => log.pinned)
+  const rest = closed.filter((log) => !log.pinned)
+
+  return [...open, ...pinned, ...rest]
 }
${' '}`

const roundedPatch = `@@ -1,3 +0,0 @@
-export function roundedAge(log) {
-  return Math.round((Date.now() - log.closedAt) / 1000)
-}`

const testsPatch = `@@ -1,3 +1,8 @@
 import { expect, test } from 'bun:test'
${' '}
+test('keeps the log of a pinned command', () => {
+  expect(retentionFor({ pinned: true })).toBe(Infinity)
+})
+
 test('drops a log after a week', () => {`

const previewFiles = (head: string | null, base: string): DiffFiles => ({
  base,
  head,
  total: 6,
  files: [
    {
      path: 'packages/commands/src/retention.ts',
      state: 'Modified',
      additions: 6,
      deletions: 2,
      patch: totalsPatch,
    },
    {
      path: 'packages/commands/src/retention.test.ts',
      state: 'Modified',
      additions: 4,
      deletions: 0,
      patch: testsPatch,
      viewed: true,
    },
    {
      path: 'packages/commands/src/rounded-age.ts',
      state: 'Deleted',
      additions: 0,
      deletions: 3,
      patch: roundedPatch,
    },
    {
      path: 'packages/commands/src/views/log-view.ts',
      previousPath: 'packages/commands/src/views/log-row.ts',
      state: 'Renamed',
      additions: 6,
      deletions: 3,
      patch: logsPatch,
    },
    {
      path: 'docs/runbooks/command-logs.md',
      state: 'Added',
      additions: 2,
      deletions: 0,
      patch: '@@ -0,0 +1,2 @@\n+# Command logs\n+Logs expire after a week.',
    },
    {
      path: 'docs/images/retention.png',
      state: 'Added',
      additions: 0,
      deletions: 0,
      patch: null,
    },
  ],
})

const reviewed = ({ review, unresolved }: PullRequest) => {
  if (review === 'Approved') {
    return [{ name: 'ayla', state: 'Approved' as const }]
  }

  return review === 'ChangesRequested' || unresolved > 0
    ? [{ name: 'ayla', state: 'ChangesRequested' as const }]
    : []
}

const conversation = (
  id: string,
  line: number,
  at: number,
  body: string,
  resolved: boolean,
): PullRequestActivity => ({
  _tag: 'Conversation',
  id,
  path: 'packages/commands/src/retention.ts',
  line,
  resolved,
  outdated: false,
  comments: [{ id: `${id}-1`, author: 'ayla', body, at }],
  omitted: 0,
  at,
})

const previewDetail = (
  pullRequest: PullRequest,
  now: number,
  changes: Partial<PullRequestDetail> = {},
): PullRequestDetail => {
  const { state, title, head, unresolved, merge } = pullRequest
  const ended = state === 'Merged' || state === 'Closed'

  return {
    pullRequest,
    author: 'nothingrotf',
    createdAt: now - 12 * minute,
    body: `${title}.\n\n- covers a pinned command\n- keeps the current log unrounded in storage`,
    ended: ended ? { by: 'nothingrotf', at: now - 2 * minute } : null,
    behindBy: 0,
    reviewers: reviewed(pullRequest),
    suggested: ['ayla', 'davi'],
    comments: 2,
    openConversations: Math.max(1, unresolved),
    activity: [
      conversation(
        'PRRT_1',
        14,
        now - 6 * minute,
        'Should a pinned command expire? The runbook keeps it.',
        false,
      ),
      conversation('PRRT_2', 12, now - 9 * minute, 'Can this take the clock as an argument?', true),
      {
        _tag: 'Commit',
        id: head,
        author: 'nothingrotf',
        headline: title,
        at: now - 12 * minute,
      },
    ],
    omitted: false,
    autoMerge: null,
    canAutoMerge: state === 'Open' && merge !== 'Clean',
    canReopen: state === 'Closed',
    canDeleteBranch: state === 'Merged',
    ...changes,
  }
}

const sameRepository = (left: PullRequestTarget, right: PullRequestTarget) =>
  left.owner === right.owner && left.name === right.name

const shownLayer = (found: PullRequest, number: number): PullRequest | undefined => {
  const index = found.stack?.layers.findIndex((layer) => layer.number === number) ?? -1
  const layer = found.stack?.layers[index]

  return layer === undefined || found.stack === null
    ? undefined
    : {
        ...found,
        ...layer,
        base: found.stack.layers[index - 1]?.branch ?? found.stack.base,
        stack: { ...found.stack, position: index + 1 },
      }
}

export const previewPages = (
  pullRequests: ReadonlyArray<PullRequest>,
  now: number,
  details: ReadonlyMap<string, Partial<PullRequestDetail>>,
) => {
  const find = (target: PullRequestTarget) => {
    const held = pullRequests.filter((candidate) => sameRepository(candidate, target))

    const found =
      held.find(({ number }) => number === target.number) ??
      held.flatMap((candidate) => shownLayer(candidate, target.number) ?? [])[0]

    return found === undefined
      ? Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
      : Effect.succeed(found)
  }

  return {
    detail: ({ target }: { readonly target: PullRequestTarget }) =>
      Effect.map(find(target), (found) => previewDetail(found, now, details.get(found.url))),
    files: ({ target }: { readonly target: PullRequestTarget }) =>
      Effect.map(find(target), ({ head, base }) => previewFiles(head, base)),
    checkoutFiles: () => Effect.succeed(previewFiles(null, 'next')),
  }
}
