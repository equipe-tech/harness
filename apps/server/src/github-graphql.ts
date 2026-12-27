import type { GitHubQuota } from '@harness/contracts/github-connection'
import type { PullRequestHold } from '@harness/contracts/pull-request'
import { Clock, Context, Data, Effect, Option, Ref, Schema, Semaphore, Stream } from 'effect'
import type { PlatformError, Redacted } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { gh, gitHubHost, gitHubToken } from './github-cli.ts'

export class GitHubFailure extends Data.TaggedError('GitHubFailure')<{
  readonly hold: PullRequestHold
  readonly detail: string
}> {}

const GraphQLError = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  message: Schema.String,
  path: Schema.optionalKey(Schema.Array(Schema.Union([Schema.String, Schema.Number]))),
  extensions: Schema.optionalKey(Schema.Struct({ fieldName: Schema.optionalKey(Schema.String) })),
})

export type GitHubReply = {
  readonly body: unknown
  readonly data: unknown
  readonly errors: ReadonlyArray<typeof GraphQLError.Type>
  readonly status: number | null
  readonly failure: GitHubFailure
}

export const decodedReply = <A>(
  request: Effect.Effect<GitHubReply, GitHubFailure>,
  decode: (value: unknown) => Option.Option<A>,
  part: 'data' | 'body' = 'data',
) =>
  Effect.flatMap(request, (reply) =>
    Option.match(decode(reply[part]), {
      onNone: () => Effect.fail(reply.failure),
      onSome: Effect.succeed,
    }),
  )

export type GitHubInput = Readonly<Record<string, Schema.Json>>

type Output = { readonly stdout: string; readonly stderr: string; readonly code: number }

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

const Envelope = Schema.Struct({
  data: Schema.optionalKey(Schema.Unknown),
  errors: Schema.optionalKey(Schema.Array(GraphQLError)),
  message: Schema.optionalKey(Schema.String),
})

const decodeEnvelope = Schema.decodeUnknownOption(Envelope)

const decodeReset = Schema.decodeUnknownOption(
  Schema.Struct({ rateLimit: Schema.Struct({ resetAt: Schema.String }) }),
)

const decodeQuota = Schema.decodeUnknownOption(
  Schema.Struct({
    rateLimit: Schema.Struct({
      limit: Schema.Natural,
      remaining: Schema.Natural,
      resetAt: Schema.String,
    }),
  }),
)

const quotaOf = (data: unknown): Option.Option<GitHubQuota> =>
  decodeQuota(data).pipe(
    Option.map(({ rateLimit: { limit, remaining, resetAt } }) => ({
      limit,
      remaining,
      resetsAt: Date.parse(resetAt),
    })),
    Option.filter(({ resetsAt }) => !Number.isNaN(resetsAt)),
  )

const latestQuota = (previous: GitHubQuota | undefined, next: GitHubQuota): GitHubQuota =>
  previous?.resetsAt === next.resetsAt && previous.limit === next.limit
    ? { ...next, remaining: Math.min(previous.remaining, next.remaining) }
    : next

const detailLength = 300

const oneLine = (message: string) =>
  message
    .replaceAll(/(?:gh[a-z]_|github_pat_)\w+/gu, '[redacted]')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .slice(0, detailLength)

const resetTime = (data: unknown) =>
  decodeReset(data).pipe(
    Option.map(({ rateLimit }) => Date.parse(rateLimit.resetAt)),
    Option.filter((time) => !Number.isNaN(time)),
  )

const secondaryLimit = /secondary rate limit|abuse detection|submitted too quickly|HTTP 429/iu

const limited = (text: string, errors: GitHubReply['errors']) =>
  errors.some(({ type }) => type?.startsWith('RATE_LIMIT') === true) ||
  /rate limit/iu.test(text) ||
  secondaryLimit.test(text)

const signedOut = (code: number, text: string) =>
  code === 4 || /HTTP 401|gh auth login|bad credentials/iu.test(text)

const holdReason = (
  code: number,
  text: string,
  errors: GitHubReply['errors'],
): PullRequestHold['reason'] => {
  if (limited(text, errors)) {
    return 'RateLimited'
  }

  if (signedOut(code, text)) {
    return 'SignedOut'
  }

  if (/HTTP 4(?!08)\d\d|SAML|\bSSO\b/u.test(text)) {
    return 'Refused'
  }

  const interrupted = /something went wrong|time(?:d )?out|HTTP (?:408|5\d\d)|error connecting/iu

  return errors.length > 0 && !interrupted.test(text) ? 'Refused' : 'Offline'
}

const failureOf = (
  { stderr, code }: Output,
  envelope: Option.Option<typeof Envelope.Type>,
  until: Option.Option<number>,
) => {
  const errors = Option.getOrUndefined(envelope)?.errors ?? []
  const message = Option.getOrUndefined(envelope)?.message
  const text = [...errors.map((error) => error.message), message, stderr].join(' ')
  const reason = holdReason(code, text, errors)
  const resumable = reason === 'RateLimited' && !secondaryLimit.test(text)

  return new GitHubFailure({
    hold: { reason, until: resumable ? Option.getOrNull(until) : null },
    detail: oneLine(errors[0]?.message ?? message ?? 'GitHub did not accept the request'),
  })
}

const replyOf = (output: Output, now: number, lastReset: Option.Option<number>) => {
  const body = Option.getOrUndefined(decodeJson(output.stdout))
  const envelope = decodeEnvelope(body)
  const data = Option.getOrUndefined(envelope)?.data
  const seen = resetTime(data)

  const until = Option.filter(
    Option.orElse(seen, () => lastReset),
    (time) => time > now,
  )

  const status = /\(HTTP (\d{3})\)/u.exec(output.stderr)?.[1]

  const reply: GitHubReply = {
    body,
    data,
    errors: Option.getOrUndefined(envelope)?.errors ?? [],
    status: status === undefined ? null : Number(status),
    failure: failureOf(output, envelope, until),
  }

  return { reply, seen }
}

const unreachable = (reason: 'MissingCli' | 'SignedOut' | 'Offline', detail: string) =>
  new GitHubFailure({ hold: { reason, until: null }, detail })

const cliFailure = ({ reason }: PlatformError.PlatformError) =>
  reason._tag === 'NotFound'
    ? unreachable('MissingCli', 'The GitHub CLI is not installed')
    : unreachable('Offline', 'The GitHub CLI could not run')

const unanswered = {
  duration: '30 seconds',
  orElse: () => Effect.fail(unreachable('Offline', 'GitHub did not answer in time')),
} as const

const PinnedToken = Context.Reference<Redacted.Redacted<string> | undefined>(
  '@harness/server/GitHubPinnedToken',
  { defaultValue: () => undefined },
)

export const gitHubTransport = (command: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const permits = yield* Semaphore.make(4)
    const reset = yield* Ref.make(Option.none<number>())
    let quota: GitHubQuota | undefined

    const run = (args: ReadonlyArray<string>, input: string | undefined) =>
      Effect.gen(function* () {
        const token = yield* PinnedToken

        const child = yield* spawner.spawn(
          gh(command, args, 'both', { token, ...(input !== undefined && { input }) }).pipe(
            ChildProcess.setEnv({ GH_DEBUG: '' }),
          ),
        )

        return yield* Effect.all(
          {
            stdout: Stream.mkString(child.stdout.pipe(Stream.decodeText())),
            stderr: Stream.mkString(child.stderr.pipe(Stream.decodeText())),
            code: child.exitCode,
          },
          { concurrency: 'unbounded' },
        )
      }).pipe(
        Effect.scoped,
        Effect.mapError(cliFailure),
        Effect.timeoutOrElse(unanswered),
        permits.withPermits(1),
      )

    const send = (args: ReadonlyArray<string>, input: string | undefined) =>
      Effect.gen(function* () {
        const output = yield* run(args, input)
        const now = yield* Clock.currentTimeMillis
        const { reply, seen } = replyOf(output, now, yield* Ref.get(reset))

        if (Option.isSome(seen)) {
          yield* Ref.set(reset, seen)
        }

        quota = Option.match(quotaOf(reply.data), {
          onNone: () => quota,
          onSome: (next) => latestQuota(quota, next),
        })

        return reply
      })

    const graphql = (query: string, variables: GitHubInput) =>
      send(
        ['api', 'graphql', '--hostname', gitHubHost, '--input', '-'],
        JSON.stringify({ query, variables }),
      )

    const rest = (method: 'GET' | 'POST' | 'PUT', path: string, body?: GitHubInput) =>
      send(
        [
          'api',
          '--method',
          method,
          path,
          '--hostname',
          gitHubHost,
          ...(body === undefined ? [] : ['--input', '-']),
        ],
        body === undefined ? undefined : JSON.stringify(body),
      )

    const signIn = gitHubToken(command).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError((error) =>
        error._tag === 'PlatformError'
          ? cliFailure(error)
          : unreachable('SignedOut', 'The GitHub CLI is not signed in'),
      ),
      Effect.timeoutOrElse(unanswered),
      Effect.map(
        (token) =>
          <A, E, R>(operation: Effect.Effect<A, E, R>) =>
            Effect.provideService(operation, PinnedToken, token),
      ),
    )

    return { graphql, rest, oneLine, signIn, quota: () => quota }
  })

export type GitHubTransport = Effect.Success<ReturnType<typeof gitHubTransport>>
