import type { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import type { ProviderIssue, ProviderProbe } from '@harness/contracts/provider-account'
import type { SideChatAccess } from '@harness/contracts/side-chat'
import type {
  ModelUsage,
  ProviderFailureReason,
  ResponseTiming,
} from '@harness/contracts/thread-event'
import type { ThreadSettings } from '@harness/contracts/thread-settings'
import { Array as Arr, Clock, Context, Data, Effect, Layer, Stream } from 'effect'
import type { Duration, Option } from 'effect'

import type { ReadAttachment } from './attachment-store.ts'
import type { Inheritance } from './parent-threads.ts'
import type { QuotaObservation } from './quota-ledger.ts'
import { messageImages } from './request-attachments.ts'
import type { ModelImageInput } from './request-attachments.ts'
import { isDocument } from './request-documents.ts'
import { requestMessageBatches } from './thread-projections.ts'
import type { ModelMessage, ResponseItem } from './thread-projections.ts'
import type { ToolDefinition } from './tool-registry.ts'

export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

export type ThinkingLevel = (typeof thinkingLevels)[number]

export const speeds = ['standard', 'fast', 'ultrafast'] as const

export type Speed = (typeof speeds)[number]

export type ModelCapability = ModelImageInput & {
  readonly id: string
  readonly name: string
  readonly provider: 'Claude' | 'Codex'
  readonly thinkingLevels: ReadonlyArray<ThinkingLevel>
  readonly speeds: readonly ['standard', ...Array<Exclude<Speed, 'standard'>>]
  readonly contextWindow: number
  readonly retired?: true
}

export const retiredModel = (capability: ModelCapability): ModelCapability => ({
  ...capability,
  retired: true,
})

type ModelConfiguration = {
  readonly model: string
  readonly thinking: ThinkingLevel
  readonly speed: Speed
  readonly systemPrompt: string
}

export class ModelSettings extends Context.Service<
  ModelSettings,
  ModelConfiguration & {
    readonly preferredAccount?: string | undefined
    readonly readOnlyTools?: boolean | undefined
    readonly inherited?: Inheritance | undefined
    readonly sideChat?: SideChatAccess | undefined
  }
>()('@harness/agent-loop/ModelSettings') {}

export type ProviderAccount = {
  readonly provider: ModelCapability['provider']
  readonly id: string
  readonly label: string
}

export type AccountSignInPrompt = {
  readonly url: string
}

export interface ProviderAccountControl {
  readonly provider: ModelCapability['provider']
  readonly signIn: (
    onPrompt: (prompt: AccountSignInPrompt) => Effect.Effect<void>,
  ) => Effect.Effect<ProviderAccount, ProviderError>
  readonly setDefault: (account: string) => Effect.Effect<void, ProviderError>
  readonly signOut: (account: string) => Effect.Effect<void, ProviderError>
}

type AccountMatch<A> =
  | { readonly _tag: 'Found'; readonly account: A }
  | { readonly _tag: 'Ambiguous'; readonly accounts: ReadonlyArray<A> }
  | { readonly _tag: 'Missing' }

export const matchAccount = <A extends Pick<ProviderAccount, 'id' | 'label'>>(
  accounts: ReadonlyArray<A>,
  reference: string,
): AccountMatch<A> => {
  const exact = accounts.find(({ id }) => id === reference)

  if (exact !== undefined) {
    return { _tag: 'Found', account: exact }
  }

  const wanted = reference.trim().toLowerCase()
  const labeled = accounts.filter(({ label }) => label.toLowerCase() === wanted)
  const [only, ...others] = labeled

  if (only === undefined) {
    return { _tag: 'Missing' }
  }

  return others.length === 0
    ? { _tag: 'Found', account: only }
    : { _tag: 'Ambiguous', accounts: labeled }
}

export type ModelRequest = ModelConfiguration & {
  readonly threadId: ThreadId
  readonly cacheThread?: ThreadId | undefined
  readonly runId: RunId
  readonly responseId: ResponseId
  readonly account: Option.Option<string>
  readonly firstAcceptedSequence?: number | undefined
  readonly memory?: {
    readonly characters: number
    readonly preferences: number
    readonly decisions: number
  }
  readonly messages: ReadonlyArray<ModelMessage>
  readonly readAttachment?: ReadAttachment | undefined
  readonly tools: ReadonlyArray<ToolDefinition>
}

export type ProviderEvent =
  | { readonly _tag: 'AccountBound'; readonly account: string }
  | { readonly _tag: 'QuotaObserved'; readonly observation: QuotaObservation }
  | { readonly _tag: 'TextDelta'; readonly text: string; readonly itemIndex?: number | undefined }
  | {
      readonly _tag: 'ItemClosed'
      readonly item: ResponseItem
      readonly itemIndex?: number | undefined
    }
  | {
      readonly _tag: 'ResponseEnded'
      readonly stopReason: 'Stop' | 'ToolUse' | 'Length'
      readonly unfinished: boolean
      readonly usage: ModelUsage
      readonly timing?: ResponseTiming
    }

export const timestampProviderBatch = <A>(batch: Arr.NonEmptyReadonlyArray<A>) =>
  Effect.map(Clock.monotonicTimeNanos, (receivedAt) =>
    Arr.map(batch, (value) => ({ value, receivedAt })),
  )

const nanosPerMs = 1_000_000n

export const responseTiming = (
  startedAt: bigint,
  firstDeltaAt: bigint | undefined,
  endedAt: bigint,
) => {
  if (
    firstDeltaAt === undefined ||
    firstDeltaAt < startedAt ||
    endedAt - firstDeltaAt < nanosPerMs
  ) {
    return {}
  }

  return {
    timing: {
      timeToFirstTokenMs: Number((firstDeltaAt - startedAt) / nanosPerMs),
      generationMs: Number((endedAt - firstDeltaAt) / nanosPerMs),
    },
  }
}

export class ProviderError extends Data.TaggedError('ProviderError')<{
  readonly message: string
  readonly reason: ProviderFailureReason
  readonly recordedMessage?: string
  readonly retryAfter?: Duration.Duration
}> {}

export type AccountLookup = {
  readonly preferred?: string | undefined
  readonly refresh?: boolean
}

export type UsageAccount = ProviderAccount & {
  readonly probe?: Effect.Effect<ProviderProbe>
}

interface ModelProviderService {
  readonly probeUsage?: (account: ProviderAccount) => Effect.Effect<ProviderProbe>
  readonly usageAccounts?: Effect.Effect<{
    readonly accounts: ReadonlyArray<UsageAccount>
    readonly issues: ReadonlyArray<ProviderIssue>
  }>
  readonly models: ReadonlyArray<ModelCapability>
  readonly stream: (request: ModelRequest) => Stream.Stream<ProviderEvent, ProviderError>
  readonly accounts?: (
    model?: string,
    lookup?: AccountLookup,
  ) => Effect.Effect<ReadonlyArray<ProviderAccount>, ProviderError>
  readonly bindAtLaunch?: (model: string) => Effect.Effect<boolean> | undefined
  readonly rebuildsToolHistory?: (model: string) => Effect.Effect<boolean>
  readonly releaseSession?: (
    request: Pick<ModelRequest, 'threadId' | 'model'>,
  ) => Effect.Effect<void, ProviderError>
  readonly discardToolExchange?: (
    request: Pick<ModelRequest, 'threadId' | 'model'>,
  ) => Effect.Effect<void>
  readonly accountControls?: ReadonlyArray<ProviderAccountControl>
}

export class ModelProvider extends Context.Service<ModelProvider, ModelProviderService>()(
  '@harness/agent-loop/ModelProvider',
) {}

export type RequestImages = (attachment: InputAttachment) => string

const containsImages = (messages: ReadonlyArray<ModelMessage>) =>
  messages.some((message) => 'attachments' in message && message.attachments?.length)

const imageCache = new WeakMap<ReadonlyArray<ModelMessage>, boolean>()

const stepBatchImages = (
  current: ReadonlyArray<ModelMessage>,
  stack: Array<ReadonlyArray<ModelMessage>>,
) => {
  const batches = requestMessageBatches(current)

  if (batches === undefined) {
    imageCache.set(current, containsImages(current))

    return
  }

  const earlier = imageCache.get(batches.earlier)
  const recent = imageCache.get(batches.recent)

  if (earlier !== undefined && recent !== undefined) {
    imageCache.set(current, earlier || recent)

    return
  }

  stack.push(current)

  if (recent === undefined) {
    stack.push(batches.recent)
  }

  if (earlier === undefined) {
    stack.push(batches.earlier)
  }
}

export const hasRequestImages = (root: ReadonlyArray<ModelMessage>): boolean => {
  const hit = imageCache.get(root)

  if (hit !== undefined) {
    return hit
  }

  const stack: Array<ReadonlyArray<ModelMessage>> = [root]

  while (stack.length > 0) {
    const current = stack.pop()

    if (current !== undefined && !imageCache.has(current)) {
      stepBatchImages(current, stack)
    }
  }

  return imageCache.get(root) ?? containsImages(root)
}

const noBytes = new Uint8Array()

const outsideRequest = (): never => {
  throw new Error('Provider requested image data outside the model request.')
}

const readImage = (request: ModelRequest, attachment: InputAttachment) => {
  const missing = () =>
    new ProviderError({
      reason: 'AttachmentMissing',
      message: `Cannot read attachment ${JSON.stringify(attachment.name)}.`,
    })

  if (!request.readAttachment) {
    return Effect.fail(missing())
  }

  return request
    .readAttachment(attachment)
    .pipe(isDocument(attachment) ? Effect.orElseSucceed(() => noBytes) : Effect.mapError(missing))
}

export const readRequestImages = Effect.fnUntraced(function* (
  request: ModelRequest,
  encode: ReadonlyArray<ModelMessage> = request.messages,
) {
  if (!hasRequestImages(request.messages)) {
    return outsideRequest
  }

  const needed =
    encode === request.messages
      ? undefined
      : new Set(encode.flatMap(messageImages).map(({ sha256 }) => sha256))

  const checked = new Set<string>()
  const images = new Map<string, string>()

  for (const message of request.messages) {
    for (const attachment of messageImages(message)) {
      if (checked.has(attachment.sha256)) {
        continue
      }

      const bytes = yield* readImage(request, attachment)

      checked.add(attachment.sha256)

      if (!needed || needed.has(attachment.sha256)) {
        images.set(attachment.sha256, Buffer.from(bytes).toString('base64'))
      }
    }
  }

  const data: RequestImages = ({ sha256 }) => images.get(sha256) ?? outsideRequest()

  return data
})

class DuplicateModelDeclaration extends Data.TaggedError('DuplicateModelDeclaration')<{
  readonly modelId: string
}> {}

const invalidRequest = (message: string) => new ProviderError({ reason: 'InvalidRequest', message })

const inspectAccounts = Effect.fnUntraced(function* (source: ModelProviderService) {
  if (source.usageAccounts) {
    return yield* source.usageAccounts
  }

  const provider = source.models[0]?.provider
  const listed = yield* (source.accounts?.() ?? Effect.succeed([])).pipe(Effect.result)

  if (listed._tag === 'Failure') {
    const issues: Array<ProviderIssue> = provider ? [{ provider, status: 'Unavailable' }] : []

    return { accounts: [], issues }
  }

  const accounts = listed.success
  const issues: Array<ProviderIssue> = []

  if (provider && source.accounts && !accounts.length) {
    issues.push({ provider, status: 'SignedOut' })
  }

  return { accounts, issues }
})

const routeModels = Effect.fnUntraced(function* (providers: ReadonlyArray<ModelProviderService>) {
  const routes = new Map<string, { model: ModelCapability; provider: ModelProviderService }>()

  for (const provider of providers) {
    for (const model of provider.models) {
      if (routes.has(model.id)) {
        return yield* new DuplicateModelDeclaration({ modelId: model.id })
      }

      routes.set(model.id, { model, provider })
    }
  }

  const listAccounts = (provider: ModelProviderService, lookup?: AccountLookup) =>
    (provider.accounts?.(undefined, lookup) ?? Effect.succeed([])).pipe(
      Effect.catch((error) =>
        Effect.as(Effect.logWarning(`Could not list provider accounts: ${error.message}`), []),
      ),
    )

  const combined = (lookup?: AccountLookup) =>
    Effect.forEach(providers, (provider) => listAccounts(provider, lookup)).pipe(
      Effect.map((lists) => lists.flat()),
    )

  return ModelProvider.of({
    models: Array.from(routes.values(), ({ model }) => model),
    usageAccounts: Effect.forEach(providers, inspectAccounts, { concurrency: 2 }).pipe(
      Effect.map((results) => ({
        accounts: results.flatMap(({ accounts }) => accounts),
        issues: results.flatMap(({ issues }) => issues),
      })),
    ),
    probeUsage: (account) =>
      providers
        .find((candidate) => candidate.models.some((model) => model.provider === account.provider))
        ?.probeUsage?.(account) ??
      Effect.map(Clock.currentTimeMillis, (checkedAt) => ({
        windows: [],
        health: { status: 'Unsupported' as const, checkedAt },
      })),
    accounts: (model, lookup) =>
      model === undefined
        ? combined(lookup)
        : (routes.get(model)?.provider.accounts?.(model, lookup) ?? Effect.succeed([])),
    bindAtLaunch: (model) => routes.get(model)?.provider.bindAtLaunch?.(model),
    rebuildsToolHistory: (model) =>
      routes.get(model)?.provider.rebuildsToolHistory?.(model) ?? Effect.succeed(true),
    accountControls: providers.flatMap((provider) => provider.accountControls ?? []),
    releaseSession: (request) =>
      routes.get(request.model)?.provider.releaseSession?.(request) ?? Effect.void,
    discardToolExchange: (request) =>
      routes.get(request.model)?.provider.discardToolExchange?.(request) ?? Effect.void,
    stream: (request) => {
      const route = routes.get(request.model)

      if (!route) {
        return Stream.fail(invalidRequest(`Unknown model ${request.model}.`))
      }

      if (!route.model.thinkingLevels.includes(request.thinking)) {
        return Stream.fail(
          invalidRequest(`Model ${request.model} does not accept ${request.thinking} thinking.`),
        )
      }

      if (!route.model.speeds.includes(request.speed)) {
        return Stream.fail(
          invalidRequest(`Model ${request.model} does not accept ${request.speed} speed.`),
        )
      }

      return route.provider.stream(request)
    },
  })
})

export const modelRouterLayer = <E, R>(
  providers: ReadonlyArray<Layer.Layer<ModelProvider, E, R>>,
) =>
  Layer.effect(
    ModelProvider,
    Effect.forEach(providers, (provider) =>
      Layer.build(provider).pipe(Effect.map(Context.get(ModelProvider))),
    ).pipe(Effect.flatMap(routeModels)),
  )

class InvalidModelSelection extends Data.TaggedError('InvalidModelSelection')<{
  readonly field: keyof ThreadSettings
  readonly value: string
  readonly choices: ReadonlyArray<string>
}> {}

type ModelOptions<Thinking, Speed> = {
  readonly id: string
  readonly thinkingLevels: ReadonlyArray<Thinking>
  readonly speeds: ReadonlyArray<Speed>
}

export const selectModelSettings = Effect.fnUntraced(function* <
  Thinking extends string,
  Speed extends string,
>(models: ReadonlyArray<ModelOptions<Thinking, Speed>>, selection: ThreadSettings) {
  const model = models.find(({ id }) => id === selection.model)

  if (!model) {
    return yield* new InvalidModelSelection({
      field: 'model',
      value: selection.model,
      choices: models.map(({ id }) => id),
    })
  }

  const thinking = model.thinkingLevels.find((level) => level === selection.thinking)

  if (!thinking) {
    return yield* new InvalidModelSelection({
      field: 'thinking',
      value: selection.thinking,
      choices: model.thinkingLevels,
    })
  }

  const speed = model.speeds.find((value) => value === selection.speed)

  if (!speed) {
    return yield* new InvalidModelSelection({
      field: 'speed',
      value: selection.speed,
      choices: model.speeds,
    })
  }

  return { model: model.id, thinking, speed }
})
