import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BunServices } from '@effect/platform-bun'
import { projectPendingQuestion } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ObjectiveId } from '@harness/contracts/board'
import { InputId, ResponseId, RoomId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { ConfigProvider, Effect, Schema } from 'effect'
import type { Option } from 'effect'

import { imageBase64, imageUpload } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { guardProcesses } from './process-guard.fixture.ts'
import { ServerClient } from './server-client.ts'

const entrypoint = fileURLToPath(new URL('./main.ts', import.meta.url))

const provider = fileURLToPath(
  new URL('../../../packages/provider-claude/src/claude-stub.fixture.ts', import.meta.url),
)

const databaseWorker = fileURLToPath(
  new URL('../../../packages/agent-loop/src/database-worker.ts', import.meta.url),
)

const cellWorker = fileURLToPath(
  new URL('../../../packages/agent-loop/src/cell-worker.ts', import.meta.url),
)

const home = await realpath(await mkdtemp(join(tmpdir(), 'harness-cli-')))

const guard = guardProcesses(home)

const native = process.env.HARNESS_TEST_NATIVE === '1'
const portable = join(home, 'Portable Harness')

const command = native ? [join(portable, 'harness')] : [process.execPath, join(home, 'harness.js')]

const project = join(home, 'project ')
const cwd = join(project, 'subdir')
const resumeProject = join(home, 'resume-project ')
const resumeNeighboringProject = join(home, 'resume-project')
const resumeCwd = join(resumeProject, 'subdir')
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
  guard.start({
    cmd: [...command, ...args],
    cwd: directory,
    env: {
      ...process.env,
      HOME: stateDirectory,
      HARNESS_DATABASE: join(stateDirectory, '.harness', 'threads.sqlite'),
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      ...env,
    },
    stdout: 'pipe',
  })

type HarnessProcess = ReturnType<typeof start>

const servers = new Set<HarnessProcess>()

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

const seedThread = async (
  stateDirectory: string,
  model: string,
  directory = cwd,
  account?: string,
) => {
  const database = join(stateDirectory, '.harness', 'threads.sqlite')
  const catalog = threadCatalogLayer(database)
  const store = ThreadStore.sqlite(database)

  const id = await Effect.runPromise(
    Effect.gen(function* () {
      const threads = yield* ThreadCatalog

      return yield* threads.create({
        cwd: directory,
        account,
        systemPrompt: 'Saved instructions.',
        model,
        thinking: 'medium',
        speed: 'standard',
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
        mentions: [],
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

const runningServer = async (child: HarnessProcess, announcement: RegExp) => {
  const ready = Promise.withResolvers<URL>()

  servers.add(child)

  const ending = result(child, {
    stdout: collect(child.stdout, (text) => {
      const address = announcement.exec(text)?.[1]

      if (address) {
        ready.resolve(new URL(address))
      }
    }),
  })

  const url = await Promise.race([
    ready.promise,
    ending.then(({ code, err }) => {
      throw new Error(`The Harness server exited with ${code}.\n${err}`)
    }),
  ])

  return {
    url,
    ending,
    close: async () => {
      child.kill('SIGTERM')

      await ending

      servers.delete(child)
    },
  }
}

const serve = (stateDirectory: string, env: Readonly<Record<string, string>> = {}) =>
  runningServer(
    start(stateDirectory, home, ['server'], { HARNESS_PORT: '0', ...env }),
    /Harness: (\S+)\s+Pairing link: /u,
  )

const withServer = async <A>(
  stateDirectory: string,
  env: Readonly<Record<string, string>>,
  run: () => Promise<A>,
) => {
  const server = await serve(stateDirectory, env)

  try {
    return await run()
  } finally {
    await server.close()
  }
}

const disableAutomaticTitles = (stateDirectory: string) =>
  Effect.gen(function* () {
    const client = yield* ServerClient

    yield* client.UpdateNamingSetting({
      change: { field: 'automaticTitles', value: false },
    })
  }).pipe(
    Effect.provide(ServerClient.layer),
    Effect.provide([
      BunServices.layer,
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: { HARNESS_DATABASE: join(stateDirectory, '.harness', 'threads.sqlite') },
        }),
      ),
    ]),
    Effect.runPromise,
  )

const readHistory = (database: string, id: ThreadId) =>
  Effect.runPromise(
    Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
    ),
  )

const startStreamingThread = async (state: string) => {
  const header = Promise.withResolvers<ThreadId>()
  const delta = Promise.withResolvers<void>()

  const signal = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data: () => undefined, open: () => delta.resolve() },
  })

  const server = await serve(state, { STUB_DELTA_SIGNAL_PORT: String(signal.port) })

  const child = start(state, cwd, ['--model', 'claude-opus-5-6', 'hang'])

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

    return { child, id, ending, server }
  } catch (error) {
    stop(child)

    await server.close()

    throw error
  } finally {
    signal.stop(true)
  }
}

const observeCancellationFailure = async () => {
  const state = join(home, 'cancel-write-failure')
  const database = join(state, '.harness', 'threads.sqlite')

  const { child, id, ending, server } = await startStreamingThread(state)

  try {
    using sqlite = new Database(database)

    sqlite.run(`
      CREATE TRIGGER reject_run_cancel BEFORE INSERT ON thread_events
      WHEN json_extract(NEW.payload, '$._tag') = 'RunCancelled'
      BEGIN SELECT RAISE(ABORT, 'cancellation write failed'); END
    `)

    child.kill('SIGINT')

    const cancelled = await ending

    const history = await readHistory(database, id)

    return { cancelled, history }
  } finally {
    stop(child)

    await server.close()
  }
}

const sharedState = join(home, 'shared')
const sharedDatabase = join(sharedState, '.harness', 'threads.sqlite')
let sharedServerPromise: Promise<Awaited<ReturnType<typeof serve>>> | undefined

const ensureSharedServer = () => {
  sharedServerPromise ??= serve(sharedState)

  return sharedServerPromise
}

const stageCli = async () => {
  const stubBuild = Bun.build({
    entrypoints: [provider],
    outdir: home,
    target: 'bun',
    naming: 'claude-stub.js',
  })

  if (native) {
    await Promise.all([
      cp(new URL('../dist/native/', import.meta.url), portable, { recursive: true }),
      stubBuild,
    ])

    return
  }

  await Promise.all([
    stubBuild,
    Bun.build({ entrypoints: [entrypoint], outdir: home, target: 'bun', naming: 'harness.js' }),
    Bun.build({
      entrypoints: [databaseWorker],
      outdir: home,
      target: 'bun',
      naming: 'database-worker.ts',
    }),
    Bun.build({
      entrypoints: [cellWorker],
      outdir: home,
      target: 'bun',
      naming: 'cell-worker.ts',
    }),
  ])
}

const initProject = async (root: string, sub: string, neighbor: string) => {
  const git = Bun.spawnSync(['git', 'init', '-q', root])

  if (!git.success) {
    throw new Error(git.stderr.toString())
  }

  await Promise.all([
    writeFile(join(root, 'AGENTS.md'), 'Root project instruction.'),
    writeFile(join(neighbor, 'AGENTS.md'), 'Unrelated project instruction.'),
    writeFile(join(sub, 'AGENTS.md'), 'Nested project instruction.'),
    writeFile(join(sub, 'marker.txt'), 'marker from the project'),
  ])
}

const scenarioTimeout = 180_000

const scheduleScenario = (task: () => Promise<void>) => {
  beforeAll(task, scenarioTimeout)
}

beforeAll(async () => {
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(resumeCwd, { recursive: true }),
    mkdir(resumeNeighboringProject),
    mkdir(other),
    mkdir(bin),
    stageCli(),
  ])

  await Promise.all([
    initProject(resumeProject, resumeCwd, resumeNeighboringProject),
    writeFile(
      join(bin, 'claude'),
      `#!/bin/sh
if [ "$PWD" = "$HOME" ] && [ -n "$STUB_HOME_EMAIL" ]; then
  export STUB_DEFAULT_EMAIL="$STUB_HOME_EMAIL"
fi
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
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(home, 'claude-stub.js'))} "$@"
`,
      { mode: 0o700 },
    ),
  ])
})

afterAll(async () => {
  if (sharedServerPromise) {
    const server = await sharedServerPromise.catch(() => undefined)

    await server?.close().catch(() => undefined)
  }

  servers.forEach(stop)

  await guard.close()
})

describe('version', () => {
  let printed: Awaited<ReturnType<typeof result>>
  let release: string

  scheduleScenario(async () => {
    const tags = Bun.spawnSync(['git', 'tag', '--merged', 'HEAD', '--sort=-version:refname'], {
      cwd: import.meta.dir,
    })

    release =
      tags.stdout
        .toString()
        .split('\n')
        .find((tag) => /^v\d+\.\d+\.\d+$/.test(tag)) ?? String.raw`v0\.0\.0-g[\da-f]+`

    printed = await result(start(home, home, ['--version']))
  })

  test('names the release of a native build and marks a source checkout', () => {
    expect(printed).toEqual({
      code: 0,
      out: native
        ? expect.stringMatching(
            new RegExp(String.raw`^harness ${release}(-\d+-g[\da-f]+)?(-dirty)?\n$`),
          )
        : 'harness v0.0.0-dev\n',
      err: '',
    })
  })
})

if (native) {
  describe('relocated native demo', () => {
    let script: Response
    let content: string

    beforeAll(async () => {
      const demo = await runningServer(
        start(home, cwd, ['server', '--demo'], { HARNESS_PORT: '0' }),
        /Harness preview: (\S+)\s/u,
      )

      try {
        script = await fetch(new URL('/main.js', demo.url))

        content = await script.text()
      } finally {
        await demo.close()
      }
    })

    test('serves the embedded browser client', () => {
      expect(script.status).toBe(200)
      expect(script.headers.get('content-type')).toContain('javascript')
      expect(content).toContain('/live')
    })
  })
}

describe('an image attachment', () => {
  const state = join(home, 'images')
  const file = join(home, imageUpload.name)
  const log = join(state, 'claude.ndjson')

  let first: Awaited<ReturnType<typeof result>>
  let resumed: Awaited<ReturnType<typeof result>>
  let withheld: Awaited<ReturnType<typeof result>>
  let refusedName: Awaited<ReturnType<typeof result>>
  let exchanges: string

  scheduleScenario(async () => {
    await writeFile(file, imageUpload.bytes)

    const env = { STUB_LOG: log }
    const flags = ['--model', 'claude-haiku-5-5', '--thinking', 'low']

    await withServer(state, env, async () => {
      first = await result(
        start(state, cwd, [...flags, '--attach', file, '--attach', file, 'Read the image.']),
      )
    })

    await withServer(state, env, async () => {
      resumed = await result(start(state, other, ['--thread', threadFrom(first.err), 'Continue.']))

      refusedName = await result(
        start(state, cwd, [
          ...flags,
          '--attach',
          join(state, 'bad\u009bname.png'),
          'Read the image.',
        ]),
      )
    })

    exchanges = await readFile(log, 'utf8')

    const files = ['broken.png', 'also-broken.png'].map((name) => join(home, name))

    await Promise.all(files.map((path) => writeFile(path, imageUpload.bytes.subarray(0, 8))))

    await withServer(state, { STUB_IMAGE_REJECTION: 'truncated' }, async () => {
      withheld = await result(
        start(state, other, [
          '--thread',
          threadFrom(first.err),
          ...files.flatMap((path) => ['--attach', path]),
          'Try these images.',
        ]),
      )
    })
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

describe('an image without a prompt', () => {
  const file = join(home, 'image-only.png')

  let created: Awaited<ReturnType<typeof result>>
  let blank: Awaited<ReturnType<typeof result>>
  let blankWithImage: Awaited<ReturnType<typeof result>>

  scheduleScenario(async () => {
    await Promise.all([writeFile(file, imageUpload.bytes), ensureSharedServer()])

    created = await result(
      start(sharedState, cwd, ['--model', 'claude-haiku-5-5', '--attach', file]),
    )

    const thread = threadFrom(created.err)

    blank = await result(start(sharedState, other, ['--thread', thread, '  ']))

    blankWithImage = await result(
      start(sharedState, other, ['--thread', thread, '  ', '--attach', file]),
    )
  })

  test('rejects a blank prompt unless it has an image', () => {
    expect(blank).toMatchObject({
      code: 1,
      out: '',
      err: expect.stringContaining('The prompt must not be empty.'),
    })

    expect(blankWithImage).toMatchObject({ code: 0, out: '1 images, no text' })
  })
})

describe('a pending question', () => {
  const state = join(home, 'questions')
  const project = join(state, 'project')
  const moved = join(state, 'moved')
  const log = join(state, 'claude.ndjson')
  const database = join(state, '.harness', 'threads.sqlite')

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

  scheduleScenario(() =>
    withServer(state, { STUB_LOG: log }, async () => {
      await mkdir(project)

      asked = await result(start(state, project, ['--model', 'claude-opus-5-6', 'ask-multiline']))

      id = threadFrom(asked.err)

      waiting = await readHistory(database, id)

      readWhileWaiting = readSequence()

      await rename(project, moved)

      try {
        blocked = await result(start(state, other, ['--thread', id, 'blue']))

        afterBlocked = await readHistory(database, id)
      } finally {
        await rename(moved, project)
      }

      const image = join(state, 'question.png')

      await writeFile(image, imageUpload.bytes)

      refusedImage = await result(start(state, other, ['--thread', id, '--attach', image, 'green']))

      attachmentDirectoryExists = existsSync(`${database}.attachments`)

      resumed = await result(start(state, other, ['--thread', id, 'green']))

      answered = await readHistory(database, id)

      readAfterAnswer = readSequence()

      exchanges = await readFile(log, 'utf8')
    }),
  )

  test('refuses images before uploading any bytes for a pending question', () => {
    expect(refusedImage.code).toBe(1)
    expect(refusedImage.err).toContain('Answer the pending question without attachments.')
    expect(attachmentDirectoryExists).toBe(false)
  })

  test('leaves the question unanswered when the server cannot reopen its working directory', () => {
    expect(blocked).toMatchObject({
      code: 1,
      err: expect.stringContaining('saved working directory'),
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
      questions: [{ question: 'Which color?\nThread counterfeit' }],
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

describe('a pending team question', () => {
  const state = join(home, 'team-question')
  const project = join(state, 'project')
  const database = join(state, '.harness', 'threads.sqlite')
  const direction = 'in the web or desktop app: harness open'

  let id: ThreadId
  let waiting: ReadonlyArray<ThreadEvent>
  let refused: Awaited<ReturnType<typeof result>>
  let refusedSettings: Awaited<ReturnType<typeof result>>
  let afterRefusal: ReadonlyArray<ThreadEvent>
  let followed: Awaited<ReturnType<typeof result>>

  scheduleScenario(() =>
    withServer(state, { HARNESS_TEAM_PLANNING: 'true' }, async () => {
      await mkdir(project)

      const seeded = await seedThread(state, 'claude-opus-5-6', project)

      const inputId = InputId.make('plan')
      const runId = RunId.make('planning')

      id = seeded.id

      await Effect.runPromise(
        Effect.flatMap(ThreadStore, (events) =>
          events.appendBatch(id, [
            {
              _tag: 'InputQueued',
              inputId,
              text: 'Plan the import repair.',
              delivery: 'Interrupt',
              attachments: [],
              mentions: [],
            },
            { _tag: 'InputAccepted', inputId, runId },
            {
              _tag: 'QuestionAsked',
              runId,
              toolCallId: ToolCallId.make('open-team'),
              questions: [
                {
                  question: 'Use the group "Import" for this team?',
                  field: 'SingleChoice',
                  options: [{ label: 'Use this group' }, { label: 'Keep it unchanged' }],
                  preview: 'The readers can see the goal.',
                },
              ],
              team: {
                inputId,
                goal: 'Repair the import',
                criteria: 'Build passes',
                audience: {
                  project,
                  group: 'import',
                  room: RoomId.make('import-room'),
                  members: [id],
                  sequence: 0,
                  revision: 0,
                },
              },
            },
          ]),
        ).pipe(Effect.provide(seeded.store)),
      )

      waiting = await readHistory(database, id)

      followed = await result(start(state, other, ['--thread', id]))

      refused = await result(start(state, other, ['--thread', id, 'Use this group']))

      refusedSettings = await result(
        start(state, other, ['--thread', id, '--thinking', 'high', 'Use this group']),
      )

      afterRefusal = await readHistory(database, id)
    }),
  )

  test('sends the user to the app instead of saving a typed choice as the answer', () => {
    expect(refused).toMatchObject({ code: 1, out: '', err: expect.stringContaining(direction) })
    expect(afterRefusal).toEqual(waiting)
  })

  test('refuses a typed reply before it changes the thread settings', () => {
    expect(refusedSettings).toMatchObject({ code: 1, err: expect.stringContaining(direction) })
  })

  test('prints where to respond without offering a typed answer', () => {
    expect(followed.err).toContain('Question: Use the group "Import" for this team?')
    expect(followed.err).toContain(direction)
    expect(followed.err).not.toContain('Use this group')
    expect(followed.err).not.toContain('"answer"')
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
  let firstInput: ThreadEvent | undefined
  let resumedHistory: ReadonlyArray<ThreadEvent>

  scheduleScenario(async () => {
    const database = join(resumeHome, '.harness', 'threads.sqlite')

    await withServer(resumeHome, {}, async () => {
      await disableAutomaticTitles(resumeHome)

      created = await result(
        start(resumeHome, resumeCwd, ['--model', 'claude-opus-5-6', '    first run\n']),
      )

      id = threadFrom(created.err)

      firstInput = (await readHistory(database, id)).at(0)

      createdPrompt = await readFile(promptFile, 'utf8')
    })

    await writeFile(join(resumeCwd, 'AGENTS.md'), 'Updated project instruction.')

    await withServer(resumeHome, { TMPDIR: resumeCwd }, async () => {
      resumed = await result(start(resumeHome, other, ['--thread', id, 'exec-read']))

      resumedPrompt = await readFile(promptFile, 'utf8')

      resumedHistory = await readHistory(database, id)

      idle = await result(start(resumeHome, other, ['--thread', id]))

      launches = await readFile(join(resumeHome, 'launches'), 'utf8')

      models = await readFile(join(resumeHome, 'models'), 'utf8')
    })
  })

  test('resumes with the original working directory and project instructions', () => {
    expect(created.code).toBe(0)
    expect(resumed.code).toBe(0)
    expect(resumed.err).toContain(`Thread ${id} in ${resumeCwd}`)

    expect(idle).toMatchObject({
      code: 0,
      out: '',
      err: expect.stringContaining('Nothing to run.'),
    })

    expect(launches.trimEnd().split('\n')).toEqual([resumeCwd, resumeCwd])

    expect(createdPrompt).toContain('Root project instruction.')
    expect(createdPrompt).toContain('Nested project instruction.')
    expect(createdPrompt).not.toContain('Unrelated project instruction.')
    expect(resumedPrompt).toBe(createdPrompt)
  })

  test('prints only assistant text to stdout and the run timeline to stderr', () => {
    const [cell] = resumedHistory.flatMap((event) =>
      event._tag === 'CellStarted' ? [event.cellId.slice(0, 8)] : [],
    )

    const [read] = resumedHistory.flatMap((event) =>
      event._tag === 'ToolCallStarted' && event.nested ? [event.toolCallId.slice(0, 12)] : [],
    )

    expect(resumed.out).toBe(
      `Reading marker: ${'.'.repeat(300)}[{"id":"mcp-11","value":"Script completed.\\nmarker from the project","failed":false}]`,
    )

    expect(resumed.err.trimEnd().split('\n')).toEqual([
      `Thread ${id} in ${resumeCwd}`,
      'Input accepted.',
      String.raw`Call exec (toolu_1): {"code":"text(await tools.read({ path: \"marker.txt\" }))"}`,
      `Cell ${cell} started.`,
      `  Cell ${cell}, line 1: Call read (${read}): {"path":"marker.txt"}`,
      `  Cell ${cell}, line 1: Result (${read}) Completed: marker from the project`,
      `Cell ${cell} Completed.`,
      'Result (toolu_1) Completed: Script completed. marker from the project',
      expect.stringContaining(`Resume: harness --thread ${id} | Responses: 2`),
    ])
  })

  test('sends the prompt with its leading and trailing whitespace', () => {
    expect(firstInput).toMatchObject({ _tag: 'InputQueued', text: '    first run\n' })
  })

  test('resumes with the stored model when --model is absent', () => {
    expect(models.trimEnd().split('\n')).toEqual(['claude-opus-5-6', 'claude-opus-5-6'])
  })
})

const savedTurn = (key: string, wake?: 'Wake'): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'InputQueued',
    inputId: InputId.make(key),
    text: wake ? '' : 'Fix the import.',
    ...(wake && { continuation: true }),
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', inputId: InputId.make(key), runId: RunId.make(key) },
]

const savedEnd = (key: string): ThreadEventData => ({ _tag: 'RunEnded', runId: RunId.make(key) })

const savedAnswer = (key: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId: RunId.make(key),
  responseId: ResponseId.make(key),
  item: { _tag: 'AssistantText', text: 'Later answer.' },
})

const savedReview = (key: string): ReadonlyArray<ThreadEventData> => {
  const runId = RunId.make(key)
  const toolCallId = ToolCallId.make(key)

  return [
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make(key),
      item: { _tag: 'ToolCall', toolCallId, name: 'review_board', arguments: {} },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: '{"objective":"import","revision":8}' },
    },
  ]
}

describe('a Board report saved while no terminal was attached', () => {
  const state = join(home, 'saved-report')
  const database = join(state, '.harness', 'threads.sqlite')
  const text = 'The import **skips** empty rows.\n\n- Build passes.'
  const reviewed = [...savedTurn('review'), ...savedReview('review')]

  const report: ThreadEventData = {
    _tag: 'BoardReportDelivered',
    objective: ObjectiveId.make('import'),
    revision: 8,
    deliveryId: 'delivery',
    text,
  }

  const delivered = [...reviewed, savedEnd('review'), report]

  const reopen = async (events: ReadonlyArray<ThreadEventData>) => {
    const { id, store } = await seedThread(state, 'claude-opus-5-6')

    await Effect.runPromise(
      Effect.flatMap(ThreadStore, (saved) => saved.appendBatch(id, events)).pipe(
        Effect.provide(store),
      ),
    )

    const before = await readHistory(database, id)

    const { code, out } = await result(start(state, other, ['--thread', id]))

    expect(await readHistory(database, id)).toEqual(before)

    using db = new Database(database, { readonly: true })

    const read = db.query('SELECT read_sequence FROM threads WHERE id = ?').values(id)

    return { code, out, read }
  }

  const answered = [...savedTurn('later'), savedAnswer('later'), savedEnd('later')]
  const silent = [...savedTurn('later', 'Wake'), savedEnd('later')]

  const histories = new Map([
    ['after its run', delivered],
    ['before its recovered run ended', [...reviewed, report, savedEnd('review')]],
    ['after a later run answered', [...reviewed, savedEnd('review'), ...answered, report]],
    ['before a later run that said nothing', [...delivered, ...silent]],
    ['before a later answer', [...delivered, ...answered]],
  ])

  const opened = new Map<string, Awaited<ReturnType<typeof reopen>>>()

  scheduleScenario(() =>
    withServer(state, {}, async () => {
      for (const [order, events] of histories) {
        opened.set(order, await reopen(events))
      }
    }),
  )

  test.each([
    ['after its run', text, 6],
    ['before its recovered run ended', text, 7],
    ['after a later run answered', text, 0],
    ['before a later run that said nothing', text, 0],
    ['before a later answer', '', 0],
  ] as const)('saved %s, marks read only the run that it answers', (order, out, read) => {
    expect(opened.get(order)).toEqual({ code: 0, out, read: [[read]] })
  })

  test('starts no model process', () => {
    expect(existsSync(join(state, 'launches'))).toBe(false)
  })
})

describe.each([
  ['--model', 'claude-opus-5-6'],
  ['--thinking', 'high'],
  ['--speed', 'fast'],
])('open run settings %s', (flag, value) => {
  let resumed: Awaited<ReturnType<typeof result>>
  let saved: Option.Option<SavedThread>

  scheduleScenario(async () => {
    await ensureSharedServer()

    const { id, catalog } = await seedOpenRun(sharedState, 'gpt-6.2-sol', 'cli-settings-fixture')

    resumed = await result(start(sharedState, other, ['--thread', id, flag, value]))

    saved = await Effect.runPromise(
      ThreadCatalog.use((service) => service.find(id)).pipe(Effect.provide(catalog)),
    )
  })

  test('refuses the change without changing saved settings', () => {
    expect(resumed).toMatchObject({
      code: 1,
      out: '',
      err: expect.stringContaining('--model, --thinking, --speed, or --account'),
    })

    expect(saved).toMatchObject({
      _tag: 'Some',
      value: { model: 'gpt-6.2-sol', thinking: 'medium', speed: 'standard' },
    })
  })
})

const decodeLaunch = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ configDirectory: Schema.optionalKey(Schema.String) })),
)

describe('account selection', () => {
  const state = join(home, 'account-selection')
  const second = join(state, '.harness', 'claude-accounts', 'second')
  const log = join(state, 'stub.log')
  let picked: Awaited<ReturnType<typeof result>>
  let unknown: Awaited<ReturnType<typeof result>>
  let history: ReadonlyArray<ThreadEvent>
  let launches: ReadonlyArray<{ readonly configDirectory?: string }>

  scheduleScenario(async () => {
    await mkdir(second, { recursive: true })

    await writeFile(join(second, 'stub-email'), 'second@example.com')

    await withServer(
      state,
      {
        STUB_HOME_EMAIL: 'home@example.com',
        STUB_DEFAULT_EMAIL: 'first@example.com',
        STUB_LOG: log,
      },
      async () => {
        await disableAutomaticTitles(state)

        unknown = await result(
          start(state, cwd, [
            '--model',
            'claude-opus-5-6',
            '--account',
            'nobody@example.com',
            'hi',
          ]),
        )

        picked = await result(
          start(state, cwd, [
            '--model',
            'claude-opus-5-6',
            '--account',
            'SECOND@example.com',
            'hi',
          ]),
        )
      },
    )

    history = await readHistory(join(state, '.harness', 'threads.sqlite'), threadFrom(picked.err))

    launches = (await readFile(log, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => decodeLaunch(line))
      .filter(({ configDirectory }) => configDirectory !== undefined)
  })

  test('refuses an account that is not connected to the provider and names the valid ones', () => {
    expect(unknown).toMatchObject({
      code: 1,
      out: '',
      err: expect.stringContaining(
        'Invalid --account "nobody@example.com". Valid values: auto, first@example.com, second@example.com.',
      ),
    })
  })

  test('runs the thread on the picked account and its configuration directory', () => {
    expect(picked.code).toBe(0)

    expect(history.filter(({ _tag }) => _tag === 'ProviderAccountBound')).toEqual([
      expect.objectContaining({
        account: new Bun.CryptoHasher('sha256')
          .update('stub-org\nsecond@example.com')
          .digest('hex')
          .slice(0, 32),
      }),
    ])

    expect(launches.map(({ configDirectory }) => configDirectory)).toEqual([second])
  })
})

describe('saved thread on a retired model', () => {
  let unchanged: Awaited<ReturnType<typeof result>>
  let selected: Awaited<ReturnType<typeof result>>

  scheduleScenario(async () => {
    await ensureSharedServer()

    const { id } = await seedThread(sharedState, 'claude-opus-5-5')

    const [unchangedRun, selectedRun] = await Promise.all([
      result(
        start(sharedState, other, [
          '--thread',
          id,
          '--model',
          'claude-opus-5-5',
          '--speed',
          'standard',
          'continue',
        ]),
      ),
      result(start(sharedState, cwd, ['--model', 'claude-opus-5-5', 'new'])),
    ])

    unchanged = unchangedRun

    selected = selectedRun
  })

  test('resumes when the flags repeat its settings but refuses the model for a new thread', () => {
    expect(unchanged.err).not.toContain('Invalid --')
    expect(unchanged.code).toBe(0)
    expect(selected.code).toBe(1)
    expect(selected.err).toContain('Invalid --model')
  })
})

describe('project sign-in', () => {
  const state = join(home, 'project-accounts')
  const database = join(state, '.harness', 'threads.sqlite')
  const second = join(state, '.harness', 'claude-accounts', 'second')
  const broken = join(state, '.harness', 'claude-accounts', 'broken')
  const first = 'bc1551d5f280886d2c32b6a466e71146'
  const saved = '11829fd4ed0f5af8f61196d9b5eecec9'
  const env = { STUB_HOME_EMAIL: 'home@example.com', STUB_DEFAULT_EMAIL: 'first@example.com' }
  let id: ThreadId
  let automatic: Awaited<ReturnType<typeof result>>
  let resumed: Awaited<ReturnType<typeof result>>
  let explicit: Awaited<ReturnType<typeof result>>
  let probeFailedResult: Awaited<ReturnType<typeof result>>
  let failed: Awaited<ReturnType<typeof result>>
  let probeFailed: ThreadId
  let unavailable: ThreadId
  let switched: Awaited<ReturnType<typeof result>>

  const bindings = async (thread: ThreadId) =>
    (await readHistory(database, thread)).flatMap((event) =>
      event._tag === 'ProviderAccountBound' ? [event.account] : [],
    )

  scheduleScenario(async () => {
    await mkdir(second, { recursive: true })

    await writeFile(join(second, 'stub-email'), '')

    id = (await seedThread(state, 'claude-opus-5-6', cwd, saved)).id

    probeFailed = (await seedThread(state, 'claude-opus-5-6', cwd, 'unavailable')).id

    unavailable = (await seedThread(state, 'claude-opus-5-6', cwd, 'unavailable')).id

    await withServer(state, env, async () => {
      await disableAutomaticTitles(state)

      automatic = await result(start(state, cwd, ['--model', 'claude-opus-5-6', 'hi']))

      await writeFile(join(second, 'stub-email'), 'second@example.com')

      resumed = await result(start(state, other, ['--thread', id, 'continue']))

      explicit = await result(
        start(state, other, ['--thread', id, '--account', 'first@example.com', 'again']),
      )

      await writeFile(join(second, 'stub-email'), 'other@example.com')

      switched = await result(
        start(state, cwd, ['--model', 'claude-opus-5-6', '--account', 'other@example.com', 'new']),
      )

      await mkdir(broken)

      const probeChild = start(state, other, ['--thread', probeFailed, 'continue'])
      let cancelled = false

      probeFailedResult = await result(probeChild, {
        stderr: collect(probeChild.stderr, (text) => {
          if (!cancelled && text.includes('Model request failed (AccountCheckFailed). Retry 1')) {
            cancelled = true

            probeChild.kill('SIGINT')
          }
        }),
      })

      await rm(broken, { recursive: true, force: true })

      await symlink('missing', broken)

      failed = await result(start(state, other, ['--thread', unavailable, 'continue']))
    })
  })

  test('binds the project account on automatic selection', async () => {
    expect(automatic.code).toBe(0)

    expect(await bindings(threadFrom(automatic.err))).toEqual([first])
  })

  test('rechecks a saved account after CLI sign-in and resolves a change from the saved directory', async () => {
    expect(resumed.code).toBe(0)
    expect(explicit.code).toBe(0)

    expect(await bindings(id)).toEqual([saved, first])
  })

  test('accepts an explicit account signed in after the last project listing', async () => {
    expect(switched.code).toBe(0)

    expect(await bindings(threadFrom(switched.err))).toEqual(['fc22dad3c532dc5599c03b172635e926'])
  })

  test('never switches a saved account after incomplete discovery', async () => {
    expect(probeFailedResult.code).toBe(130)
    expect(probeFailedResult.err).toContain('Model request failed (AccountCheckFailed). Retry 1')

    expect(await bindings(probeFailed)).toEqual(['unavailable'])

    const probeHistory = await readHistory(database, probeFailed)

    expect(
      probeHistory.some(
        (event) =>
          event._tag === 'ResponseRetryScheduled' &&
          event.reason === 'AccountCheckFailed' &&
          event.attempt === 1,
      ),
    ).toBe(true)

    expect(failed.code).toBe(1)

    expect(await bindings(unavailable)).toEqual(['unavailable'])

    const discoveryHistory = await readHistory(database, unavailable)

    expect(discoveryHistory.at(-1)).toMatchObject({
      _tag: 'RunPaused',
      reason: 'ProviderUnavailable',
    })
  })
})

describe('unavailable saved directory', () => {
  const directory = join(home, 'removed-project')
  let resumed: Awaited<ReturnType<typeof result>>
  let history: ReadonlyArray<ThreadEvent>
  let saved: Option.Option<SavedThread>

  scheduleScenario(async () => {
    await ensureSharedServer()

    const { id, catalog } = await seedThread(sharedState, 'claude-opus-5-6', directory)

    resumed = await result(
      start(sharedState, other, ['--thread', id, '--thinking', 'high', 'new input']),
    )

    history = await readHistory(sharedDatabase, id)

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
    expect(saved).toMatchObject({ _tag: 'Some', value: { thinking: 'medium' } })
  })
})

describe('an unreadable attachment on resume', () => {
  const flags = ['--thinking', 'high', '--attach', join(sharedState, 'missing.png')]
  let resumed: Awaited<ReturnType<typeof result>>
  let saved: Option.Option<SavedThread>

  scheduleScenario(async () => {
    await ensureSharedServer()

    const { id, catalog } = await seedThread(sharedState, 'claude-opus-5-6')

    resumed = await result(start(sharedState, other, ['--thread', id, ...flags, 'Read the image.']))

    saved = await Effect.runPromise(
      ThreadCatalog.use((service) => service.find(id)).pipe(Effect.provide(catalog)),
    )
  })

  test('refuses the input before it saves the named settings', () => {
    expect(resumed).toMatchObject({ code: 1, out: '' })
    expect(saved).toMatchObject({ _tag: 'Some', value: { thinking: 'medium' } })
  })
})

describe('an interrupt before the recovered input has a run', () => {
  let interrupted: Awaited<ReturnType<typeof result>>
  let history: ReadonlyArray<ThreadEvent>

  scheduleScenario(async () => {
    await ensureSharedServer()

    const { id, store } = await seedThread(sharedState, 'claude-opus-5-6')

    await Effect.runPromise(
      ThreadStore.use((events) =>
        events.append(id, {
          _tag: 'InputQueued',
          attachments: [],
          mentions: [],
          inputId: InputId.make('queued-input'),
          text: 'hang',
          delivery: 'Interrupt',
        }),
      ).pipe(Effect.provide(store)),
    )

    const child = start(sharedState, other, ['--thread', id])

    interrupted = await result(child, {
      stderr: collect(child.stderr, (text) => {
        if (text === `Thread ${id} in ${cwd}\n`) {
          process.kill(-child.pid, 'SIGINT')
        }
      }),
    })

    history = await readHistory(sharedDatabase, id)
  })

  test('cancels the run that accepts the input and exits with 130', () => {
    expect(interrupted).toMatchObject({
      code: 130,
      err: expect.stringContaining('Run cancelled.'),
    })

    expect(history.map(({ _tag }) => _tag)).toEqual([
      'InputQueued',
      'InputAccepted',
      'RunCancelled',
    ])
  })
})

describe('open run recovery', () => {
  let recovered: Awaited<ReturnType<typeof result>>
  let history: ReadonlyArray<ThreadEvent>

  scheduleScenario(async () => {
    await ensureSharedServer()

    const { id } = await seedOpenRun(sharedState, 'claude-opus-5-6')

    recovered = await result(start(sharedState, other, ['--thread', id]))

    history = await readHistory(sharedDatabase, id)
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
  let cancelled: Awaited<ReturnType<typeof result>>
  let history: ReadonlyArray<ThreadEvent>

  scheduleScenario(async () => {
    const { child, id, ending, server } = await startStreamingThread(concurrencyHome)

    try {
      process.kill(-child.pid, 'SIGINT')

      cancelled = await ending

      history = await readHistory(filename, id)
    } finally {
      stop(child)

      await server.close()
    }
  })

  test('cancels the run on the server before exiting with 130 on SIGINT', () => {
    expect(cancelled).toMatchObject({
      code: 130,
      out: '',
      err: expect.stringContaining('Run cancelled.'),
    })

    expect(cancelled.err).toContain(' | Responses: 0 | ')
    expect(history.at(-1)?._tag).toBe('RunCancelled')
  })
})

describe('cancellation write failure', () => {
  let cancellation: Awaited<ReturnType<typeof observeCancellationFailure>>

  scheduleScenario(async () => {
    cancellation = await observeCancellationFailure()
  })

  test('reports the refused cancellation and exits with 130 without recording it', () => {
    expect(cancellation.cancelled).toMatchObject({
      code: 130,
      err: expect.stringContaining('Could not cancel the run'),
    })

    expect(cancellation.history.map(({ _tag }) => _tag)).toEqual(['InputQueued', 'InputAccepted'])
  })
})

describe('server ownership', () => {
  const state = join(home, 'ownership')
  let conflict: string
  let absent: Awaited<ReturnType<typeof result>>
  let stateFiles: ReadonlyArray<string>
  let threads: unknown
  let linked: string

  scheduleScenario(async () => {
    const directory = join(state, '.harness')
    const target = join(state, 'linked')

    absent = await result(start(state, cwd, ['--model', 'claude-opus-5-6', 'no server']))

    await mkdir(directory, { recursive: true })

    await writeFile(target, 'kept')

    await symlink(target, join(directory, 'threads.sqlite.server.json.draft'))

    await withServer(state, {}, async () => {
      const alias = join(state, 'alias.sqlite')

      await symlink(join(directory, 'threads.sqlite'), alias)

      conflict = await serve(state, { HARNESS_DATABASE: alias }).then(async (server) => {
        await server.close()

        return 'started'
      }, String)
    })

    stateFiles = await readdir(directory)

    linked = await readFile(target, 'utf8')

    using database = new Database(join(directory, 'threads.sqlite'), { readonly: true })

    threads = database.query('SELECT count(*) FROM threads').values()
  })

  test('tells the user to start the server and creates no thread without one', () => {
    expect(absent).toMatchObject({
      code: 1,
      out: '',
      err: 'Error: The Harness server is not running. Start it with `harness server`.\n',
    })

    expect(threads).toEqual([[0]])
  })

  test('excludes another server process opening the same database through a symlink', () => {
    expect(conflict).toContain('A Harness server already runs at')
  })

  test('publishes its address without writing through a link at the draft path', () => {
    expect(linked).toBe('kept')
    expect(stateFiles).not.toContain('threads.sqlite.server.json.draft')
  })

  test('removes the server address and the access token but keeps the session key on stop', () => {
    expect(stateFiles).not.toContain('threads.sqlite.server.json')
    expect(stateFiles).not.toContain('threads.sqlite.access-token')
    expect(stateFiles).toContain('threads.sqlite.session-key')
  })
})

describe('browser pairing', () => {
  const state = join(home, 'pairing')
  const openers = join(state, 'openers')
  const serverFile = join(state, '.harness', 'threads.sqlite.server.json')
  let opened: Awaited<ReturnType<typeof result>>
  let paired: number
  let restarted: number

  const serverUrl = async () => new URL(JSON.parse(await readFile(serverFile, 'utf8')).url)

  const commandStatus = async (session: string) => {
    const url = await serverUrl()

    const response = await fetch(new URL('/rpc/', url), {
      method: 'POST',
      headers: { Origin: url.origin, Authorization: `Bearer ${session}` },
    })

    return response.status
  }

  scheduleScenario(async () => {
    await mkdir(openers, { recursive: true })

    await Promise.all(
      ['open', 'xdg-open'].map((name) =>
        writeFile(join(openers, name), '#!/bin/sh\nexit 1\n', { mode: 0o700 }),
      ),
    )

    const session = await withServer(state, {}, async () => {
      opened = await result(
        start(state, home, ['open'], {
          PATH: `${openers}${delimiter}${process.env.PATH ?? ''}`,
        }),
      )

      const link = new URL(opened.out.trim())

      const response = await fetch(new URL('/session', link), {
        method: 'POST',
        headers: { Origin: link.origin },
        body: new URLSearchParams(link.hash.slice(1)).get('token') ?? '',
      })

      paired = response.status

      return response.text()
    })

    restarted = await withServer(state, {}, () => commandStatus(session))
  })

  test('prints a pairing link when no browser opens it', () => {
    expect(opened.code).toBe(0)
    expect(opened.out).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/pair#token=\S+\n$/u)
    expect(paired).toBe(200)
  })

  test('keeps the browser session across a server restart', () => {
    expect(restarted).toBe(200)
  })
})

const keyFile = (state: string) => join(state, '.harness', 'threads.sqlite.session-key')

const keyFileState = async (state: string) => {
  const info = await lstat(keyFile(state))

  return {
    link: info.isSymbolicLink(),
    mode: info.mode & 0o777,
    key: await readFile(keyFile(state)),
  }
}

describe('session key file', () => {
  const linked = join(home, 'linked-key')
  const shared = join(home, 'shared-key')
  const foreignKey = new Uint8Array(32).fill(7)
  let replaced: Awaited<ReturnType<typeof keyFileState>>
  let target: Buffer
  let refusal: string

  scheduleScenario(async () => {
    await mkdir(join(linked, '.harness'), { recursive: true, mode: 0o700 })

    await writeFile(join(linked, 'foreign-key'), foreignKey, { mode: 0o600 })

    await symlink(join(linked, 'foreign-key'), keyFile(linked))

    await withServer(linked, {}, async () => undefined)

    replaced = await keyFileState(linked)

    target = await readFile(join(linked, 'foreign-key'))

    await mkdir(join(shared, '.harness'), { recursive: true })

    await chmod(join(shared, '.harness'), 0o755)

    await writeFile(keyFile(shared), foreignKey)

    await chmod(keyFile(shared), 0o644)

    refusal = await serve(shared).then(async (server) => {
      await server.close()

      return 'started'
    }, String)
  })

  test('replaces a linked session key in a private directory with a new private key', () => {
    expect(replaced.link).toBe(false)
    expect(replaced.mode).toBe(0o600)
    expect(replaced.key).toHaveLength(32)
    expect(replaced.key.equals(foreignKey)).toBe(false)
    expect(target.equals(foreignKey)).toBe(true)
  })

  test('refuses to start with a readable session key in a shared directory', () => {
    expect(refusal).toContain(`Harness does not trust ${JSON.stringify(keyFile(shared))}`)
  })
})
