import { resolve } from 'node:path'

import {
  hasRequestImages,
  ModelProvider,
  ProviderError,
  readRequestImages,
} from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderEvent, RequestImages } from '@harness/agent-loop/model-provider'
import type { ProviderIssue } from '@harness/contracts/provider-account'
import {
  Clock,
  ConfigProvider,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Stream,
} from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { accountReminder, withLaunch } from './account-reminder.ts'
import { makeClaudeAccountControl } from './claude-account-control.ts'
import type { ClaudeAccount } from './claude-accounts.ts'
import { defaultAccountsDirectory, makeClaudeAccounts } from './claude-accounts.ts'
import { billingError, importHistory, streamEpisode } from './claude-episode.ts'
import { promptCacheTtl, supportsStructuredImport } from './claude-launch.ts'
import { claudeModels } from './claude-models.ts'
import { cachedCli, checkCli, startProcess, writeForResponse } from './claude-process.ts'
import type { ClaudeCommand, ClaudeProcess } from './claude-process.ts'
import { makeUsageProbe } from './claude-usage-probe.ts'
import { invalidResponse, userLine } from './cli-protocol.ts'
import { labeledHistory, userBlocks } from './history-import.ts'
import { makeToolAliases } from './mcp-inband.ts'
import type { ToolAliases } from './mcp-inband.ts'
import { recordedAccount } from './recorded-account.ts'
import { makeClaudeSessionPool } from './session-cache.ts'
import type { Parked } from './session-cache.ts'
import { acknowledge, launchSignature, planRequest } from './session-plan.ts'
import type { RequestPlan } from './session-plan.ts'
import { makeExchange } from './tool-exchange.ts'

export { makeClaudeSessionPool }

export type ClaudeOptions = Partial<ClaudeCommand> & {
  readonly allowUsageCredits?: boolean
  readonly accountsDirectory?: string
  readonly sessionPool?: ReturnType<typeof makeClaudeSessionPool>
}

const accountChanged = () =>
  new ProviderError({
    reason: 'AccountChanged',
    message:
      'The Claude account of this run is no longer signed in. Submit new input to continue with another account.',
  })

const publicAccount = ({ provider, id, label }: ClaudeAccount) => ({ provider, id, label })

const resume = Effect.fnUntraced(function* (
  session: Parked,
  input: Extract<RequestPlan, { _tag: 'Continue' }>['input'],
  aliases: ToolAliases,
  images: RequestImages,
  checkDispatch: Effect.Effect<void, ProviderError>,
) {
  const child = session.process
  const exchange = makeExchange(child, aliases)

  if (input._tag === 'User') {
    const content = input.messages.flatMap((message) => userBlocks(message, images))
    const startedAt = yield* writeForResponse(child, userLine(content))

    return { child, exchange, dispatch: { startedAt } }
  }

  if (!session.held) {
    return yield* invalidResponse(
      'Cannot resume a Claude tool handoff without its held MCP exchange.',
    )
  }

  yield* session.held.supply(input.results, { images, checkDispatch })

  return { child, exchange, dispatch: { held: session.held } }
})

const makeInstallation = Effect.fnUntraced(function* (options: ClaudeOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem

  const env = options.env ?? {}

  const cacheTtl = yield* promptCacheTtl.parse(
    ConfigProvider.orElse(ConfigProvider.fromEnvRecord(env), yield* ConfigProvider.ConfigProvider),
  )

  const command = {
    command: options.command ?? 'claude',
    args: options.args ?? [],
    cwd: options.cwd ?? process.cwd(),
    env,
    cacheTtl,
  }

  const accountsRoot = resolve(options.accountsDirectory ?? defaultAccountsDirectory)

  const forDirectory = yield* makeClaudeAccounts(spawner, fs, command, accountsRoot)

  const control = makeClaudeAccountControl(
    spawner,
    fs,
    command,
    accountsRoot,
    forDirectory(command.cwd),
  )

  const pool = options.sessionPool ?? makeClaudeSessionPool()
  const allowUsageCredits = options.allowUsageCredits ?? false

  return { spawner, fs, command, control, forDirectory, pool, allowUsageCredits }
})

const dispatchCheck = (
  checkBilling: Effect.Effect<void, ProviderError>,
  { authorize }: ModelRequest,
) => (authorize ? Effect.andThen(checkBilling, authorize) : checkBilling)

const makeProvider = Effect.fnUntraced(function* (
  installation: Effect.Success<ReturnType<typeof makeInstallation>>,
  cwd: string,
  pool: ReturnType<typeof makeClaudeSessionPool>,
) {
  const { spawner, fs, control, forDirectory, allowUsageCredits } = installation
  const accounts = forDirectory(cwd)
  const { command } = accounts
  const sessions = pool(yield* Effect.scope, yield* Clock.Clock, cwd)
  const { owner, acquire, checkBilling } = sessions

  const version = yield* checkCli(spawner, command).pipe(
    Effect.cachedWithTTL((exit) => (Exit.isSuccess(exit) ? Duration.infinity : 0)),
  )

  const launchFor = (directory: string | undefined) =>
    directory === undefined
      ? command
      : { ...command, env: { ...command.env, CLAUDE_CONFIG_DIR: directory } }

  const planResponse = Effect.fnUntraced(function* (
    request: ModelRequest,
    live: Parked | undefined,
    binding: ClaudeAccount | undefined,
  ) {
    const prepare = (account: ClaudeAccount | undefined) => {
      const signature = launchSignature(request, cwd, account)
      const plan = planRequest(live?.state ?? { _tag: 'Retired' }, request, signature)

      return { account, signature, plan }
    }

    if (Option.isNone(request.account)) {
      return prepare(binding)
    }

    const known = live?.confirmation

    if (known?.runId === request.runId && known.account.id === request.account.value) {
      const candidate = prepare(known.account)

      if (
        candidate.plan._tag === 'Continue' &&
        (yield* recordedAccount(fs, command, known.account.directory)) === known.account.id
      ) {
        return candidate
      }
    }

    const account = yield* accounts.find(request.account.value)

    if (!account) {
      return yield* accountChanged()
    }

    return prepare(account)
  })

  const respond = Effect.fnUntraced(function* (
    request: ModelRequest,
    binding: ClaudeAccount | undefined,
    checking: Fiber.Fiber<string, ProviderError>,
  ) {
    const { threadId } = request

    const aliases = yield* makeToolAliases(request.tools)

    let active: ClaudeProcess | undefined

    const retireActive = Effect.suspend(() => {
      const child = active

      active = undefined

      return child?.retire ?? Effect.void
    }).pipe(Effect.uninterruptible)

    yield* Effect.addFinalizer(() => retireActive)

    const parked = yield* sessions.take(threadId).pipe(
      Effect.tap((session) =>
        Effect.sync(() => {
          active = session?.process
        }),
      ),
      Effect.uninterruptible,
    )

    const checkRunBilling = checkBilling(threadId)
    const checkDispatch = dispatchCheck(checkRunBilling, request)

    const live = parked && (yield* parked.process.isRunning) ? parked : undefined
    const { account, signature, plan } = yield* planResponse(request, live, binding)
    const launchCommand = launchFor(account?.directory)
    const installed = yield* Fiber.join(checking)

    const images = yield* readRequestImages(
      request,
      plan._tag === 'Fresh'
        ? request.messages
        : plan.input._tag === 'User'
          ? plan.input.messages
          : plan.input.results,
    )

    const launch = Effect.fnUntraced(function* () {
      const child = yield* startProcess(spawner, fs, owner, launchCommand, request, (message) => {
        const error = billingError(message, allowUsageCredits)

        if (error) {
          sessions.recordBilling(threadId, error)
        }
      })

      active = child

      return { child, exchange: makeExchange(child, aliases) }
    }, Effect.uninterruptible)

    const relaunch = Effect.gen(function* () {
      yield* retireActive

      yield* checkDispatch

      const current = yield* accounts.verify(account?.directory)

      if (Option.getOrUndefined(current)?.id !== account?.id) {
        return yield* accountChanged()
      }

      return yield* launch()
    })

    const toolResults = request.messages.some(({ _tag }) => _tag === 'ToolResult')
    const importUnsupported = toolResults && !supportsStructuredImport(installed)

    const refuseToolHistory = (message: string) =>
      retireActive.pipe(
        Effect.andThen(Effect.fail(new ProviderError({ reason: 'ProviderUnavailable', message }))),
      )

    const start = Effect.gen(function* () {
      if (importUnsupported) {
        return yield* refuseToolHistory(
          `Claude Code ${installed} cannot import a history with tool results. Update Claude Code to 2.1.292 or later.`,
        )
      }

      yield* retireActive

      yield* checkDispatch

      const session = yield* launch()

      const known = sessions.launches(threadId, request.cacheThread)
      const reminder = accountReminder(known, request, account)

      const imported = supportsStructuredImport(installed)
        ? yield* importHistory(
            session.child,
            session.exchange,
            request,
            aliases,
            command.cacheTtl,
            checkDispatch,
            images,
            reminder,
          )
        : { _tag: 'Unavailable' as const }

      if (imported._tag === 'Imported') {
        sessions.recordLaunch(threadId, withLaunch(request, account, reminder))

        return { ...session, dispatch: imported }
      }

      if (toolResults && imported._tag === 'Rejected') {
        return yield* refuseToolHistory(
          'Claude Code refused to import this history with its tool results.',
        )
      }

      const fallback = imported._tag === 'Rejected' ? yield* relaunch : session

      const [single] = request.messages

      const content =
        request.messages.length === 1 && single?._tag === 'UserMessage'
          ? userBlocks(single, images)
          : labeledHistory(request.messages, images)

      yield* checkDispatch

      const startedAt = yield* writeForResponse(fallback.child, userLine(content))

      return { ...fallback, dispatch: { startedAt } }
    })

    const continuing =
      live && plan._tag === 'Continue' ? { parked: live, input: plan.input } : undefined

    const { child, exchange, dispatch } = continuing
      ? yield* checkDispatch.pipe(
          Effect.andThen(
            resume(continuing.parked, continuing.input, aliases, images, checkDispatch),
          ),
        )
      : yield* start

    const park = (items: Parameters<typeof acknowledge>[2], held: typeof exchange | undefined) =>
      sessions
        .park(threadId, {
          process: child,
          ...(account && { confirmation: { runId: request.runId, account } }),
          held,
          state: acknowledge(request, signature, items, held?.ids() ?? new Set()),
        })
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              active = undefined
            }),
          ),
          Effect.uninterruptible,
        )

    return streamEpisode(
      child,
      exchange,
      dispatch,
      checkRunBilling,
      park,
      hasRequestImages(request.messages),
    )
  })

  const serve = Effect.fnUntraced(function* (request: ModelRequest) {
    const checking = yield* Effect.forkScoped(version)

    const binding = Option.isNone(request.account)
      ? Option.getOrUndefined(yield* accounts.bind)
      : undefined

    yield* acquire(request.threadId)

    const episode = Stream.unwrap(respond(request, binding, checking))
    const id = Option.getOrUndefined(request.account) ?? binding?.id

    if (id === undefined) {
      return episode
    }

    const scoped = Stream.map(episode, (event) =>
      event._tag === 'QuotaObserved'
        ? { ...event, observation: { ...event.observation, account: id } }
        : event,
    )

    return binding
      ? Stream.concat(Stream.succeed<ProviderEvent>({ _tag: 'AccountBound', account: id }), scoped)
      : scoped
  })

  const cli = yield* cachedCli(spawner, command)
  const probeUsage = makeUsageProbe(spawner, command, accounts, cli)

  return ModelProvider.of({
    models: claudeModels,
    usageAccounts: Effect.gen(function* () {
      const { accounts: listed, incomplete } = yield* accounts.inspect
      const issues: Array<ProviderIssue> = []

      if (incomplete || listed.length === 0) {
        const detected = yield* cli.pipe(Effect.orElseSucceed(() => undefined))

        issues.push({
          provider: 'Claude',
          status:
            incomplete || !detected
              ? 'Unavailable'
              : detected.compatible
                ? 'SignedOut'
                : 'Incompatible',
          ...(detected?.version && { version: detected.version }),
        })
      }

      return {
        accounts: listed.map((account) => ({
          ...publicAccount(account),
          probe: probeUsage.discovered(account),
        })),
        issues,
      }
    }),
    probeUsage: probeUsage.requested,
    accounts: (_, lookup) => Effect.map(accounts.list(lookup), (list) => list.map(publicAccount)),
    bindAtLaunch: () => accounts.onlyCli,
    rebuildsToolHistory: () =>
      version.pipe(
        Effect.map(supportsStructuredImport),
        Effect.orElseSucceed(() => false),
      ),
    accountControls: [control],
    stream: (request) => Stream.unwrap(serve(request)),
    discardToolExchange: ({ threadId }) => sessions.discardToolExchange(threadId),
    releaseSession: ({ threadId }) =>
      Effect.gen(function* () {
        const session = yield* sessions.take(threadId)

        yield* session?.process.retire ?? Effect.void

        yield* checkBilling(threadId)

        const installed = yield* version

        if (!supportsStructuredImport(installed)) {
          return yield* new ProviderError({
            reason: 'ProviderUnavailable',
            message: `Claude Code ${installed} cannot resume a question. Update Claude Code to 2.1.292 or later.`,
          })
        }
      }).pipe(Effect.uninterruptible),
  })
})

export const makeClaudeLayers = (options: ClaudeOptions = {}) =>
  Effect.map(
    makeInstallation(options),
    (installation) =>
      (cwd = installation.command.cwd, pool = installation.pool) =>
        Layer.effect(ModelProvider, makeProvider(installation, cwd, pool)),
  )
