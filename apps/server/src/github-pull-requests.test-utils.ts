import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, Layer, Schema } from 'effect'
import type { Scope } from 'effect'

import { Call } from './fake-github-world.test-utils.ts'
import type { Pull, Repository, World } from './fake-github-world.test-utils.ts'
import { GitHubPullRequests } from './github-pull-requests.ts'

const decodeCall = Schema.decodeUnknownSync(Schema.fromJsonString(Call))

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
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  updatedAt: '2026-12-01T00:00:00Z',
  isInMergeQueue: false,
  isMergeQueueEnabled: false,
  mergeQueueEntry: null,
  reviewThreads: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
  ...fields,
})

export const checks = (
  contexts: ReadonlyArray<Pull>,
  ...laterPages: ReadonlyArray<ReadonlyArray<Pull>>
) => ({
  laterPages,
  commits: {
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            contexts: {
              pageInfo: { hasNextPage: laterPages.length > 0, endCursor: '0' },
              nodes: contexts,
            },
          },
        },
      },
    ],
  },
})

export const run = (name: string, conclusion: string | null, startedAt: string) => ({
  __typename: 'CheckRun',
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

export const withGitHub = async <A, E>(
  state: World,
  use: (context: {
    readonly service: GitHubPullRequests['Service']
    readonly calls: Effect.Effect<
      ReadonlyArray<{ readonly kind: string; readonly path: string; readonly input: unknown }>
    >
  }) => Effect.Effect<A, E, Scope.Scope>,
) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'harness-pull-requests-')))

  const command = join(directory, 'gh')
  const fake = join(import.meta.dir, 'github-pull-requests.fixture.ts')

  try {
    await writeFile(
      command,
      `#!/bin/sh\nexec "${process.execPath}" "${fake}" "${directory}" "$@"\n`,
    )

    await chmod(command, 0o755)

    await writeFile(join(directory, 'world.json'), JSON.stringify(state))

    await writeFile(join(directory, 'calls.jsonl'), '')

    const calls = Effect.promise(async () => {
      const log = await readFile(join(directory, 'calls.jsonl'), 'utf8')

      return log
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => {
          const { kind, path, input } = decodeCall(line)

          return { kind, path, input: input === '' ? null : decodeInput(input) }
        })
    })

    const layer = GitHubPullRequests.make(command).pipe(Layer.provide(BunServices.layer))

    return await Effect.gen(function* () {
      const service = yield* GitHubPullRequests

      return yield* use({ service, calls })
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.timeout('30 seconds'), Effect.runPromise)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
