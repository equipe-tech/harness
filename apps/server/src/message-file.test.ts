import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { platform } from 'node:os'
import { join } from 'node:path'

import { InputId, ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Exit, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import { selection, setup } from './attachments.fixture.ts'
import { git } from './git-checkout.ts'
import { makeMessageFiles } from './message-file.ts'
import { run } from './scenario.test-utils.ts'
import { ThreadOrganization } from './thread-organization.ts'
import { commit } from './worktree-placement.fixture.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const scenario = Effect.gen(function* () {
  const { fs, directory, id, other, rpc, store, threads, worktrees } = yield* setup()

  const reports = yield* fs.makeTempDirectoryScoped({
    directory: platform() === 'win32' ? undefined : '/tmp',
    prefix: 'harness-reports-',
  })

  const canonical = yield* fs.realPath(reports)
  const pdf = join(canonical, 'final report.pdf')
  const encoded = join(canonical, 'final%20report.pdf')
  const html = join(reports, 'relatório.html')
  const reportUrl = `file://${join(reports, 'relat%C3%B3rio.html')}`
  const range = join(reports, 'sample.txt')
  const invalidRange = join(reports, 'invalid.txt')
  const prefix = join(reports, 'short.pdf')
  const script = join(reports, 'script.sh')
  const alias = join(reports, 'alias.txt')
  const text = join(directory, 'source.ts')
  const large = join(directory, 'large.txt')
  const stray = join(worktrees(directory), 'foreign')

  yield* fs.makeDirectory(stray, { recursive: true })

  const foreign = yield* threads.create({
    ...selection,
    project: directory,
    cwd: stray,
    systemPrompt: '',
  })

  yield* Effect.all([
    fs.writeFileString(join(stray, 'source.ts'), 'foreign'),
    fs.writeFileString(text, 'ok'),
    fs.writeFileString(large, ''),
    fs.writeFileString(pdf, '%PDF'),
    fs.writeFileString(encoded, 'not the linked report'),
    fs.writeFileString(html, '<p>'),
    fs.writeFileString(range, 'one'),
    fs.writeFileString(invalidRange, 'no'),
    fs.writeFileString(prefix, 'unmentioned'),
    fs.writeFileString(script, 'exit'),
    fs.writeFileString(join(directory, '.env.local'), 'private'),
    fs.writeFileString(join(directory, 'credentials.json'), '{}'),
    fs.writeFileString(join(directory, 'original.txt'), 'private'),
    fs.writeFile(join(directory, 'photo.png'), new Uint8Array([137, 80, 78, 71])),
    fs.writeFile(join(directory, 'data.bin'), new Uint8Array([255, 0])),
    fs.makeDirectory(join(directory, 'folder.txt')),
  ])

  yield* fs.truncate(large, 11 * 1024 * 1024)

  yield* fs.symlink(reports, join(directory, 'outside'))

  yield* fs.symlink(text, alias)

  yield* fs.link(join(directory, 'original.txt'), join(directory, 'innocent.txt'))

  const item = {
    _tag: 'ItemCompleted',
    runId: RunId.make('run'),
    responseId: ResponseId.make('reply'),
  } as const

  yield* store.append(id, {
    ...item,
    item: {
      _tag: 'AssistantText',
      text: `[PDF](${encoded}) [HTML](${reportUrl} "Report") ${prefix}.bak \`${prefix} extra.pdf\` ${script} ${alias} [lines](${range}#L2-L3) \`${invalidRange}#L2-L3.bak\``,
    },
  })

  const reclaimed = yield* threads.create({
    ...selection,
    project: directory,
    cwd: join(worktrees(directory), 'removed'),
    systemPrompt: '',
  })

  yield* store.append(reclaimed, { ...item, item: { _tag: 'AssistantText', text: pdf } })

  yield* store.appendBatch(other, [
    {
      _tag: 'InputQueued',
      inputId: InputId.make('user'),
      text: pdf,
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
    },
    { ...item, item: { _tag: 'Reasoning', text: pdf } },
  ])

  const read = (path: string, thread = id) => rpc.GetMessageFile({ id: thread, path })

  const rejection = (path: string, thread = id) =>
    read(path, thread).pipe(
      Effect.flip,
      Effect.map((error) => error.reason),
    )

  return {
    source: yield* read('./source.ts'),
    image: yield* read(join(directory, 'photo.png')),
    binary: yield* read('data.bin'),
    pdf: yield* read(pdf),
    afterReclaim: yield* read(pdf, reclaimed),
    html: yield* read(html),
    lines: yield* read(range),
    outside: yield* Effect.all({
      otherThread: rejection(pdf, other),
      ambiguous: rejection(encoded),
      invalidRange: rejection(invalidRange),
      longerName: rejection(prefix),
      script: rejection(script),
      symlink: rejection(alias),
      reveal: rpc.RevealMessageFile({ id: other, path: pdf }).pipe(
        Effect.flip,
        Effect.map((error) => error.reason),
      ),
    }),
    denied: yield* Effect.all({
      missing: rejection(text, ThreadId.make('unknown')),
      worktree: rejection('source.ts', foreign),
      escape: rejection('outside/relatório.html'),
      traversal: rejection('child/../source.ts'),
      invalid: rejection('source.ts\0'),
      directory: rejection('folder.txt'),
      large: rejection(large),
      environment: rejection('.env.local'),
      hardlink: rejection('innocent.txt'),
      credentials: rejection('credentials.json'),
      database: rejection('threads.sqlite'),
    }),
  }
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await run(scenario)
})

test('returns bounded file bytes, basenames and preview types for relative and absolute paths', () => {
  expect(observed.source).toEqual({ name: 'source.ts', mediaType: 'text/plain', base64: 'b2s=' })
  expect(observed.image).toEqual({ name: 'photo.png', mediaType: 'image/png', base64: 'iVBORw==' })

  expect(observed.binary).toEqual({
    name: 'data.bin',
    mediaType: 'application/octet-stream',
    base64: '/wA=',
  })
})

test('allows only exact safe temporary reports in saved assistant text from the requesting thread', () => {
  expect(observed.pdf).toEqual({
    name: 'final report.pdf',
    mediaType: 'application/pdf',
    base64: 'JVBERg==',
  })

  expect(observed.afterReclaim).toEqual({
    name: 'final report.pdf',
    mediaType: 'application/pdf',
    base64: 'JVBERg==',
  })

  expect(observed.html).toEqual({ name: 'relatório.html', mediaType: 'text/html', base64: 'PHA+' })

  expect(observed.lines).toEqual({ name: 'sample.txt', mediaType: 'text/plain', base64: 'b25l' })

  expect(observed.outside).toEqual({
    otherThread: 'NotFound',
    ambiguous: 'NotFound',
    invalidRange: 'NotFound',
    longerName: 'NotFound',
    script: 'NotFound',
    symlink: 'NotFound',
    reveal: 'NotFound',
  })
})

test('denies unknown threads, foreign worktrees, unsafe paths, oversized files and private data', () => {
  expect(observed.denied).toEqual({
    missing: 'NotFound',
    worktree: 'NotFound',
    escape: 'NotFound',
    traversal: 'NotFound',
    invalid: 'NotFound',
    directory: 'NotFound',
    large: 'AttachmentTooLarge',
    environment: 'NotFound',
    hardlink: 'NotFound',
    credentials: 'NotFound',
    database: 'NotFound',
  })
})

test('opens Desktop exports only for a saved reply that covers their creation and last edit', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { fs, directory, database, id, other, waiting, store, threads, worktrees } =
        yield* setup()

      const home = join(worktrees(directory), '.home')
      const folder = join(home, 'Desktop', 'Project')
      const archive = join(folder, 'Q1+Q2 report.zip')
      const image = join(folder, 'print.png')
      const unlisted = join(folder, 'private.pdf')
      const outside = join(home, 'other.pdf')

      yield* fs.makeDirectory(folder, { recursive: true })

      const homeThread = yield* threads.create({ ...selection, cwd: home, systemPrompt: '' })

      yield* Effect.all([
        fs.writeFileString(archive, 'PK'),
        fs.writeFileString(image, 'png'),
        fs.writeFileString(unlisted, 'private'),
        fs.writeFileString(outside, 'outside'),
      ])

      const revealed: Array<string> = []
      const moved = join(home, 'moved')

      const reveal = (path: string) =>
        Effect.gen(function* () {
          yield* fs.rename(folder, moved)

          yield* fs.writeFileString(join(home, 'Q1+Q2 report.zip'), 'replacement')

          yield* fs.symlink(home, folder)

          revealed.push(yield* fs.readFileString(path))

          return Effect.void
        }).pipe(Effect.orDie)

      const files = yield* makeMessageFiles(database, reveal, home).pipe(
        Effect.provide(worktreeReclaimLayer(worktrees)),
        Effect.provideService(ThreadCatalog, threads),
      )

      const reply = {
        _tag: 'ItemCompleted',
        runId: RunId.make('run'),
        responseId: ResponseId.make('reply'),
        item: {
          _tag: 'AssistantText',
          text: `[All](<${folder}/Q1+Q2%20report.zip>) ![Print](${image}) [Other](${outside}) [Partial](${folder}/priv%61te.pdf.bak) [Invalid](${folder}%2fprivate.pdf)`,
        },
      } as const

      yield* Effect.gen(function* () {
        yield* TestClock.setTime(1)

        yield* store.append(id, { _tag: 'RunEnded', runId: RunId.make('first') })

        yield* store.append(homeThread, { _tag: 'RunEnded', runId: RunId.make('first') })

        yield* TestClock.setTime(4_000_000_000_000)

        yield* store.append(id, reply)

        yield* store.append(other, reply)

        yield* store.append(homeThread, reply)

        yield* store.append(waiting, reply)
      }).pipe(Effect.provide(TestClock.layer()))

      using db = new Database(database)

      db.run('UPDATE thread_events SET recorded_at = NULL WHERE thread_id = ? AND sequence = 1', [
        waiting,
      ])

      const denied = (path: string, thread = id) =>
        files.getMessageFile(thread, path).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        )

      const preview = yield* files.getMessageFile(id, image)
      const later = new Date(4_100_000_000_000)

      yield* fs.utimes(image, later, later)

      return {
        preview,
        download: yield* files.getMessageFile(id, archive),
        homeDownload: yield* files.getMessageFile(homeThread, archive),
        homePrivate: yield* denied(outside, homeThread),
        homeUnlisted: yield* denied(unlisted, homeThread),
        preexisting: yield* denied(archive, other),
        undatedStart: yield* denied(archive, waiting),
        edited: yield* denied(image),
        unlisted: yield* denied(unlisted),
        outside: yield* denied(outside),
        reveal: yield* files
          .revealMessageFile(id, archive)
          .pipe(Effect.match({ onFailure: (error) => error.reason, onSuccess: () => 'Revealed' })),
        revealed,
      }
    }),
  )

  const canReveal = platform() === 'darwin'

  expect(result).toEqual({
    preview: { name: 'print.png', mediaType: 'image/png', base64: 'cG5n', canReveal },
    download: { name: 'Q1+Q2 report.zip', mediaType: 'application/zip', base64: 'UEs=', canReveal },
    homeDownload: {
      name: 'Q1+Q2 report.zip',
      mediaType: 'application/zip',
      base64: 'UEs=',
      canReveal,
    },
    homePrivate: 'NotFound',
    homeUnlisted: 'NotFound',
    preexisting: 'NotFound',
    undatedStart: 'NotFound',
    edited: 'NotFound',
    unlisted: 'NotFound',
    outside: 'NotFound',
    reveal: canReveal ? 'Revealed' : 'NotFound',
    revealed: canReveal ? ['PK'] : [],
  })
})

test('preview refuses both message file operations', async () => {
  const id = ThreadId.make('preview')

  const errors = await ThreadOrganization.use((service) =>
    Effect.all([
      service.getMessageFile(id, 'report.pdf').pipe(Effect.flip),
      service.revealMessageFile(id, 'report.pdf').pipe(Effect.flip),
    ]),
  ).pipe(Effect.provide(ThreadOrganization.readOnly), Effect.runPromise)

  expect(errors.map(({ reason }) => reason)).toEqual(['ReadOnly', 'ReadOnly'])
})

test('protects reveal handoff but releases the checkout before waiting for the opener', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, directory, database, threads, worktrees } = yield* setup()
      const cwd = join(worktrees(directory), 'branch')

      yield* git(directory, ['init', '--quiet', '--initial-branch=main'])

      yield* git(directory, [...commit, '--allow-empty', '-m', 'Seed'])

      yield* git(directory, ['worktree', 'add', '--quiet', '-b', 'branch', cwd, 'main'])

      yield* fs.writeFileString(join(cwd, 'file.txt'), 'hello')

      const owner = yield* threads.create({
        ...selection,
        project: directory,
        cwd,
        systemPrompt: '',
      })

      yield* Effect.gen(function* () {
        const reclaim = yield* WorktreeReclaim

        const available = Effect.gen(function* () {
          const probe = yield* Effect.forkChild(reclaim.exclusive(Effect.void), {
            startImmediately: true,
          })

          const result = probe.pollUnsafe()

          yield* Fiber.interrupt(probe)

          return result
        })

        const files = yield* makeMessageFiles(database, () =>
          Effect.gen(function* () {
            expect(yield* available).toBeUndefined()

            return Effect.gen(function* () {
              expect(yield* available).toEqual(Exit.void)
            })
          }),
        )

        yield* files.revealMessageFile(owner, 'file.txt')
      }).pipe(
        Effect.provide(worktreeReclaimLayer(worktrees)),
        Effect.provideService(ThreadCatalog, threads),
      )
    }),
  )
})
