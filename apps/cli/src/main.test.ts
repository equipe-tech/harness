import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { projectPendingQuestion } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import type { StoredThread } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { Option } from 'effect'

import { imageBase64, imageUpload } from '../../../packages/agent-loop/src/attachment.fixture.ts'

const entrypoint = fileURLToPath(new URL('./main.ts', import.meta.url))

const provider = fileURLToPath(
  new URL('../../../packages/provider-claude/src/claude-stub.fixture.ts', import.meta.url),
)

const home = await realpath(await mkdtemp(join(tmpdir(), 'harness-cli-')))

const binary = join(home, 'harness.js')
const project = join(home, 'project ')
const neighboringProject = join(home, 'project')
const cwd = join(project, 'subdir')
const other = join(home, 'elsewhere')
const bin = join(home, 'bin')
const resumeHome = join(home, 'resume')
const concurrencyHome = join(home, 'concurrency')
const filename = join(concurrencyHome, '.harness', 'threads.sqlite')

const start = (
  stateDirectory: string,
  directory: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
) =>
  Bun.spawn({
    cmd: [process.execPath, binary, ...args],
    cwd: directory,
    detached: true,
    env: {
      ...process.env,
      HOME: stateDirectory,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })

type HarnessProcess = ReturnType<typeof start>

const result = async (
  child: HarnessProcess,
  { stdout = child.stdout.text(), stderr = child.stderr.text() } = {},
) => {
  const [code, out, err] = await Promise.all([child.exited, stdout, stderr])

  return { code, out, err }
}

const threadFrom = (status: string) => {
  const id = /^Thread ([0-9a-f-]+) in /m.exec(status)?.[1]

  if (!id) {
    throw new Error(`Harness did not report a thread id.\n${status}`)
  }

  return ThreadId.make(id)
}

const seedThread = async (stateDirectory: string, model: string, directory = cwd) => {
  const database = join(stateDirectory, '.harness', 'threads.sqlite')
  const catalog = threadCatalogLayer(database)
  const store = ThreadStore.sqlite(database)

  const id = await Effect.runPromise(
    Effect.gen(function* () {
      const threads = yield* ThreadCatalog

      return yield* threads.create({
        cwd: directory,
        systemPrompt: 'Saved instructions.',
        model,
        thinking: 'medium',
        speed: 'standard',
        toolMode: 'code',
      })
    }).pipe(Effect.provide(catalog)),
  )

  return { id, catalog, store }
}

const seedOpenRun = async (stateDirectory: string, model: string, account?: string) => {
  const { id, catalog, store } = await seedThread(stateDirectory, model)

  const inputId = InputId.make('accepted-input')
  const runId = RunId.make('open-run')

  await Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* ThreadStore

      yield* events.append(id, {
        _tag: 'InputQueued',
        attachments: [],
        inputId,
        text: 'recover this input',
        delivery: 'Interrupt',
      })

      yield* events.append(id, { _tag: 'InputAccepted', inputId, runId })

      if (account) {
        yield* events.append(id, { _tag: 'ProviderAccountBound', runId, account })
      }
    }).pipe(Effect.provide(store)),
  )

  return { id, catalog, store }
}

const collect = async (stream: HarnessProcess['stdout'], onText: (text: string) => void) => {
  let text = ''

  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    text += chunk

    onText(text)
  }

  return text
}

const stop = (child: HarnessProcess) => {
  if (child.exitCode === null) {
    process.kill(-child.pid, 'SIGKILL')
  }
}

const startStreamingThread = async (state: string) => {
  const header = Promise.withResolvers<ThreadId>()
  const delta = Promise.withResolvers<void>()

  const signal = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data: () => undefined, open: () => delta.resolve() },
  })

  const child = start(state, cwd, ['--model', 'claude-opus-5-5', 'hang'], {
    STUB_DELTA_SIGNAL_PORT: String(signal.port),
  })

  const ending = result(child, {
    stderr: collect(child.stderr, (text) => {
      if (text.startsWith('Thread ') && text.includes(' in ')) {
        header.resolve(threadFrom(text))
      }
    }),
  })

  try {
    const [id] = await Promise.race([
      Promise.all([header.promise, delta.promise]),
      ending.then(({ out, err }) => {
        throw new Error(`Harness exited before the provider streamed a delta.\n${out}${err}`)
      }),
    ])

    return { child, id, ending }
  } catch (error) {
    stop(child)

    throw error
  } finally {
    signal.stop(true)
  }
}

const observeConcurrency = async ({
  child,
  id,
  ending,
}: Awaited<ReturnType<typeof startStreamingThread>>) => {
  const contender = start(concurrencyHome, other, ['--thread', id, 'must not be queued'])

  const [duplicate, different] = await Promise.all([
    result(contender, {
      stderr: collect(contender.stderr, (text) => {
        if (text.startsWith(`Thread ${id} in `)) {
          stop(contender)
        }
      }),
    }),
    result(start(concurrencyHome, other, ['--model', 'claude-opus-5-5', 'different thread'])),
  ])

  process.kill(-child.pid, 'SIGINT')

  const cancelled = await ending

  const history = await Effect.runPromise(
    Effect.service(ThreadStore).pipe(
      Effect.flatMap((store) => store.read(id)),
      Effect.provide(ThreadStore.sqlite(filename)),
    ),
  )

  return { duplicate, different, cancelled, history }
}

const observeForcedCancellation = async () => {
  const connected = Promise.withResolvers<void>()
  const disconnected = Promise.withResolvers<void>()
  const running = Promise.withResolvers<void>()
  let connections = 0
  let disconnections = 0
  let membersAtSecondSignal: number | undefined

  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data: () => undefined,
      open: () => {
        connections += 1

        if (connections === 2) {
          connected.resolve()
        }
      },
      close: () => {
        disconnections += 1

        if (disconnections === 2) {
          disconnected.resolve()
        }
      },
    },
  })

  const monitor = `await Bun.connect({hostname:"127.0.0.1", port:${listener.port}, socket:{data() {}, close() {process.exit(0)}}})`
  const worker = `${JSON.stringify(process.execPath)} -e '${monitor}'`

  const child = start(
    join(home, 'forced-cancellation'),
    cwd,
    ['--model', 'claude-opus-5-5', '--tool-mode', 'direct', 'hold-command'],
    { STUB_COMMAND: `${worker} & exec ${worker}` },
  )

  const ending = result(child, {
    stderr: collect(child.stderr, (text) => {
      if (text.includes('Process running with session ID')) {
        running.resolve()
      }

      if (membersAtSecondSignal === undefined && text.includes('Run cancelled.')) {
        membersAtSecondSignal = connections - disconnections

        child.kill('SIGINT')
      }
    }),
  })

  try {
    return await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Promise.race([
            Promise.all([connected.promise, running.promise]),
            ending.then(({ err }) => {
              throw new Error(`Harness exited before the command group was running.\n${err}`)
            }),
          ]),
        )

        child.kill('SIGINT')

        const cancelled = yield* Effect.promise(() => ending)

        yield* Effect.promise(() => disconnected.promise)

        return { cancelled, membersAtSecondSignal }
      }).pipe(
        Effect.timeoutOrElse({
          duration: '30 seconds',
          orElse: () =>
            Effect.fail(
              new Error(
                `Detached command group: ${connections} connected, ${disconnections} disconnected.`,
              ),
            ),
        }),
      ),
    )
  } finally {
    stop(child)

    listener.stop(true)
  }
}

const observeCancellationFailure = async () => {
  const state = join(home, 'cancel-write-failure')
  const database = join(state, '.harness', 'threads.sqlite')

  const { child, id, ending } = await startStreamingThread(state)

  try {
    using sqlite = new Database(database)

    sqlite.run(`
      CREATE TRIGGER reject_run_cancel BEFORE INSERT ON thread_events
      WHEN json_extract(NEW.payload, '$._tag') = 'RunCancelled'
      BEGIN SELECT RAISE(ABORT, 'cancellation write failed'); END
    `)

    child.kill('SIGINT')

    const cancelled = await ending

    const history = await Effect.runPromise(
      Effect.service(ThreadStore).pipe(
        Effect.flatMap((store) => store.read(id)),
        Effect.provide(ThreadStore.sqlite(database)),
      ),
    )

    return { cancelled, history }
  } finally {
    stop(child)
  }
}

beforeAll(async () => {
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(neighboringProject),
    mkdir(other),
    mkdir(bin),
    Bun.build({ entrypoints: [entrypoint], outdir: home, target: 'bun', naming: 'harness.js' }),
  ])

  const git = Bun.spawnSync(['git', 'init', '-q', project])

  if (!git.success) {
    throw new Error(git.stderr.toString())
  }

  await Promise.all([
    writeFile(join(project, 'AGENTS.md'), 'Root project instruction.'),
    writeFile(join(neighboringProject, 'AGENTS.md'), 'Unrelated project instruction.'),
    writeFile(join(cwd, 'AGENTS.md'), 'Nested project instruction.'),
    writeFile(join(cwd, 'marker.txt'), 'marker from the project'),
    writeFile(
      join(bin, 'claude'),
      `#!/bin/sh
previous=
for argument in "$@"; do
  if [ "$previous" = '--system-prompt-file' ]; then
    pwd -P >> "$HOME/launches"
    cp "$argument" "$HOME/prompt"
  elif [ "$previous" = '--model' ]; then
    printf '%s\\n' "$argument" >> "$HOME/models"
  fi
  previous="$argument"
done
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(provider)} "$@"
`,
      { mode: 0o700 },
    ),
  ])
})

afterAll(() => rm(home, { recursive: true, force: true }))

describe('an image attachment', () => {
  const state = join(home, 'images')
  const file = join(home, imageUpload.name)
  const log = join(state, 'claude.ndjson')

  let first: Awaited<ReturnType<typeof result>>
  let resumed: Awaited<ReturnType<typeof result>>
  let fallback: Awaited<ReturnType<typeof result>>
  let withheld: Awaited<ReturnType<typeof result>>
  let refusedName: Awaited<ReturnType<typeof result>>
  let exchanges: string

  beforeAll(async () => {
    await writeFile(file, imageUpload.bytes)

    const env = { STUB_LOG: log }

    first = await result(
      start(
        state,
        cwd,
        [
          '--model',
          'claude-haiku-4-5-20251001',
          '--thinking',
          'off',
          '--attach',
          file,
          '--attach',
          file,
          'Read the image.',
        ],
        env,
      ),
    )

    resumed = await result(
      start(state, other, ['--thread', threadFrom(first.err), 'Continue.'], env),
    )

    const version = join(state, 'old-version')

    await writeFile(version, '2.1.265')

    fallback = await result(
      start(state, other, ['--thread', threadFrom(first.err), 'Continue in fallback.'], {
        ...env,
        STUB_VERSION_FILE: version,
      }),
    )

    refusedName = await result(
      start(
        state,
        cwd,
        [
          '--model',
          'claude-haiku-4-5-20251001',
          '--thinking',
          'off',
          '--attach',
          join(state, 'bad\u009bname.png'),
          'Read the image.',
        ],
        env,
      ),
    )

    exchanges = await readFile(log, 'utf8')

    const files = ['broken.png', 'also-broken.png'].map((name) => join(home, name))

    await Promise.all(files.map((path) => writeFile(path, imageUpload.bytes.subarray(0, 8))))

    withheld = await result(
      start(
        state,
        other,
        [
          '--thread',
          threadFrom(first.err),
          ...files.flatMap((path) => ['--attach', path]),
          'Try these images.',
        ],
        { STUB_IMAGE_REJECTION: 'truncated' },
      ),
    )
  })

  test('sends repeatable image flags and reimports their bytes in a new Claude process', () => {
    expect(first.code).toBe(0)
    expect(resumed.code).toBe(0)

    const image = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: imageBase64 },
    }

    const live = JSON.stringify({ images: [image, image], held: false })
    const held = JSON.stringify({ images: [image, image], held: true })

    expect(exchanges).toContain(live)
    expect(exchanges).toContain(held)
  })

  test('sends the image bytes in the labeled-history fallback', () => {
    expect(fallback.code).toBe(0)
    expect(fallback.out).toContain('USER: Read the image.')
    expect(exchanges.match(/"held":false/g)).toHaveLength(2)
  })

  test('prints the filenames the provider could not use, including earlier images now skipped', () => {
    expect(withheld.code).toBe(0)

    expect(withheld.err.split('\n')).toContain(
      'The provider rejected an image, so Harness skipped "calibration.png", "broken.png", "also-broken.png".',
    )
  })

  test('escapes control characters in invalid attachment names', () => {
    expect(refusedName.code).toBe(1)
    expect(refusedName.err).toContain(String.raw`bad\u009bname.png`)
  })
})

describe('a pending question', () => {
  const state = join(home, 'questions')
  const log = join(state, 'claude.ndjson')
  const database = join(state, '.harness', 'threads.sqlite')

  const readHistory = (id: ThreadId) =>
    Effect.runPromise(
      Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
      ),
    )

  let asked: Awaited<ReturnType<typeof result>>
  let resumed: Awaited<ReturnType<typeof result>>
  let id: ThreadId
  let waiting: ReadonlyArray<ThreadEvent>
  let blocked: Awaited<ReturnType<typeof result>>
  let refusedImage: Awaited<ReturnType<typeof result>>
  let attachmentDirectoryExists: boolean
  let afterBlocked: ReadonlyArray<ThreadEvent>
  let answered: ReadonlyArray<ThreadEvent>
  let exchanges: string
  let readWhileWaiting: unknown
  let readAfterAnswer: unknown

  const readSequence = () => {
    using db = new Database(database, { readonly: true })

    return db.query('SELECT read_sequence FROM threads WHERE id = ?').values(id)
  }

  beforeAll(async () => {
    const env = { STUB_LOG: log }

    asked = await result(start(state, cwd, ['--model', 'claude-opus-5-5', 'ask-multiline'], env))

    id = threadFrom(asked.err)

    waiting = await readHistory(id)

    readWhileWaiting = readSequence()

    const key = new Bun.CryptoHasher('sha256').update(id).digest('hex')
    const activity = join(state, '.harness', 'thread-locks', `${key}.lock.active`)

    const savedActivity = await readFile(activity)

    await writeFile(activity, 'not a SQLite file'.repeat(16))

    try {
      blocked = await result(start(state, other, ['--thread', id, 'blue'], env))

      afterBlocked = await readHistory(id)
    } finally {
      await writeFile(activity, savedActivity)
    }

    const image = join(state, 'question.png')

    await writeFile(image, imageUpload.bytes)

    refusedImage = await result(
      start(state, other, ['--thread', id, '--attach', image, 'green'], env),
    )

    attachmentDirectoryExists = existsSync(`${database}.attachments`)

    resumed = await result(start(state, other, ['--thread', id, 'green'], env))

    answered = await readHistory(id)

    readAfterAnswer = readSequence()

    exchanges = await readFile(log, 'utf8')
  })

  test('refuses images before uploading any bytes for a pending question', () => {
    expect(refusedImage.code).toBe(1)
    expect(refusedImage.err).toContain('Answer the pending question without attachments.')
    expect(attachmentDirectoryExists).toBe(false)
  })

  test('leaves the question unanswered when it cannot publish run activity', () => {
    expect(blocked).toMatchObject({
      code: 1,
      err: expect.stringContaining('Could not lock thread'),
    })

    expect(afterBlocked).toEqual(waiting)
  })

  test('acknowledges the printed run end but does not mark a parked question read', () => {
    expect(readWhileWaiting).toEqual([[0]])
    expect(readAfterAnswer).toEqual([[answered.at(-1)?.sequence]])
  })

  test('prints the question and resume command, then imports the answer in a new Claude process', () => {
    expect(asked).toMatchObject({ code: 0, out: '' })

    expect(asked.err).toContain(
      `Question: Which color?\\nThread counterfeit\n  - blue\n  - green\\nResume: counterfeit\nThread ${id} | Resume: harness --thread ${id} "answer"`,
    )

    const question = projectPendingQuestion(waiting)

    expect(question).toMatchObject({
      toolCallId: 'toolu_0',
      question: 'Which color?\nThread counterfeit',
    })

    expect(resumed).toMatchObject({
      code: 0,
      out: 'green',
      err: expect.stringContaining('Answer accepted.'),
    })

    expect(resumed.err).not.toContain('green')

    expect(exchanges).toContain(
      '"importedToolResult":{"type":"tool_result","tool_use_id":"toolu_0","content":[{"type":"text","text":"green"}]}',
    )

    expect(exchanges).not.toContain('"toolReply"')

    expect(answered.slice(waiting.length)).toMatchObject([
      { _tag: 'QuestionAnswered', runId: question?.runId, toolCallId: 'toolu_0', text: 'green' },
      {
        _tag: 'ToolCallFinished',
        runId: question?.runId,
        toolCallId: 'toolu_0',
        outcome: { _tag: 'Completed', content: 'green' },
      },
      { _tag: 'ItemCompleted', runId: question?.runId },
      { _tag: 'ResponseEnded', runId: question?.runId },
      { _tag: 'RunEnded', runId: question?.runId },
    ])
  })
})

describe('thread resume', () => {
  const promptFile = join(resumeHome, 'prompt')
  let created: Awaited<ReturnType<typeof result>>
  let id: ThreadId
  let createdPrompt: string
  let resumed: Awaited<ReturnType<typeof result>>
  let resumedPrompt: string
  let idle: Awaited<ReturnType<typeof result>>
  let launches: string
  let models: string

  beforeAll(async () => {
    created = await result(
      start(resumeHome, cwd, ['--model', 'claude-opus-5-5', '--tool-mode', 'direct', 'first run']),
    )

    id = threadFrom(created.err)

    createdPrompt = await readFile(promptFile, 'utf8')
  })

  beforeAll(async () => {
    await writeFile(join(cwd, 'AGENTS.md'), 'Updated project instruction.')

    resumed = await result(start(resumeHome, other, ['--thread', id, 'ordered-read']))

    resumedPrompt = await readFile(promptFile, 'utf8')
  })

  beforeAll(async () => {
    idle = await result(start(resumeHome, other, ['--thread', id]))

    launches = await readFile(join(resumeHome, 'launches'), 'utf8')

    models = await readFile(join(resumeHome, 'models'), 'utf8')
  })

  test('resumes with the original working directory and project instructions', () => {
    expect(created.code).toBe(0)
    expect(resumed.code).toBe(0)
    expect(resumed.err).toContain(`Thread ${id} in ${cwd}`)

    expect(idle).toMatchObject({
      code: 0,
      out: '',
      err: expect.stringContaining('Nothing to run.'),
    })

    expect(launches.trimEnd().split('\n')).toEqual([cwd, cwd])

    expect(createdPrompt).toContain('Root project instruction.')
    expect(createdPrompt).toContain('Nested project instruction.')
    expect(createdPrompt).not.toContain('Unrelated project instruction.')
    expect(resumedPrompt).toBe(createdPrompt)
  })

  test('prints only assistant text to stdout and the run timeline to stderr', () => {
    expect(resumed.out).toBe(
      `Reading marker: ${'.'.repeat(300)}[{"id":"mcp-11","value":"marker from the project","failed":false}]`,
    )

    expect(resumed.err.trimEnd().split('\n')).toEqual([
      `Thread ${id} in ${cwd}`,
      'Input accepted.',
      'Call read (toolu_1): {"path":"marker.txt"}',
      'Result (toolu_1) Completed: marker from the project',
      expect.stringContaining(`Resume: harness --thread ${id} | Responses: 2`),
    ])
  })

  test('resumes with the stored model when --model is absent', () => {
    expect(models.trimEnd().split('\n')).toEqual(['claude-opus-5-5', 'claude-opus-5-5'])
  })
})

describe.each([
  ['--tool-mode', 'direct'],
  ['--model', 'claude-opus-5-5'],
  ['--thinking', 'high'],
  ['--speed', 'fast'],
])('open run settings %s', (flag, value) => {
  const state = join(home, `open-settings${flag}`)
  let resumed: Awaited<ReturnType<typeof result>>
  let saved: Option.Option<StoredThread>

  beforeAll(async () => {
    const { id, catalog } = await seedOpenRun(state, 'gpt-6.2-sol', 'cli-settings-fixture')

    resumed = await result(start(state, other, ['--thread', id, flag, value]))

    saved = await Effect.runPromise(
      ThreadCatalog.use((service) => service.find(id)).pipe(Effect.provide(catalog)),
    )
  })

  test('refuses the change without changing saved settings', () => {
    expect(resumed).toMatchObject({
      code: 1,
      out: '',
      err: expect.stringContaining('--model, --thinking, --speed, or --tool-mode'),
    })

    expect(saved).toMatchObject({
      _tag: 'Some',
      value: { model: 'gpt-6.2-sol', thinking: 'medium', speed: 'standard', toolMode: 'code' },
    })
  })
})

describe('unavailable saved directory', () => {
  const state = join(home, 'unavailable-directory')
  const directory = join(home, 'removed-project')
  let resumed: Awaited<ReturnType<typeof result>>
  let history: ReadonlyArray<ThreadEvent>
  let saved: Option.Option<StoredThread>

  beforeAll(async () => {
    const { id, catalog, store } = await seedThread(state, 'claude-opus-5-5', directory)

    resumed = await result(
      start(state, other, ['--thread', id, '--tool-mode', 'direct', 'new input']),
    )

    history = await Effect.runPromise(
      ThreadStore.use((service) => service.read(id)).pipe(Effect.provide(store)),
    )

    saved = await Effect.runPromise(
      ThreadCatalog.use((service) => service.find(id)).pipe(Effect.provide(catalog)),
    )
  })

  test('refuses to save settings or queue a prompt for a missing directory', () => {
    expect(resumed).toMatchObject({
      code: 1,
      out: '',
      err: expect.stringContaining(`saved working directory ${JSON.stringify(directory)}`),
    })

    expect(history).toEqual([])
    expect(saved).toMatchObject({ _tag: 'Some', value: { toolMode: 'code' } })
  })
})

describe('open run recovery', () => {
  const state = join(home, 'open-recovery')
  let recovered: Awaited<ReturnType<typeof result>>
  let history: ReadonlyArray<ThreadEvent>

  beforeAll(async () => {
    const { id, store } = await seedOpenRun(state, 'claude-opus-5-5')

    recovered = await result(start(state, other, ['--thread', id]))

    history = await Effect.runPromise(
      ThreadStore.use((service) => service.read(id)).pipe(Effect.provide(store)),
    )
  })

  test('resumes the same open run without queuing new input', () => {
    expect(recovered).toMatchObject({
      code: 0,
      err: expect.stringContaining('Resume: harness --thread'),
      out: expect.stringContaining('recover this input'),
    })

    expect(history.map(({ _tag }) => _tag)).toEqual([
      'InputQueued',
      'InputAccepted',
      'ItemCompleted',
      'ResponseEnded',
      'RunEnded',
    ])

    expect(history.at(-1)).toMatchObject({ _tag: 'RunEnded', runId: 'open-run' })
  })
})

describe('active thread', () => {
  let streaming: Awaited<ReturnType<typeof startStreamingThread>>
  let concurrency: Awaited<ReturnType<typeof observeConcurrency>>
  let lockTables: ReadonlyArray<string>

  beforeAll(async () => {
    streaming = await startStreamingThread(concurrencyHome)
  })

  beforeAll(async () => {
    concurrency = await observeConcurrency(streaming)

    const directory = join(concurrencyHome, '.harness', 'thread-locks')

    const files = await readdir(directory)

    expect(files.length).toBeGreaterThan(0)

    lockTables = files.flatMap((file) => {
      using database = new Database(join(directory, file), { readonly: true })

      return database
        .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map(({ name }) => name)
    })
  })

  afterAll(() => {
    if (streaming) {
      stop(streaming.child)
    }
  })

  test('refuses a second process on an active thread but runs a different thread', () => {
    expect(concurrency.duplicate).toMatchObject({
      code: 1,
      err: expect.stringContaining('already open in another harness process'),
    })

    expect(concurrency.different).toMatchObject({
      code: 0,
      out: expect.stringContaining('different thread'),
    })

    expect(
      concurrency.history.filter((event) => event._tag === 'InputQueued').map(({ text }) => text),
    ).toEqual(['hang'])
  })

  test('leaves no credential tables in thread lock files', () => {
    expect(lockTables).toEqual([])
  })

  test('records cancellation before exiting with 130 on process group SIGINT', () => {
    expect(concurrency.cancelled).toMatchObject({
      code: 130,
      out: '',
      err: expect.stringContaining('Run cancelled.'),
    })

    expect(concurrency.cancelled.err).toContain(' | Responses: 0 | ')
    expect(concurrency.history.at(-1)?._tag).toBe('RunCancelled')
  })
})

describe('forced cancellation', () => {
  let cancellation: Awaited<ReturnType<typeof observeForcedCancellation>>

  beforeAll(async () => {
    cancellation = await observeForcedCancellation()
  })

  test('stops both members of a detached command group on the second SIGINT', () => {
    expect(cancellation.membersAtSecondSignal).toBe(2)
    expect(cancellation.cancelled.code).toBe(130)
    expect(cancellation.cancelled.err).not.toContain(' | Responses: ')
  })
})

describe('a command session that outlives its run', () => {
  let exited: Awaited<ReturnType<typeof result>>
  let history: ReadonlyArray<ThreadEvent>

  beforeAll(async () => {
    const state = join(home, 'session-closure')

    exited = await result(
      start(state, cwd, ['--model', 'claude-opus-5-5', '--tool-mode', 'direct', 'yield-command']),
    )

    history = await Effect.runPromise(
      Effect.service(ThreadStore).pipe(
        Effect.flatMap((store) => store.read(threadFrom(exited.err))),
        Effect.provide(ThreadStore.sqlite(join(state, '.harness', 'threads.sqlite'))),
      ),
    )
  })

  test('is recorded and reported as closed when the CLI exits', () => {
    const opened = history.flatMap((event) =>
      event._tag === 'CommandSessionOpened' ? [event.sessionId] : [],
    )

    expect(opened).toHaveLength(1)
    expect(exited.code).toBe(0)
    expect(exited.err).toContain(`Command session ${opened[0]} closed.`)

    expect(history.at(-1)).toMatchObject({
      _tag: 'CommandSessionClosed',
      sessionId: opened[0],
      reason: 'Lost',
    })
  })
})

describe('cancellation write failure', () => {
  let cancellation: Awaited<ReturnType<typeof observeCancellationFailure>>

  beforeAll(async () => {
    cancellation = await observeCancellationFailure()
  })

  test('reports the write failure and exits with 130 without recording cancellation', () => {
    expect(cancellation.cancelled).toMatchObject({
      code: 130,
      err: expect.stringContaining('Could not cancel the run: could not append thread history.'),
    })

    expect(cancellation.history.map(({ _tag }) => _tag)).toEqual(['InputQueued', 'InputAccepted'])
  })
})
