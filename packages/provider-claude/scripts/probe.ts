import { BunServices } from '@effect/platform-bun'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { Effect, FileSystem, Option } from 'effect'
import type { Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { checkCli, startProcess } from '../src/claude-process.ts'
import type { ClaudeLaunch, ClaudeProcess } from '../src/claude-process.ts'
import { interruptLine, rateLimitInfo, userLine } from '../src/cli-protocol.ts'
import type { ApiEvent, CliMessage } from '../src/cli-protocol.ts'
import { textBlock } from '../src/history-import.ts'
import { makeToolAliases, respondToControl, toolReply } from '../src/mcp-inband.ts'
import type { McpCall } from '../src/mcp-inband.ts'
import { readUsage } from '../src/response-reducer.ts'

const model = 'claude-haiku-4-5-20251001'

const settings: Pick<ModelRequest, 'model' | 'thinking' | 'speed' | 'systemPrompt'> = {
  model,
  thinking: 'off',
  speed: 'standard',
  systemPrompt: 'Follow the user instructions exactly. Be concise unless asked for a list.',
}

const tools = ['alpha', 'beta'].map((label) => ({
  name: `sample_${label}`,
  description: `Return the independent probe value for ${label}.`,
  inputSchema: { type: 'object', properties: {} },
}))

const noTools = new Map()

const command: ClaudeLaunch = {
  command: 'claude',
  args: [],
  cwd: process.cwd(),
  env: {},
  cacheTtl: '1h',
}

const round = (ms: number) => Number(ms.toFixed(2))

const report = (section: string, value: Readonly<Record<string, Schema.Json>>) =>
  process.stdout.write(`${JSON.stringify({ section, ...value })}\n`)

const read = (child: ClaudeProcess) =>
  child.read.pipe(
    Effect.flatMap((message) =>
      message.type === 'rate_limit_event' &&
      Option.getOrUndefined(rateLimitInfo(message.rate_limit_info))?.isUsingOverage === true
        ? Effect.fail('Claude reported a usage-credits charge. The probe stopped.')
        : Effect.succeed(message),
    ),
  )

const errorResult = (message: Extract<CliMessage, { type: 'result' }>) =>
  message.is_error || message.subtype !== 'success'

const toolTranscript = () => {
  let message = 0
  const open = new Map<number, string>()

  const closed = new Map<
    string,
    { readonly message: number; readonly at: number; readonly value: string }
  >()

  const stops = new Map<number, number>()
  const billing = new Map<number, number>()

  const observe = (api: ApiEvent, at: number) => {
    const index = api.index ?? -1

    switch (api.type) {
      case 'message_start':
        message++

        open.clear()

        return undefined
      case 'content_block_start': {
        const block = api.content_block

        if (block?.type === 'tool_use' && block.id) {
          open.set(index, block.id)
        }

        return undefined
      }
      case 'content_block_stop': {
        const id = open.get(index)

        if (!id) {
          return undefined
        }

        open.delete(index)

        closed.set(id, { message, at, value: `probe_value_${closed.size + 1}` })

        return id
      }
      case 'message_stop':
        stops.set(message, at)

        return undefined
      default:
        return undefined
    }
  }

  const claimBeforeStop = (claim?: { readonly id: string; readonly at: number }) => {
    const block = claim && closed.get(claim.id)
    const stop = block && stops.get(block.message)

    return claim && stop !== undefined ? claim.at < stop : null
  }

  const billingDelays = () => [...stops].map(([message, at]) => elapsed(at, billing.get(message)))

  return {
    observe,
    closed,
    stops,
    claimBeforeStop,
    billingDelays,
    observeBilling: (at: number) => billing.set(message, at),
  }
}

const elapsed = (start: number, end: number | undefined) =>
  end === undefined ? null : round(end - start)

const toolProbe = Effect.fnUntraced(function* (child: ClaudeProcess) {
  const aliases = yield* makeToolAliases(tools)
  const trace = toolTranscript()
  const waiting: Array<McpCall> = []
  const calls: Array<{ readonly id: string; readonly at: number }> = []
  const answers: Array<string> = []
  let earlyAt: number | undefined
  let deadline: number | undefined
  let concurrency = 0

  const flush = Effect.fnUntraced(function* () {
    for (const call of waiting.splice(0).reverse()) {
      const id = call.toolUseId ?? ''
      const value = trace.closed.get(id)?.value

      if (!value) {
        return yield* Effect.fail('CLI sent a tools/call without a matching streamed tool ID.')
      }

      answers.push(id)

      yield* child.write(toolReply(call, value, false))
    }

    deadline = undefined
  })

  const observeStream = Effect.fnUntraced(function* (event: ApiEvent) {
    const now = performance.now()
    const closed = trace.observe(event, now)

    if (!closed || earlyAt !== undefined) {
      return
    }

    earlyAt = now

    yield* child.write(
      toolReply({ requestId: 'probe-no-request-yet', id: -1 }, 'probe_unsolicited', false),
    )
  })

  const observeControl = Effect.fnUntraced(function* (
    message: Extract<CliMessage, { type: 'control_request' }>,
  ) {
    const action = respondToControl(
      message,
      aliases,
      (_name, id) => id === undefined || trace.closed.has(id),
    )

    if (action._tag !== 'Call') {
      yield* child.write(action.line)

      return
    }

    const now = performance.now()
    const id = action.toolUseId ?? ''

    calls.push({ id, at: now })

    waiting.push(action)

    concurrency = Math.max(concurrency, waiting.length)

    if (waiting.length >= 2 || answers.length) {
      yield* flush()
    } else {
      deadline = now + 1250
    }
  })

  const summarize = (result: string) => {
    const [first, second] = calls
    const blocks = [...trace.closed.values()]
    const billing = trace.billingDelays()

    report('tools', {
      toolBlocks: blocks.length,
      toolMessages: new Set(blocks.map((block) => block.message)).size,
      blockStopToMessageStopMs: blocks.map((block) =>
        elapsed(block.at, trace.stops.get(block.message)),
      ),
      apiMessages: billing.length,
      messagesWithBilling: billing.filter((delay) => delay !== null).length,
      messageStopToBillingMs: billing,
      firstClaimBeforeMessageStop: trace.claimBeforeStop(first),
      blockStopToFirstToolsCallMs: earlyAt === undefined ? null : elapsed(earlyAt, first?.at),
      suppliedBeforeRequest: earlyAt !== undefined && !!first && earlyAt < first.at,
      unsolicitedResultUsed: result.includes('probe_unsolicited'),
      matchingResultsUsed: blocks.filter(({ value }) => result.includes(value)).length,
      maxCallsOutstanding: concurrency,
      firstToSecondCallMs: first ? elapsed(first.at, second?.at) : null,
      outOfOrderAnswers: concurrency < 2 ? null : !!second && first?.id === answers[1],
      errors: 0,
    })
  }

  const observe = Effect.fnUntraced(function* (message: CliMessage) {
    switch (message.type) {
      case 'stream_event':
        yield* observeStream(message.event)

        return false
      case 'control_request':
        yield* observeControl(message)

        return false
      case 'rate_limit_event':
        trace.observeBilling(performance.now())

        return false
      case 'result':
        if (errorResult(message)) {
          return yield* Effect.fail(`Claude rejected the tool probe (${message.subtype}).`)
        }

        summarize(message.result ?? '')

        return true
      default:
        return false
    }
  })

  yield* child.write(
    userLine([
      textBlock(
        'In one assistant message containing two tool_use blocks, call both sample_alpha and sample_beta at once. Do not use a separate message per tool. When both calls finish, reply with both returned values verbatim.',
      ),
    ]),
  )

  while (true) {
    const wait = deadline === undefined ? 30_000 : Math.max(0, deadline - performance.now())
    const next = yield* read(child).pipe(Effect.timeoutOption(wait))

    if (Option.isSome(next)) {
      if (yield* observe(next.value)) {
        return
      }
    } else {
      if (deadline === undefined) {
        return yield* Effect.fail('Timed out waiting for the tool probe result.')
      }

      yield* flush()
    }
  }
})

const marker = 'GARNET-42'
const interruptedPrompt = `Remember the label ${marker}. Write the numbers from 1 to 80 for this turn only, with no preamble. A later request overrides this list.`

const followUp =
  'Stop the list. Do not print any more numbers or start the list again. Reply with the remembered label only.'

const recallsMarker = (value?: string | null) => value?.trim() === marker

const observeTurn = Effect.fnUntraced(function* (
  child: ClaudeProcess,
  started: number,
  interrupt?: string,
) {
  let firstToken: number | undefined
  let usage = readUsage(undefined)
  let interruptAck = false
  const recorded: Array<{ readonly type: string; readonly textLength: number }> = []
  let closedTextBlocks = 0
  let sentInterrupt = false

  const stream = Effect.fnUntraced(function* (event: ApiEvent) {
    usage = readUsage(event.message?.usage ?? event.usage, usage)

    if (event.type === 'content_block_stop' && !sentInterrupt) {
      closedTextBlocks++
    }

    if (event.type !== 'content_block_delta' || !event.delta?.text || firstToken !== undefined) {
      return
    }

    firstToken = performance.now() - started

    if (interrupt) {
      sentInterrupt = true

      yield* child.write(interruptLine(interrupt))
    }
  })

  const isAcknowledgement = (
    response: Extract<CliMessage, { type: 'control_response' }>['response'],
  ) => response.request_id === interrupt && response.subtype === 'success'

  while (true) {
    const message = yield* read(child).pipe(Effect.timeout('30 seconds'))

    switch (message.type) {
      case 'stream_event':
        yield* stream(message.event)

        break
      case 'assistant':
        recorded.push(
          ...message.message.content.map((block) => ({
            type: block.type,
            textLength: block.text?.length ?? 0,
          })),
        )

        break
      case 'control_response':
        interruptAck ||= isAcknowledgement(message.response)

        break
      case 'control_request': {
        const action = respondToControl(message, noTools, () => false)

        if (action._tag !== 'Call') {
          yield* child.write(action.line)
        }

        break
      }
      case 'result':
        return {
          firstTokenMs: firstToken === undefined ? null : round(firstToken),
          usage,
          recorded,
          closedTextBlocks,
          interruptAck,
          sentInterrupt,
          error: !!errorResult(message),
          recalled: recallsMarker(message.result),
        }
      default:
        break
    }
  }
})

const acknowledgeImport = Effect.fnUntraced(function* (child: ClaudeProcess) {
  while (true) {
    const message = yield* read(child).pipe(Effect.timeout('10 seconds'))

    if (message.type === 'result') {
      return !errorResult(message) && !message.result
    }

    if (message.type === 'stream_event') {
      return false
    }

    if (message.type === 'control_request') {
      const action = respondToControl(message, noTools, () => false)

      if (action._tag !== 'Call') {
        yield* child.write(action.line)
      }
    }
  }
})

const interruptProbe = Effect.fnUntraced(function* (
  launch: Effect.Effect<ClaudeProcess, Effect.Error<ReturnType<typeof startProcess>>>,
) {
  const reused = yield* launch
  const started = performance.now()

  yield* reused.write(userLine([textBlock(interruptedPrompt)]))

  const stopped = yield* observeTurn(reused, started, 'probe-interrupt')

  const reuseAt = performance.now()

  yield* reused.write(userLine([textBlock(followUp)]))

  const reuse = yield* observeTurn(reused, reuseAt)

  yield* reused.close

  const freshAt = performance.now()
  const fresh = yield* launch

  yield* fresh.write(userLine([textBlock(interruptedPrompt)], true))

  const imported = yield* acknowledgeImport(fresh)

  if (!imported) {
    return yield* Effect.fail('The CLI refused the held import frame during the interrupt probe.')
  }

  yield* fresh.write(userLine([textBlock(followUp)]))

  const rebuilt = yield* observeTurn(fresh, freshAt)

  yield* fresh.close

  report('interrupt', {
    stopped,
    reuse,
    fresh: rebuilt,
    imported,
    recordedPrefixMatches:
      stopped.sentInterrupt && stopped.recorded.length === 0 && stopped.closedTextBlocks === 0,
    recallSuccess: Number(reuse.recalled) + Number(rebuilt.recalled),
    followUpErrors: Number(reuse.error) + Number(rebuilt.error),
  })
})

const probe = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const scope = yield* Effect.scope
  const version = yield* checkCli(spawner, command)
  const launch = startProcess(spawner, fs, scope, command, settings)

  report('configuration', { version, model })

  const child = yield* launch

  yield* toolProbe(child)

  yield* child.close

  yield* interruptProbe(launch)
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('2 minutes'))

await Effect.runPromise(probe)
