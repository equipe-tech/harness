import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Exit, FileSystem, Option, Redacted, Scope, Stream } from 'effect'
import { Statement } from 'effect/sql'

import {
  imageAttachment,
  imageSha256,
  imageUpload,
} from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { access, workspaceClient } from './attachments.fixture.ts'
import { previewProjectFolders } from './preview-workspace.ts'
import { serveWorkspace } from './server.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const scope = Scope.makeUnsafe()
const id = ThreadId.make('dossier-review')

const pendingId = ThreadId.make('pending-draft')

const seedCatalog = (db: Database) => {
  db.run(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, system_prompt TEXT, model TEXT, thinking TEXT, speed TEXT, tool_mode TEXT,
      project TEXT, read_sequence INTEGER NOT NULL DEFAULT 0, coordinator TEXT, account TEXT, archived_at INTEGER, title TEXT, pinned_at INTEGER
    );
    CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT, removed_at INTEGER) WITHOUT ROWID;
  `)

  db.run(
    'INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, tool_mode) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, '/work/cases', 'private system prompt', 'gpt-6.2-sol', 'high', 'standard', 'code'],
  )
}

const seedDatabase = (filename: string) => {
  using db = new Database(filename, { create: true })

  seedCatalog(db)

  db.run(
    'CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence))',
  )

  db.run(
    'INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, tool_mode) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [pendingId, '/work/drafts', 'private system prompt', 'gpt-6.2-sol', 'high', 'standard', 'code'],
  )

  db.run('INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, ?, ?)', [
    pendingId,
    1,
    JSON.stringify({
      _tag: 'InputQueued',
      attachments: [],
      mentions: [],
      inputId: 'never-accepted',
      text: 'Private draft that was never accepted.',
      delivery: 'Interrupt',
    }),
  ])

  const events = [
    {
      _tag: 'InputQueued',
      attachments: [],
      mentions: [],
      inputId: 'first',
      text: 'Review the dossier\nKeep the saved progress.',
      delivery: 'FollowUp',
    },
    { _tag: 'InputAccepted', inputId: 'first', runId: 'run-1' },
    {
      _tag: 'InputQueued',
      attachments: [],
      mentions: [],
      inputId: 'pending',
      text: 'This input is still pending.',
      delivery: 'FollowUp',
    },
    {
      _tag: 'ToolCallStarted',
      runId: 'run-1',
      toolCallId: 'call-1',
      nested: {
        cellId: 'cell-1',
        line: 1,
        name: 'read',
        arguments: { path: 'dossier.txt', limit: 4000 },
      },
    },
    {
      _tag: 'ToolCallFinished',
      runId: 'run-1',
      toolCallId: 'call-1',
      outcome: { _tag: 'Completed', content: 'private tool output' },
      nested: { cellId: 'cell-1', line: 1 },
    },
    {
      _tag: 'ItemCompleted',
      runId: 'run-1',
      responseId: 'response-1',
      item: { _tag: 'AssistantText', text: 'The dossier is ready.' },
    },
    {
      _tag: 'ToolCallFinished',
      runId: 'run-1',
      toolCallId: 'call-2',
      outcome: { _tag: 'NotRunAfterRestart' },
    },
    { _tag: 'RunEnded', runId: 'run-1' },
  ]

  for (const [index, event] of events.entries()) {
    db.run('INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, ?, ?)', [
      id,
      index + 1,
      JSON.stringify(event),
    ])
  }
}

let url: URL

beforeAll(async () => {
  url = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-server-test-' })
    const database = join(directory, 'threads.sqlite')

    seedDatabase(database)

    const server = yield* serveWorkspace({
      port: 0,
      token: access,
      workspace: localWorkspace(database, yield* makeThreadAuthority),
      folders: previewProjectFolders,
    })

    return server.url
  }).pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.provide(BunServices.layer),
    Effect.runPromise,
  )
})

afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)))

test('serves the browser client without a separate build step', async () => {
  const first = await fetch(new URL('/main.js', url))

  const script = await fetch(new URL('/main.js', url))

  const text = await script.text()

  const worker = await fetch(new URL('/dither-worker.js', url))

  const workerText = await worker.text()

  expect(first.status).toBe(200)
  expect(first.headers.get('cache-control')).toBe('no-cache')
  expect(script.headers.get('content-type')).toContain('javascript')
  expect(text).toContain('/live')
  expect(worker.status).toBe(200)
  expect(worker.headers.get('content-type')).toContain('javascript')
  expect(workerText).toContain('image/png')

  const imports = new Bun.Transpiler({ loader: 'js' }).scanImports(text)
  const chunks = new Set(imports.map(({ path }) => new URL(path, script.url).href))

  expect(chunks.size).toBeGreaterThan(0)

  for (const href of chunks) {
    expect(new URL(href).origin).toBe(url.origin)

    const chunk = await fetch(href)

    expect(chunk.status).toBe(200)
    expect(chunk.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(chunk.headers.get('content-type')).toContain('javascript')

    expect(await chunk.text()).not.toBe('')
  }

  const missing = await fetch(new URL('/chunks/missing.js', url))

  expect(missing.status).toBe(404)
  expect(missing.headers.get('cache-control')).toBe('no-store')
})

const pageScripts = async () => {
  const transpiler = new Bun.Transpiler({ loader: 'js' })
  const scripts = new Map<string, string>()
  const waiting = [new URL('/main.js', url).href]

  for (let href = waiting.pop(); href !== undefined; href = waiting.pop()) {
    if (!scripts.has(href)) {
      const script = await fetch(href)

      const text = await script.text()

      scripts.set(href, text)

      waiting.push(
        ...transpiler.scanImports(text).map(({ path }) => new URL(path, script.url).href),
      )
    }
  }

  return scripts
}

test('serves the code highlighter only as a worker that the page policy allows', async () => {
  const [page, scripts, worker] = await Promise.all([
    fetch(url),
    pageScripts(),
    fetch(new URL('/highlight-worker.js', url)),
  ])

  const grammar = 'source.shell'

  expect(page.headers.get('content-security-policy')?.split('; ')).toContain("script-src 'self'")
  expect(worker.status).toBe(200)
  expect(worker.headers.get('content-type')).toContain('javascript')
  expect(worker.headers.get('cache-control')).toBe('no-cache')

  expect(await worker.text()).toContain(grammar)

  expect(scripts.size).toBeGreaterThan(1)

  for (const text of scripts.values()) {
    expect(text.includes(grammar)).toBe(false)
  }
})

test('serves bundled notification audio and limits playback to the app origin', async () => {
  const [page, script] = await Promise.all([fetch(url), fetch(new URL('/main.js', url))])

  const sounds = (await script.text()).match(/\.\/[\w/-]+\.mp3/gu) ?? []

  expect(page.headers.get('content-security-policy')?.split('; ')).toContain("media-src 'self'")
  expect(sounds.length).toBeGreaterThan(0)

  for (const sound of sounds) {
    const clip = await fetch(new URL(sound, page.url))

    expect(clip.status).toBe(200)
    expect(clip.headers.get('content-type')).toBe('audio/mpeg')

    expect((await clip.bytes()).length).toBeGreaterThan(0)
  }
})

test('revalidates a stored client file without sending it again', async () => {
  for (const path of ['/main.js', '/styles.css', '/geist.woff2']) {
    const address = new URL(path, url)

    const first = await fetch(address)

    const tag = first.headers.get('etag') ?? ''

    expect((await first.bytes()).byteLength).toBeGreaterThan(0)

    const stored = await fetch(address, { headers: { 'If-None-Match': tag } })

    expect(stored.status).toBe(304)
    expect(stored.headers.get('etag')).toBe(tag)
    expect(stored.headers.get('cache-control')).toBe('no-cache')

    expect(stored.headers.get('content-security-policy')).toBe(
      first.headers.get('content-security-policy'),
    )

    expect(stored.headers.get('x-content-type-options')).toBe('nosniff')

    const head = await fetch(address, { method: 'HEAD' })

    expect(head.headers.get('etag')).toBe(tag)
    expect(head.headers.get('cache-control')).toBe('no-cache')
  }
})

test('keeps the page out of the browser cache', async () => {
  const page = await fetch(url)

  expect(page.headers.get('cache-control')).toBe('no-store')
})

test('refuses an outdated If-Match with the headers of an error response', async () => {
  const address = new URL('/main.js', url)
  const outdated = { 'If-Match': '"older"' }

  const response = await fetch(address, { headers: outdated })

  expect(response.status).toBe(412)

  expect(await response.text()).toBe('')

  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('content-security-policy')).toContain("default-src 'none'")
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')

  const foreign = await fetch(address, { headers: { ...outdated, Host: 'example.test' } })

  expect(foreign.status).toBe(403)
})

test('refuses another host before it confirms a stored file', async () => {
  const response = await fetch(new URL('/main.js', url), {
    headers: { Host: 'example.test', 'If-None-Match': '*' },
  })

  expect(response.status).toBe(403)
  expect(response.headers.get('etag')).toBeNull()
  expect(response.headers.get('cache-control')).toBe('no-store')
})

test('reads saved thread history with its unread message and without tool outputs', async () => {
  const result = await Effect.gen(function* () {
    const client = yield* workspaceClient(url)

    const workspace = yield* workspaceStream(url, (live) =>
      live.WatchWorkspace(undefined, {
        headers: { authorization: `Bearer ${Redacted.value(access)}` },
      }),
    ).pipe(Stream.runHead, Effect.map(Option.getOrThrow))

    const previews = yield* client.GetThreadAlertPreviews({
      keys: [{ id, kind: 'Done', sequence: 8 }],
    })

    return {
      workspace,
      previews,
      thread: yield* client.GetThread({ id }),
      session: yield* client.GetThreadSession({ id }),
    }
  }).pipe(Effect.scoped, Effect.runPromise)

  expect(result.workspace).toEqual({
    preview: false,
    threads: [
      {
        id,
        project: '/work/cases',
        projectName: 'cases',
        title: 'Review the dossier',
        provider: 'Codex',
        status: 'Done',
        alert: { kind: 'Done', sequence: 8 },
        lastActivityAt: null,
        lifecycleSequence: 8,
      },
      {
        id: pendingId,
        project: '/work/drafts',
        projectName: 'drafts',
        title: 'Untitled thread',
        provider: 'Codex',
        status: 'Idle',
        alert: null,
        lastActivityAt: null,
        lifecycleSequence: 1,
      },
    ],
  })

  expect(result.previews).toEqual([{ id, kind: 'Done', sequence: 8, text: null }])

  expect(result.session).toEqual({
    id,
    cwd: '/work/cases',
    model: 'gpt-6.2-sol',
    thinking: 'high',
    speed: 'standard',
    imageInput: false,
    sequence: 8,
  })

  expect(result.thread.timeline).toEqual([
    {
      _tag: 'Message',
      sequence: 2,
      role: 'User',
      inputId: InputId.make('first'),
      text: 'Review the dossier\nKeep the saved progress.',
      sentAt: null,
    },
    {
      _tag: 'Work',
      sequence: 4,
      open: false,
      startedAt: null,
      finishedAt: null,
      steps: [
        {
          _tag: 'Tool',
          sequence: 4,
          kind: 'Read',
          name: 'read',
          target: 'dossier.txt',
          status: 'Completed',
          startedAt: null,
          finishedAt: null,
        },
      ],
    },
    {
      _tag: 'Message',
      sequence: 6,
      role: 'Assistant',
      text: 'The dossier is ready.',
      sentAt: null,
    },
    {
      _tag: 'Work',
      sequence: 7,
      open: false,
      startedAt: null,
      finishedAt: null,
      steps: [
        {
          _tag: 'Tool',
          sequence: 7,
          kind: 'Other',
          name: 'Tool call',
          target: '',
          status: 'Interrupted',
          startedAt: null,
          finishedAt: null,
        },
      ],
    },
    {
      _tag: 'Message',
      sequence: 3,
      role: 'User',
      inputId: InputId.make('pending'),
      text: 'This input is still pending.',
      sentAt: null,
      queued: true,
    },
  ])
})

test('reads the same run status when a failed end commits during a detail read', async () => {
  const { raced, settled } = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-run-end-' })
    const filename = join(directory, 'threads.sqlite')

    seedDatabase(filename)

    using writer = new Database(filename)

    writer.run('INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, ?, ?)', [
      pendingId,
      2,
      JSON.stringify({ _tag: 'InputAccepted', inputId: 'never-accepted', runId: 'draft-run' }),
    ])

    const reader = yield* WorkspaceReader.pipe(
      Effect.provide(localWorkspace(filename, yield* makeThreadAuthority)),
    )

    const get = reader.GetThread({ id: pendingId })
    let committed = false

    const raced = yield* get.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          if (
            !committed &&
            statement
              .compile()[0]
              .includes('FROM thread_events WHERE thread_id = ? ORDER BY sequence')
          ) {
            writer.run(
              'INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, ?, ?)',
              [
                pendingId,
                3,
                JSON.stringify({
                  _tag: 'RunEnded',
                  runId: 'draft-run',
                  failure: { reason: 'BillingRestricted', message: 'Usage credits denied' },
                }),
              ],
            )

            committed = true
          }

          return statement
        }),
      ),
    )

    expect(committed).toBe(true)

    return { raced, settled: yield* get }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(raced.runId).toBeUndefined()
  expect(raced.status).toBe(settled.status)
})

test('reads a sent image only through its thread and leaves the saved files unchanged', async () => {
  const damagedId = ThreadId.make('damaged-images')

  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-sent-image-' })
    const database = join(directory, 'threads.sqlite')
    const images = `${database}.attachments`

    const schema = () => {
      using db = new Database(database, { readonly: true })

      return db.query('SELECT type, name, sql FROM sqlite_schema ORDER BY name').all()
    }

    {
      using db = new Database(database, { create: true })

      seedCatalog(db)

      db.run(
        'CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence))',
      )

      db.run('INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, ?, ?)', [
        id,
        1,
        JSON.stringify({
          _tag: 'InputQueued',
          attachments: [imageAttachment],
          mentions: [],
          inputId: 'with-image',
          text: 'Here is the reopen screen.',
          delivery: 'FollowUp',
        }),
      ])

      db.run('INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, ?, ?)', [
        damagedId,
        1,
        JSON.stringify({
          _tag: 'InputQueued',
          attachments: { only: imageAttachment },
          inputId: 'damaged',
          text: 'Here is the reopen screen.',
          delivery: 'FollowUp',
        }),
      ])
    }

    const staging = join(images, '.upload-stale')

    yield* fs.makeDirectory(staging, { recursive: true })

    yield* fs.chmod(images, 0o755)

    yield* fs.utimes(staging, new Date(0), new Date(0))

    yield* fs.writeFile(join(images, imageSha256), imageUpload.bytes)

    const saved = schema()

    const reader = yield* WorkspaceReader.pipe(
      Effect.provide(localWorkspace(database, yield* makeThreadAuthority)),
    )

    return {
      read: yield* reader.GetThreadAttachment({ id, attachmentId: imageAttachment.id }),
      damagedEvent: yield* reader
        .GetThreadAttachment({ id: damagedId, attachmentId: imageAttachment.id })
        .pipe(Effect.flip),
      otherThread: yield* reader
        .GetThreadAttachment({ id: pendingId, attachmentId: imageAttachment.id })
        .pipe(Effect.flip),
      saved,
      after: schema(),
      mode: (yield* fs.stat(images)).mode & 0o777,
      staging: yield* fs.exists(staging),
      sharedParent: yield* fs
        .chmod(directory, 0o777)
        .pipe(
          Effect.andThen(reader.GetThreadAttachment({ id, attachmentId: imageAttachment.id })),
          Effect.flip,
          Effect.ensuring(fs.chmod(directory, 0o700).pipe(Effect.orDie)),
        ),
      redirected: yield* fs
        .rename(images, `${images}.moved`)
        .pipe(
          Effect.andThen(fs.symlink(`${images}.moved`, images)),
          Effect.andThen(reader.GetThreadAttachment({ id, attachmentId: imageAttachment.id })),
          Effect.flip,
        ),
    }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(result.read).toEqual({
    attachment: imageAttachment,
    bytes: new Uint8Array(imageUpload.bytes),
  })

  expect(result.damagedEvent.reason).toBe('Unavailable')
  expect(result.otherThread.reason).toBe('NotFound')
  expect(result.after).toEqual(result.saved)
  expect(result.mode).toBe(0o755)
  expect(result.staging).toBe(true)
  expect(result.sharedParent.reason).toBe('Unavailable')
  expect(result.redirected.reason).toBe('Unavailable')
})

test('lists saved threads before the event table exists', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-catalog-only-' })
    const database = join(directory, 'threads.sqlite')

    {
      using db = new Database(database, { create: true })

      seedCatalog(db)
    }

    const reader = yield* WorkspaceReader.pipe(
      Effect.provide(localWorkspace(database, yield* makeThreadAuthority)),
    )

    return {
      workspace: yield* reader.readWorkspace(),
      thread: yield* reader.GetThread({ id }),
      revision: yield* reader.revision(id),
    }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(result.workspace.threads.map(({ id: threadId, title }) => [threadId, title])).toEqual([
    [id, 'Untitled thread'],
  ])

  expect(result.thread.timeline).toEqual([])

  expect(result.revision).toEqual({
    sequence: 0,
    readSequence: 0,
    cwd: '/work/cases',
    branch: null,
    live: false,
    model: 'gpt-6.2-sol',
    thinking: 'high',
    speed: 'standard',
    account: null,
    archivedAt: null,
    savedTitle: null,
    threadGroup: null,
    projectName: null,
    pinnedAt: null,
    coordinator: null,
    sideAccess: null,
    sideFinishedAt: null,
    quota: undefined,
    memory: { characters: 0, decide: false },
    quotaCheck: undefined,
  })
})
