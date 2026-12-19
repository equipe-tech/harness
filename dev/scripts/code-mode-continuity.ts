import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Duration, Effect, Layer, Stream } from 'effect'

import {
  assistantText,
  exec,
  responseEnded,
  scriptedProvider,
} from '../../packages/agent-loop/src/agent-loop.fixture.ts'
import { AgentLoop } from '../../packages/agent-loop/src/agent-loop.ts'
import type { ModelCapability } from '../../packages/agent-loop/src/model-provider.ts'
import { threadDatabaseWorkers } from '../../packages/agent-loop/src/thread-database.ts'
import { ThreadStore } from '../../packages/agent-loop/src/thread-store.ts'
import { ThreadId } from '../../packages/contracts/src/ids.ts'
import { RunObserver } from '../../packages/thread-runtime/src/run-observation.ts'
import {
  harnessRuntimeLayer,
  workToolServices,
} from '../../packages/thread-runtime/src/thread-runtime.ts'
import { eventMetrics, jsonBytes } from './code-mode-events.ts'
import { adapterBytes } from './code-mode-wire.ts'

const model: ModelCapability = {
  id: 'fixture',
  name: 'Continuity',
  provider: 'Codex',
  thinkingLevels: ['low'],
  speeds: ['standard'],
  imageInput: false,
  contextWindow: 64_000,
}

const logs = Array.from({ length: 20 }, (_, index) =>
  [
    `log-a31 ${index} INFO start`,
    ...(index === 0 ? ['log-a31 0 INFO ' + 'detail '.repeat(145)] : []),
    `log-a31 ${index} ERROR primary`,
    `log-a31 ${index} ERROR retry`,
    `log-a31 ${index} ${index < 7 ? 'ERROR' : 'INFO'} primary`,
    `log-a31 ${index} INFO finish`,
  ].join('\n'),
)

const collect = `
const logs = []
for (let i = 0; i < 20; i += 4) {
  logs.push(...await Promise.all([0,1,2,3].map(j => tools.read({path: (i + j) + ".log"}))))
}
text(logs.reduce((total, log) => total + log.split("ERROR").length - 1, 0))`

const anchors = String.raw`
const hits = await tools.recall({query: "audit-a31"})
const bounds = [...hits.matchAll(/^\[(\d+)\] user input$/gm)].map(m => Number(m[1]))
if (bounds.length !== 2) throw Error("Expected two audit instructions in this thread")
const through = Math.max(...bounds)
const sequence = Math.min(...bounds)`

const interval = (limit: number) => String.raw`
let next = {sequence, through, limit: ${limit}}
const records = new Map()
while (next) {
  const page = JSON.parse(await tools.recall(next))
  for (const {sequence, text} of page.events) {
    records.set(sequence, (records.get(sequence) ?? "") + text)
  }
  next = page.next
}
const history = [...records.values()].join("\n")`

const strategies = {
  individual: String.raw`
const sources = []
for (let page = 1; ; page++) {
  const hits = await tools.recall({query: "log-a31", page})
  for (const hit of hits.matchAll(/^\[(\d+)\] tool result of read$/gm)) sources.push(Number(hit[1]))
  const total = Number(hits.match(/^Page \d+\/(\d+)/)?.[1])
  if (!(page <= total)) throw Error("Missing search page")
  if (page === total) break
}
if (new Set(sources).size !== 20) throw Error("Missing log results")
const records = []
for (const id of [sequence, ...sources, through]) records.push(await tools.recall({sequence:id}))
const history = records.join("\n")`,
  range: interval(8000),
  paged: interval(512),
}

const compute = String.raw`
const policy = [...history.matchAll(/^audit-a31: policy=(\w+)/gm)].at(-1)?.[1]
const counts = Array(20).fill(0)
for (const match of history.matchAll(/^log-a31 (\d+) ERROR (\w+)/gm)) {
  if (policy === "all" || match[2] === policy) counts[Number(match[1])]++
}
const report = JSON.stringify({total: counts.reduce((a,b) => a+b,0), counts})
await tools.apply_patch(["*** Begin Patch", "*** Add File: report.json", "+" + report, "*** End Patch"].join("\n"))
text((await tools.read({path:"report.json"})).trim())`

const expected = '{"total":27,"counts":[2,2,2,2,2,2,2,1,1,1,1,1,1,1,1,1,1,1,1,1]}'

const answer = (text: string) => () => Stream.make(assistantText(text), responseEnded())

const cell = (id: string, code: string) => () =>
  Stream.make(exec(id, code), responseEnded('ToolUse'))

const run = async (
  root: string,
  thread: ThreadId,
  scripts: Parameters<typeof scriptedProvider>[0],
  prompts: ReadonlyArray<string>,
  capability: ModelCapability,
) => {
  const database = join(root, 'threads.sqlite')
  const provider = scriptedProvider(scripts, [capability])

  const runtime = harnessRuntimeLayer(database, root, {
    model: model.id,
    thinking: 'low',
    speed: 'standard',
    systemPrompt: 'Use the saved thread events to resume the audit.',
  }).pipe(Layer.provide([provider.layer, workToolServices(database), RunObserver.silent]))

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      const attempt = Effect.forEach(prompts, (prompt) =>
        loop.submit(thread, prompt, 'Interrupt').pipe(Effect.andThen(loop.run(thread))),
      )

      const [elapsed] = yield* Effect.timed(attempt)
      const events = yield* store.read(thread)

      if (
        events.at(-1)?._tag !== 'RunEnded' ||
        events.some(
          (event) =>
            (event._tag === 'ToolCallFinished' && event.outcome._tag !== 'Completed') ||
            (event._tag === 'RunEnded' && event.failure !== undefined),
        )
      ) {
        return yield* Effect.die(new Error(`Failed audit in ${thread}`))
      }

      return { events, elapsedMs: Duration.toMillis(elapsed) }
    }).pipe(
      Effect.provide(runtime),
      Effect.provide(threadDatabaseWorkers(database)),
      Effect.timeout('30 seconds'),
    ),
  )

  return { ...result, requests: provider.requests }
}

const seed = async (root: string, thread: ThreadId) => {
  await Promise.all(logs.map((log, index) => Bun.write(join(root, `${index}.log`), log)))

  const { events } = await run(
    root,
    thread,
    [
      cell('audit', collect),
      answer('The initial count is 47.'),
      answer('I will apply the new rule.'),
      answer('The unrelated review is complete.'),
    ],
    [
      'audit-a31: policy=all. Count errors across the 20 logs.',
      'audit-a31: policy=primary. Exclude retries in the final report.',
      'Review this unrelated trace.\n' + 'Batch settled.\n'.repeat(4000),
    ],
    model,
  )

  const instruction = events.findLast(
    (event) => event._tag === 'InputQueued' && event.text.startsWith('audit-a31:'),
  )

  if (
    !instruction ||
    !events.some(
      (event) =>
        event._tag === 'ToolCallFinished' &&
        event.outcome._tag === 'Completed' &&
        event.outcome.content === 'Script completed.\n47',
    )
  ) {
    throw new Error('The initial audit did not count all 47 errors')
  }

  await Promise.all(logs.map((_, index) => rm(join(root, `${index}.log`))))

  return { length: events.length, through: instruction.sequence }
}

const measure = async (strategy: keyof typeof strategies) => {
  const root = await mkdtemp(join(tmpdir(), 'continuity-'))

  const thread = ThreadId.make('audit')

  try {
    const initial = await seed(root, thread)

    const code = [anchors, strategies[strategy], compute].join('\n')

    const { events, requests, elapsedMs } = await run(
      root,
      thread,
      [cell('resume', code), answer('The report is ready.')],
      ['Recompute the audit using the last policy and save report.json. The logs have expired.'],
      { ...model, contextWindow: 8000 },
    )

    const resumed = events.slice(initial.length)
    const cut = resumed.find((event) => event._tag === 'HistoryCompacted')
    const first = requests[0]
    const last = requests[1]?.messages.at(-1)

    const saved = await Bun.file(join(root, 'report.json')).text()

    if (
      !cut ||
      cut.firstKept <= initial.through ||
      !first ||
      JSON.stringify(first.messages).includes('log-a31')
    ) {
      throw new Error('The audit evidence must be outside the compacted request')
    }

    if (
      requests.length !== 2 ||
      last?._tag !== 'ToolResult' ||
      last.outcome._tag !== 'Completed' ||
      last.outcome.content !== `Script completed.\n${expected}` ||
      saved.trim() !== expected
    ) {
      throw new Error(`Unexpected report from ${strategy}`)
    }

    return {
      strategy,
      elapsedMs,
      firstKept: cut.firstKept,
      requests: requests.length,
      recallCalls: resumed.filter(
        (event) => event._tag === 'ToolCallStarted' && event.nested?.name === 'recall',
      ).length,
      savedEventBytes: jsonBytes(resumed),
      ...eventMetrics(resumed),
      ...adapterBytes(requests),
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

for (const strategy of ['individual', 'range', 'paged'] as const) {
  console.log(JSON.stringify(await measure(strategy)))
}
