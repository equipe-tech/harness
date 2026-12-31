import type { GitHubRemote } from '@harness/contracts/github-links'
import { activePullRequest } from '@harness/contracts/pull-request'
import type { PullRequest, PullRequestTarget } from '@harness/contracts/pull-request'
import { Clock, Effect, Option, Schema } from 'effect'

import { repositoryKey } from './checkout-refs.ts'
import type { GitHubReply, GitHubTransport } from './github-graphql.ts'
import { branchPages, ownedBy } from './pull-request-branch-pages.ts'
import { checkPages } from './pull-request-check-pages.ts'
import { pullRequestOf, repositorySettings } from './pull-request-node.ts'
import type { PullRequestRecord, RepositorySettings } from './pull-request-node.ts'
import { stackPlacement } from './pull-request-placement.ts'
import type { AliasResult } from './pull-request-placement.ts'
import {
  PullRequestNode,
  pullRequestChunks,
  pullRequestQuery,
  RepositoryNode,
} from './pull-request-query.ts'
import type { PullRequestAlias, PullRequestWants } from './pull-request-query.ts'

type Found = {
  readonly settings: RepositorySettings
  readonly results: ReadonlyArray<AliasResult>
}

type Holder = { readonly repository: GitHubRemote; readonly found: Found }

type Placed = {
  readonly found: Found
  readonly pullRequest: (record: PullRequestRecord) => PullRequest
}

export type ObserveQuery = {
  readonly branches: ReadonlyArray<string>
  readonly numbers: ReadonlyArray<number>
  readonly everyOpen?: true
}

const roundLimit = 50

const decodeData = Schema.decodeUnknownOption(
  Schema.Struct({ repository: Schema.Record(Schema.String, Schema.Unknown) }),
)

const decodeRepository = Schema.decodeUnknownOption(RepositoryNode)

const decodeRecord = Schema.decodeUnknownOption(PullRequestNode)

const decodeConnection = Schema.decodeUnknownOption(
  Schema.Struct({ nodes: Schema.Array(Schema.Unknown) }),
)

const recordsOf = ({ kind }: PullRequestAlias, raw: unknown) => {
  const nodes =
    kind === 'numbers'
      ? Option.some<ReadonlyArray<unknown>>([raw])
      : Option.map(decodeConnection(raw), (connection) => connection.nodes)

  return Option.getOrNull(
    Option.flatMap(nodes, (list) => Option.all(list.map((node) => decodeRecord(node)))),
  )
}

const rejectsStack = ({ message, path, extensions }: GitHubReply['errors'][number]) =>
  extensions?.fieldName === 'stack' ||
  (/stack/iu.test(message) && /not (?:enabled|available|supported)|disabled/iu.test(message)) ||
  (path?.includes('stack') === true && !/went wrong|time(?:d )?out/iu.test(message))

const unusable = (reply: GitHubReply, results: ReadonlyArray<AliasResult>) => {
  if (reply.errors.length > 0 && reply.failure.hold.reason === 'RateLimited') {
    return true
  }

  const onlyMissing =
    reply.errors.length > 0 && reply.errors.every(({ type }) => type === 'NOT_FOUND')

  return results.length > 0 && results.every(({ records }) => records === null) && !onlyMissing
}

const answerOf = (reply: GitHubReply, aliases: ReadonlyArray<PullRequestAlias>) => {
  const fields = Option.map(decodeData(reply.data), (data) => data.repository)
  const settings = Option.flatMap(fields, (raw) => decodeRepository(raw))

  return Option.all({ fields, settings }).pipe(
    Option.map((decoded) => ({
      settings: repositorySettings(decoded.settings),
      results: aliases.map((alias, index) => ({
        alias,
        records: recordsOf(alias, decoded.fields[`a${index}`]),
      })),
    })),
    Option.filter(({ results }) => !unusable(reply, results)),
  )
}

const recordsFor = ({ results }: Found, kind: 'branches' | 'numbers') =>
  results.flatMap(({ alias, records }) => (alias.kind === kind ? (records ?? []) : []))

const newestActive = (left: PullRequest, right: PullRequest) =>
  Number(activePullRequest(right)) - Number(activePullRequest(left)) ||
  right.updatedAt - left.updatedAt

const branchMatches = (branch: string, owner: string, placed: ReadonlyArray<Placed>) => {
  const perHolder = placed.map(({ found, pullRequest }) =>
    found.results
      .find(({ alias }) => alias.kind === 'branches' && alias.value === branch)
      ?.records?.filter(ownedBy(owner))
      .map(pullRequest),
  )

  if (perHolder.includes(undefined)) {
    return []
  }

  const matches = perHolder.flatMap((pullRequests) => pullRequests ?? [])

  return [[branch, matches.toSorted(newestActive)] as const]
}

export const pullRequestReader = (transport: GitHubTransport) => {
  const stackless = new Set<string>()

  const send = (
    { owner, name }: GitHubRemote,
    aliases: ReadonlyArray<PullRequestAlias>,
    withStack: boolean,
  ) => {
    const { document, variables } = pullRequestQuery(aliases, withStack)

    return transport.graphql(document, { ...variables, owner, name })
  }

  const request = (repository: GitHubRemote, aliases: ReadonlyArray<PullRequestAlias>) =>
    Effect.gen(function* () {
      const key = repositoryKey(repository)
      const withStack = !stackless.has(key)
      let reply = yield* send(repository, aliases, withStack)

      if (withStack && reply.errors.some(rejectsStack)) {
        stackless.add(key)

        reply = yield* send(repository, aliases, false)
      }

      const answer = answerOf(reply, aliases)

      return Option.isSome(answer) ? answer.value : yield* reply.failure
    })

  const lookup = (repository: GitHubRemote, wants: PullRequestWants) =>
    Effect.gen(function* () {
      const [first, ...rest] = pullRequestChunks(wants)
      const head = yield* request(repository, first ?? [])

      const tail = yield* Effect.forEach(rest, (aliases) => request(repository, aliases), {
        concurrency: 'unbounded',
      })

      return {
        settings: head.settings,
        results: [head, ...tail].flatMap(({ results }) => results),
      } satisfies Found
    })

  const completeBranches = branchPages(transport)

  const branchLookup = (
    repository: GitHubRemote,
    wants: PullRequestWants,
    owner: string,
    everyOpen = false,
  ) =>
    Effect.gen(function* () {
      const found = yield* lookup(repository, wants)

      const results = yield* completeBranches(
        repository,
        found.results,
        { owner, everyOpen },
        (numbers) =>
          lookup(repository, { numbers }).pipe(Effect.map((more) => recordsFor(more, 'numbers'))),
      )

      return { settings: found.settings, results } satisfies Found
    })

  const resolve = (
    { repository, found }: Holder,
    candidates: ReadonlyArray<PullRequestRecord>,
    infer: boolean,
  ) =>
    Effect.gen(function* () {
      const placement = stackPlacement(found.settings.defaultBranch, infer)

      placement.add(found.results)

      placement.remember(candidates)

      for (let round = 0; round < roundLimit; round += 1) {
        const wants = placement.wanted(candidates)

        if (wants === null) {
          break
        }

        const more = yield* lookup(repository, wants)

        placement.add(more.results)
      }

      return placement.place
    })

  const forkParent = (
    parent: GitHubRemote | null,
    branches: ReadonlyArray<string>,
    owner: string,
    everyOpen: boolean | undefined,
  ) =>
    parent === null || branches.length === 0
      ? Effect.succeedNone
      : branchLookup(parent, { branches }, owner, everyOpen).pipe(
          Effect.map((found) => Option.some({ repository: parent, found })),
          Effect.catchIf(
            (failure) => failure.hold.reason === 'Refused',
            () => Effect.succeedNone,
          ),
        )

  const readChecks = checkPages(transport)

  const placeHolder = (
    holder: Holder,
    candidates: ReadonlyArray<PullRequestRecord>,
    observedAt: number,
  ) =>
    Effect.gen(function* () {
      const distinct = new Map(candidates.map((record) => [record.number, record]))

      const complete = yield* Effect.forEach(
        distinct.values(),
        (record) => readChecks(holder.repository, record),
        { concurrency: 'unbounded' },
      )

      const read = new Map(complete.map((record) => [record.number, record]))
      const place = yield* resolve(holder, complete, true)

      return {
        found: holder.found,
        pullRequest: (record: PullRequestRecord) => {
          const whole = read.get(record.number) ?? record
          const { stack, usesQueue } = place(whole)

          return pullRequestOf(whole, holder.found.settings, { stack, usesQueue, observedAt })
        },
      }
    })

  const observe = (repository: GitHubRemote, query: ObserveQuery) =>
    Effect.gen(function* () {
      const branches = [...new Set(query.branches)]
      const numbers = [...new Set(query.numbers)]

      const primary = yield* branchLookup(
        repository,
        { branches, numbers, bases: branches },
        repository.owner,
        query.everyOpen,
      )

      const upstream = yield* forkParent(
        primary.settings.parent,
        branches,
        repository.owner,
        query.everyOpen,
      )

      const observedAt = yield* Clock.currentTimeMillis
      const owned = ownedBy(repository.owner)

      const direct = yield* placeHolder(
        { repository, found: primary },
        [...recordsFor(primary, 'branches').filter(owned), ...recordsFor(primary, 'numbers')],
        observedAt,
      )

      const inherited = yield* Effect.forEach(Option.toArray(upstream), (holder) =>
        placeHolder(holder, recordsFor(holder.found, 'branches').filter(owned), observedAt),
      )

      const placed = [direct, ...inherited]
      const numbered = recordsFor(primary, 'numbers').map(direct.pullRequest)

      return {
        repository: { owner: primary.settings.owner, name: primary.settings.name },
        defaultBranch: primary.settings.defaultBranch,
        parent: primary.settings.parent,
        branches: new Map(
          branches.flatMap((branch) => branchMatches(branch, repository.owner, placed)),
        ),
        pullRequests: new Map(numbered.map((found) => [found.number, found])),
      }
    })

  const inspect = (
    { owner, name, number }: PullRequestTarget,
    alongside: ReadonlyArray<number> = [],
  ) =>
    Effect.gen(function* () {
      const repository = { owner, name }
      const numbers = [...new Set([number, ...alongside])]
      const found = yield* lookup(repository, { numbers })
      const record = recordsFor(found, 'numbers').find((read) => read.number === number)

      if (record === undefined) {
        return Option.none()
      }

      const place = yield* resolve({ repository, found }, [record], false)

      return Option.some({ ...place(record), settings: found.settings })
    })

  return { observe, inspect }
}

export type PullRequestReader = ReturnType<typeof pullRequestReader>
