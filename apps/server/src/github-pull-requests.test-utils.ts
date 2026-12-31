import { Effect, Layer, Redacted, Schema, Sink, Stream } from 'effect'
import type { Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import type { Pull, Repository, World } from './fake-github-world.test-utils.ts'
import { fakeGitHubCli } from './github-pull-requests.fixture.ts'
import { GitHubPullRequests } from './github-pull-requests.ts'

const decodeInput = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

export const commit = (number: number) => number.toString(16).padStart(40, '0')

export const pull = (number: number, fields: Pull = {}) => ({
  id: `PR_${number}`,
  number,
  title: `Change ${number}`,
  url: `https://github.com/team/app/pull/${number}`,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: null,
  headRefOid: commit(number),
  headRefName: `feat/${number}`,
  baseRefName: 'main',
  isCrossRepository: false,
  headRepositoryOwner: { login: 'team' },
  headRepository: { name: 'app', owner: { login: 'team' } },
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  updatedAt: '2026-12-01T00:00:00Z',
  isInMergeQueue: false,
  isMergeQueueEnabled: false,
  mergeQueueEntry: null,
  reviewThreads: { nodes: [] },
  timelineItems: { nodes: [] },
  commits: {
    nodes: [
      {
        commit: {
          oid: fields['checkedCommit'] ?? commit(number),
          statusCheckRollup: fields['rollup'] ?? null,
        },
      },
    ],
  },
  ...fields,
})

export const checks = (
  contexts: ReadonlyArray<Pull>,
  ...laterPages: ReadonlyArray<ReadonlyArray<Pull>>
) => ({
  laterPages,
  rollup: {
    contexts: {
      pageInfo: { hasNextPage: laterPages.length > 0, endCursor: '0' },
      nodes: contexts,
    },
  },
})

export const run = (name: string, conclusion: string | null, startedAt: string) => ({
  __typename: 'CheckRun',
  id: `CR_${name}`,
  name,
  status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED',
  conclusion,
  detailsUrl: `https://github.com/team/app/runs/${name}`,
  startedAt,
  completedAt: conclusion === null ? null : startedAt,
  checkSuite: { workflowRun: { workflow: { name: 'CI' } } },
})

export const repository = (
  pulls: ReadonlyArray<Pull>,
  fields: Partial<Repository> = {},
): Repository => ({
  defaultBranch: 'main',
  parent: null,
  permission: 'ADMIN',
  preferred: 'SQUASH',
  stacks: [],
  pulls,
  ...fields,
})

export const world = (fields: Partial<World>): World => ({
  repositories: {},
  script: {},
  stackless: false,
  ...fields,
})

export const reply = (
  code: number,
  body: unknown,
  stderr = '',
): NonNullable<World['script'][string][number]> => ({
  code,
  stdout: typeof body === 'string' ? body : JSON.stringify(body),
  stderr,
})

export const offline = reply(1, '', 'error connecting to api.github.com')

const spawnerFor = ({ respond }: ReturnType<typeof fakeGitHubCli>) =>
  ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== 'StandardCommand') {
        return yield* Effect.die('Unexpected pipeline')
      }

      const { stdin, env } = command.options
      const token = env?.['GH_TOKEN']

      const input = Stream.isStream(stdin)
        ? yield* Stream.mkString(stdin.pipe(Stream.decodeText()))
        : ''

      const { code, stdout, stderr } = respond(
        command.args.map(String),
        input,
        Redacted.isRedacted(token) ? Redacted.value(token) : token,
      )

      const exitCode = ChildProcessSpawner.ExitCode(code)

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(exitCode),
        exitStatus: Effect.succeed({ _tag: 'Exited', code: exitCode }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(stdout)),
        stderr: Stream.encodeText(Stream.make(stderr)),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      })
    }),
  )

export type DecodedCall = {
  readonly kind: string
  readonly path: string
  readonly input: unknown
  readonly token: string | undefined
}

export const withGitHub = <A, E>(
  state: World,
  use: (context: {
    readonly service: GitHubPullRequests['Service']
    readonly calls: Effect.Effect<ReadonlyArray<DecodedCall>>
  }) => Effect.Effect<A, E, Scope.Scope>,
) => {
  const cli = fakeGitHubCli(state)

  const calls = Effect.sync(() =>
    cli.calls.map(({ kind, path, input, token }) => ({
      kind,
      path,
      input: input === '' ? null : decodeInput(input),
      token,
    })),
  )

  const layer = GitHubPullRequests.make('gh').pipe(
    Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawnerFor(cli))),
  )

  return Effect.gen(function* () {
    const service = yield* GitHubPullRequests

    return yield* use({ service, calls })
  }).pipe(Effect.scoped, Effect.provide(layer), Effect.timeout('30 seconds'), Effect.runPromise)
}
