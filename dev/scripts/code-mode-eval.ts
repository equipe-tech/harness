import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  Array as Arr,
  Duration,
  Effect,
  Layer,
  Number as Num,
  Schema,
  Stream,
  String as Str,
} from 'effect'

import {
  exec,
  responseEnded,
  scriptedProvider,
  stop,
} from '../../packages/agent-loop/src/agent-loop.fixture.ts'
import { AgentLoop } from '../../packages/agent-loop/src/agent-loop.ts'
import type { ModelRequest } from '../../packages/agent-loop/src/model-provider.ts'
import { ThreadStore } from '../../packages/agent-loop/src/thread-store.ts'
import { ThreadId } from '../../packages/contracts/src/ids.ts'
import type { ThreadEvent } from '../../packages/contracts/src/thread-event.ts'
import { RunObserver } from '../../packages/thread-runtime/src/run-observation.ts'
import {
  harnessRuntimeLayer,
  workToolServices,
} from '../../packages/thread-runtime/src/thread-runtime.ts'
import { eventMetrics, jsonBytes } from './code-mode-events.ts'
import { adapterBytes } from './code-mode-wire.ts'
import { isTestFile, readSourceFiles } from './source-files.ts'

const Variant = Schema.Literals(['baseline', 'compact', 'discovery', 'state'])

type Cell = {
  readonly code: string
  readonly expected: string | ((value: string) => boolean)
}

type Task = {
  readonly name: string
  readonly prompt: string
  readonly file: string
  readonly initial: string
  readonly edited?: string
  readonly cells: ReadonlyArray<Cell>
  readonly validationErrors?: number
}

const workloads = (variant: typeof Variant.Type): ReadonlyArray<Task> => {
  const discover = variant === 'discovery' || variant === 'state'

  const lookup: Cell = {
    code: "api('exec_command').trim()",
    expected: (doc) => /\bcmd\b/u.test(doc) && /\blogin\b/u.test(doc),
  }

  const read = 'JSON.parse(await tools.read({path:"orders.json"}))'
  const first = `const rows = ${read};${variant === 'state' ? ' store("rows", rows);' : ''}`
  const next = `const rows = ${variant === 'state' ? 'load("rows")' : read};`

  return [
    {
      name: 'edit',
      prompt: 'Find the workers setting, double it and verify the new value.',
      file: 'build.conf',
      initial: 'workers=2\n',
      edited: 'workers=4\n',
      cells: [
        {
          code: `const hit = await tools.search({pattern:"^workers=", glob:"*.conf"});
const path = hit.split(":")[0];
const old = (await tools.read({path})).trim();
const value = "workers=" + 2 * Number(old.split("=")[1]);
await tools.apply_patch(["*** Begin Patch", "*** Update File: " + path, "@@", "-" + old, "+" + value, "*** End Patch"].join("\\n"));
(await tools.read({path})).trim()`,
          expected: 'workers=4',
        },
      ],
    },
    {
      name: 'command',
      prompt:
        'Use a non-login shell to sort and deduplicate colors.txt. Return the exit code and output.',
      file: 'colors.txt',
      initial: 'red\nblue\nred\n',
      cells: [
        ...(discover ? [lookup] : []),
        {
          code: `const r = await tools.exec_command({cmd:"sort -u colors.txt", shell:"/bin/sh", login:false});
[r.exit_code, r.output.trim()]`,
          expected: '[0,"blue\\nred"]',
        },
      ],
    },
    {
      name: 'orders',
      prompt:
        'In separate cells, report the order count, paid count and sum of paid IDs from orders.json.',
      file: 'orders.json',
      initial: JSON.stringify(
        Array.from({ length: 512 }, (_, i) => ({ id: i + 1, paid: i % 2 === 1 })),
      ),
      cells: [
        { code: `${first} rows.length`, expected: '512' },
        { code: `${next} rows.filter(r => r.paid).length`, expected: '256' },
        { code: `${next} rows.reduce((n, r) => n + (r.paid ? r.id : 0), 0)`, expected: '65792' },
      ],
    },
    {
      name: 'validation-control',
      prompt: 'Recover from one invalid read argument and report the build ID.',
      file: 'build.txt',
      initial: 'build-73\n',
      validationErrors: 1,
      cells: [
        {
          code: 'const id = await tools.read({path:42}).catch(() => tools.read({path:"build.txt"})); id.trim()',
          expected: 'build-73',
        },
      ],
    },
  ]
}

const checkResult = ({ messages }: ModelRequest, expected: Cell['expected']) => {
  const last = messages.at(-1)
  const outcome = last?._tag === 'ToolResult' ? last.outcome : undefined

  if (outcome?._tag !== 'Completed') {
    return outcome?._tag === 'Failed' ? outcome.message.slice(0, 160) : 'missing cell result'
  }

  const header = 'Script completed.\n'
  const { content } = outcome

  if (typeof content !== 'string' || !content.startsWith(header)) {
    return 'cell did not complete'
  }

  const value = content.slice(header.length)

  return (typeof expected === 'string' ? value === expected : expected(value))
    ? undefined
    : 'wrong cell result'
}

const replay = (task: Task) => {
  let failure: string | undefined

  const scripts = [...task.cells, undefined].map((cell, index) => (request: ModelRequest) => {
    const previous = task.cells[index - 1]

    if (previous) {
      const issue = checkResult(request, previous.expected)

      if (issue) {
        failure = `cell ${index}: ${issue}`

        return stop()
      }
    }

    return cell
      ? Stream.make(exec(`cell-${index + 1}`, cell.code), responseEnded('ToolUse'))
      : stop()
  })

  return { ...scriptedProvider(scripts, []), failure: () => failure }
}

const measure = (requests: ReadonlyArray<ModelRequest>, events: ReadonlyArray<ThreadEvent>) => {
  const inputBytes = Num.sumAll(
    requests.map(({ systemPrompt, tools, messages }) =>
      jsonBytes({ systemPrompt, tools, messages }),
    ),
  )

  const outputBytes = Num.sumAll(
    events.flatMap((event) =>
      event._tag === 'ItemCompleted' && event.item._tag === 'ToolCall'
        ? [jsonBytes(event.item)]
        : [],
    ),
  )

  return {
    inputBytes,
    outputBytes,
    ...adapterBytes(requests),
    estInputTokens: Math.ceil(inputBytes / 4),
    estOutputTokens: Math.ceil(outputBytes / 4),
    requests: requests.length,
    ...eventMetrics(events),
  }
}

const runTask = async (task: Task) => {
  const root = await mkdtemp(join(tmpdir(), 'code-mode-'))

  try {
    const cwd = join(root, 'project')
    const file = join(cwd, task.file)
    const database = join(root, 'thread.sqlite')
    const id = ThreadId.make(task.name)
    const provider = replay(task)

    await Bun.write(file, task.initial, { createPath: true })

    const runtime = harnessRuntimeLayer(database, cwd, {
      model: 'fixture',
      thinking: 'off',
      speed: 'standard',
      systemPrompt: 'Solve the task using code mode.',
    }).pipe(Layer.provide([provider.layer, workToolServices(database), RunObserver.silent]))

    const { elapsed, events } = await Effect.runPromise(
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(id, task.prompt, 'Interrupt')

        const [elapsed] = yield* Effect.timed(loop.run(id))

        return { elapsed, events: yield* store.read(id) }
      }).pipe(Effect.provide(runtime), Effect.timeout('30 seconds')),
    )

    const metrics = measure(provider.requests, events)
    const failure = provider.failure()
    const ended = events.at(-1)
    const definition = provider.requests[0]?.tools.find(({ name }) => name === 'exec')
    const execBytes = Buffer.byteLength(definition?.description ?? '')

    const success =
      execBytes > 0 &&
      failure === undefined &&
      ended?._tag === 'RunEnded' &&
      !ended.failure &&
      metrics.scripts === task.cells.length &&
      metrics.requests === task.cells.length + 1 &&
      metrics.validationErrors === (task.validationErrors ?? 0) &&
      (await Bun.file(file).text()) === (task.edited ?? task.initial)

    return {
      execBytes,
      failure,
      row: {
        task: task.name,
        ...metrics,
        success,
        elapsedMs: Number(Duration.toMillis(elapsed).toFixed(1)),
      },
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const productionLines = async () => {
  const files = await readSourceFiles(resolve(import.meta.dirname, '../..'), [
    '{apps,packages}/*/src/**/*.{ts,tsx}',
  ])

  return Num.sumAll(
    files.map(({ path, text }) =>
      isTestFile(path) || path.endsWith('.d.ts')
        ? 0
        : Arr.countBy(Str.linesIterator(text), (line) => line.trim() !== ''),
    ),
  )
}

const [variant, commit, format] = Schema.decodeUnknownSync(
  Schema.Tuple([
    Variant,
    Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
    Schema.Literals(['table', 'json']),
  ]),
)(Bun.argv.slice(2))

const productionLoc = await productionLines()

const samples = []

for (const task of workloads(variant)) {
  const sample = await runTask(task)

  samples.push(sample)

  if (!sample.row.success) {
    console.error(
      `${variant}/${task.name}: ${sample.failure ?? 'unexpected run, validation count or file contents'}`,
    )
  }
}

const execDescriptionBytes = samples[0]?.execBytes
const tasks = samples.map(({ row }) => row)

if (format === 'json') {
  console.log(JSON.stringify({ variant, commit, productionLoc, execDescriptionBytes, tasks }))
} else {
  console.log(
    `${variant} ${commit} | ${productionLoc} production LOC | exec description: ${execDescriptionBytes} bytes`,
  )

  console.table(tasks)
}

if (!tasks.length || tasks.some(({ success }) => !success)) {
  process.exitCode = 1
}
