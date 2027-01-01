import type { ThreadId } from '@harness/contracts/ids'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { Redacted } from 'effect'

import { fetchCheckoutBranch } from './checkout-fetch.ts'
import type { PublishFetch } from './checkout-fetch.ts'
import { conflict, isOid, localGit } from './checkout-repair-path.ts'
import { unavailable } from './workspace-unavailable.ts'

type Starts = ThreadCatalog['Service']['starts']

type Pin = {
  readonly id: ThreadId
  readonly allocation: string
  readonly head: string | null
}

const pinRef = (allocation: string) => `refs/harness/starts/${allocation}`
const marker = (allocation: string) => `harness-start-${allocation}`

const retained = Effect.fnUntraced(function* (project: string, { head, allocation }: Pin) {
  const ref = pinRef(allocation)

  const current = yield* localGit(project, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)',
    ref,
  ])

  if (!current) {
    return
  }

  const [name, commit, type, symbolic] = current.split('\0')

  if (name !== ref || !isOid(commit) || type !== 'commit' || symbolic !== '') {
    return yield* conflict()
  }

  if (head === null) {
    const log = yield* localGit(project, ['reflog', 'show', '-1', '--format=%H %gs', ref, '--'])

    if (log !== `${commit} ${marker(allocation)}`) {
      return yield* conflict()
    }
  } else if (head !== commit) {
    return yield* conflict()
  }

  return commit
})

export const reserveRemoteCommit = Effect.fnUntraced(function* (
  starts: Starts,
  { project, inputId }: CreateThread,
  start: Pin & { readonly url: Redacted.Redacted<string> },
  publish?: PublishFetch,
) {
  const { allocation, head, id, url } = start
  const commit = yield* retained(project, start)

  const record = (chosen: string) =>
    starts.pinHead(id, inputId, chosen).pipe(
      Effect.mapError(unavailable),
      Effect.filterOrFail((saved) => saved === chosen, conflict),
    )

  if (commit) {
    return head ?? (yield* record(commit))
  }

  const retain = Effect.fnUntraced(function* (chosen: string) {
    if (!isOid(chosen)) {
      return yield* conflict()
    }

    yield* starts.retainPin(id, project).pipe(Effect.mapError(unavailable))

    yield* localGit(
      project,
      [
        'update-ref',
        '--create-reflog',
        '--no-deref',
        '-m',
        marker(allocation),
        pinRef(allocation),
        chosen,
        '',
      ],
      'WorktreeConflict',
    )

    yield* record(chosen)
  }, Effect.uninterruptible)

  if (head) {
    yield* retain(head)

    return head
  }

  return yield* fetchCheckoutBranch(project, 'next', { remote: 'origin', url }, publish, retain)
})

export const releaseRemotePins = (starts: Starts, id?: ThreadId) =>
  starts.releasablePins(id).pipe(
    Effect.flatMap((pins) =>
      Effect.forEach(
        pins,
        (pin) =>
          Effect.gen(function* () {
            const commit = yield* retained(pin.project, pin)

            if (commit) {
              yield* localGit(pin.project, [
                'update-ref',
                '--no-deref',
                '-d',
                pinRef(pin.allocation),
                commit,
              ])
            }

            yield* starts.forgetPin(pin.id)
          }).pipe(
            Effect.catch(() =>
              Effect.logWarning('Could not release a remote start pin.', { id: pin.id }),
            ),
          ),
        { discard: true },
      ),
    ),
    Effect.catch(() => Effect.logWarning('Could not read remote start pins.')),
  )
