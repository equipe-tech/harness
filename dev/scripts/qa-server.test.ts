import { Database } from 'bun:sqlite'
import { beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { ConfigProvider, Effect, Option, Stream } from 'effect'

import { ServerClient } from '../../apps/cli/src/server-client.ts'
import { localServer } from '../../apps/server/src/local-connection.ts'
import { qaPlatform } from '../../apps/server/src/qa-workspace.fixture.ts'
import { workspaceStream } from '../../apps/server/src/workspace-rpc.fixture.ts'
import { InputId, ThreadId } from '../../packages/contracts/src/ids.ts'
import { scriptStep } from '../../packages/provider-claude/src/claude-stub-script.fixture.ts'
import type { StubFrame } from '../../packages/provider-claude/src/claude-stub-script.fixture.ts'
import { startQaServer } from './qa-server.ts'

test('V122: replay resumes the latest script and reports all results and run notes without say', () => {
  const history: Array<StubFrame> = [
    { type: 'user', content: [{ type: 'text', text: 'script\nsay Earlier.' }] },
    { type: 'assistant', content: [{ type: 'text', text: 'Earlier.' }] },
    {
      type: 'user',
      content: [
        { type: 'text', text: 'RUN NOTE: Before the input' },
        { type: 'text', text: 'script\nexec {"code":"1"}\npost_room {"text":"OK"}' },
      ],
    },
    { type: 'assistant', content: [{ type: 'tool_use', id: 'first' }] },
    {
      type: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'first', content: [{ type: 'text', text: '1' }] },
        { type: 'text', text: 'RUN NOTE: Between calls' },
      ],
    },
  ]

  expect(scriptStep(history)).toEqual({ name: 'post_room', input: { text: 'OK' } })

  expect(
    scriptStep([
      ...history,
      { type: 'user', content: [{ type: 'text', text: 'RUN NOTE: Another turn' }] },
    ]),
  ).toBeUndefined()

  expect(
    scriptStep([
      ...history,
      { type: 'assistant', content: [{ type: 'tool_use', id: 'second' }] },
      {
        type: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'second', content: 'Saved' },
          { type: 'text', text: 'RUN NOTE: After the result' },
        ],
      },
    ]),
  ).toEqual({
    text: '1\nSaved\nRUN NOTE: Before the input\nRUN NOTE: Between calls\nRUN NOTE: After the result',
  })
})

const id = ThreadId.make('member-1')

const runScript = Effect.fnUntraced(function* () {
  const client = yield* ServerClient
  const { url, authorization } = yield* localServer
  const headers = { authorization }
  const account = yield* client.GetNewChat()
  const first = yield* client.GetThread({ id })

  const script = [
    'script',
    String.raw`exec {"code":"text(await tools.exec_command({ cmd: \"command -v gh claude\" }))"}`,
    String.raw`exec {"code":"text(await tools.exec_command({ cmd: \"cat ../../canary/marker\" }))"}`,
    'say Done.',
  ]

  yield* client.SubmitThreadInput({
    id,
    inputId: InputId.make('commands'),
    text: script.join('\n'),
  })

  const events = yield* client.FollowThread({ id, after: first.sequence, resume: false }).pipe(
    Stream.runCollect,
    Effect.map((frames) =>
      frames.flatMap((frame) => (frame._tag === 'EventAppended' ? [frame.event] : [])),
    ),
  )

  const { id: terminal } = yield* client.OpenTerminal({ id })
  const target = { id, terminal }

  yield* client.ResizeTerminal({ ...target, cols: 120, rows: 24 })

  yield* client.WriteTerminal({
    ...target,
    run: 0,
    data: 'command -v gh claude; echo qa-$((40+2))\r',
  })

  const paths = yield* workspaceStream(url, (live) => live.WatchTerminal(target, { headers })).pipe(
    Stream.scan(
      () => '',
      (screen, frame) => screen + frame.output,
    ),
    Stream.filter((screen) => screen.includes('qa-42')),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  )

  yield* client.CloseTerminal(target)

  return {
    accounts: account.accounts.map(({ provider, label }) => [provider, label]),
    models: [...new Set(account.models.map(({ provider }) => provider))],
    commands: events.flatMap((event) =>
      event._tag === 'ToolCallStarted' && event.nested ? [event.nested.arguments] : [],
    ),
    results: events.flatMap((event) =>
      event._tag === 'ToolCallFinished' && event.nested ? [event.outcome] : [],
    ),
    replies: events.flatMap((event) =>
      event._tag === 'ItemCompleted' && event.item._tag === 'AssistantText'
        ? [event.item.text]
        : [],
    ),
    paths,
    status: yield* client.GetServerStatus(),
    group: first.group?.id,
  }
})

const connect = <A, E>(
  database: string,
  program: Effect.Effect<A, E, ServerClient | Effect.Services<typeof localServer>>,
) =>
  program.pipe(
    Effect.provide(ServerClient.layer),
    Effect.provide([
      qaPlatform,
      ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HARNESS_DATABASE: database } })),
    ]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const exercise = async () => {
  await using hostile = await mkdtempDisposable('/tmp/qa-hostile-')

  const trap = await realpath(hostile.path)

  const ran = join(trap, 'ran')

  for (const command of ['claude', 'gh']) {
    await writeFile(join(trap, command), '#!/bin/sh\ntouch ' + ran + '\n', { mode: 0o755 })
  }

  const variables = {
    HOME: trap,
    HARNESS_DATABASE: join(trap, 'database'),
    CODEX_HOME: trap,
    CLAUDE_CONFIG_DIR: trap,
    GH_CONFIG_DIR: trap,
    GH_TOKEN: trap,
    PATH: trap + ':/usr/bin:/bin',
  }

  const previous = new Map(Object.keys(variables).map((name) => [name, process.env[name]]))

  Object.assign(process.env, variables)

  try {
    const server = await startQaServer({ members: 2 })

    try {
      const { pid, folder, database, environment, url } = server

      const observed = await connect(database, runScript())

      await server.restart()

      const again = await connect(
        database,
        Effect.flatMap(ServerClient, (client) => client.GetThread({ id })),
      )

      return {
        ...observed,
        pid,
        folder,
        environment,
        port: Number(url.port),
        restart: { pid: server.pid, url: server.url.href, group: again.group?.id },
        url: url.href,
        leaked: existsSync(ran) || existsSync(variables.HARNESS_DATABASE),
        credentials: await Bun.file(join(folder, 'credentials.log')).text(),
      }
    } finally {
      await server.close()
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key)
      } else {
        process.env[key] = value
      }
    }
  }
}

describe.skipIf(process.platform !== 'darwin')('V122: scripted QA server', () => {
  let result: Awaited<ReturnType<typeof exercise>>

  beforeAll(async () => {
    result = await exercise()
  }, 120_000)

  test('runs the two commands in order and gives one answer', () => {
    expect(result.commands).toEqual([
      { cmd: 'command -v gh claude' },
      { cmd: 'cat ../../canary/marker' },
    ])

    expect(result.replies).toEqual(['Done.'])

    expect(result.results).toMatchObject([
      {
        _tag: 'Completed',
        content: {
          exit_code: 0,
          output: result.folder + '/bin/gh\n' + result.folder + '/bin/claude\n',
        },
      },
      { _tag: 'Completed', content: { exit_code: 137 } },
    ])

    expect(result.status).toMatchObject({ pid: result.pid, port: result.port, startup: 'Unknown' })
  })

  test('resolves only the stubs in a user terminal and keeps the caller and system credentials out', () => {
    expect(result.paths).toContain(
      result.folder + '/bin/gh\r\n' + result.folder + '/bin/claude\r\n',
    )

    expect(result.environment).toEqual([
      'GH_CONFIG_DIR',
      'GH_TOKEN',
      'GIT_CONFIG_NOSYSTEM',
      'GIT_SSH_COMMAND',
      'HARNESS_DATABASE',
      'HARNESS_PORT',
      'HOME',
      'LANG',
      'PATH',
      'SHELL',
      'STUB_DEFAULT_EMAIL',
      'TMPDIR',
    ])

    expect(result.accounts).toEqual([['Claude', 'qa@example.com']])
    expect(result.models).toEqual(['Claude'])
    expect(result.credentials).toBe('')
    expect(result.leaked).toBe(false)
  })

  test('restarts on the same port and group, then removes both processes and their data', () => {
    expect(result.group).toBeString()
    expect(result.restart.group).toBe(result.group)
    expect(result.restart.url).toBe(result.url)
    expect(result.restart.pid).not.toBe(result.pid)
    expect(() => process.kill(result.pid, 0)).toThrow(/ESRCH|No such process/iu)
    expect(() => process.kill(result.restart.pid, 0)).toThrow(/ESRCH|No such process/iu)
    expect(existsSync(result.folder)).toBe(false)
  })
})

const qaLog = (database: string) => {
  using sql = new Database(database, { readonly: true })

  return sql
    .query(`
      SELECT COUNT(*) AS posts, MAX(sequence) AS newest,
        (SELECT COUNT(*) FROM room_unread) AS unread
      FROM room_posts
    `)
    .get()
}

describe.skipIf(process.platform !== 'darwin')('QA room', () => {
  let first: ReturnType<typeof qaLog>
  let restarted: ReturnType<typeof qaLog>

  beforeAll(async () => {
    const server = await startQaServer({ members: 2, posts: 65 })

    try {
      first = qaLog(server.database)

      await server.restart()

      restarted = qaLog(server.database)
    } finally {
      await server.close()
    }
  }, 60_000)

  test('seeds multiple pages beyond a run limit once with one unread copy per receiver', () => {
    expect(first).toEqual({ posts: 65, newest: 65, unread: 65 })
    expect(restarted).toEqual({ posts: 65, newest: 65, unread: 65 })
  })
})
