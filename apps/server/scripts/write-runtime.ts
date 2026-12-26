import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Console, Effect, FileSystem, Record } from 'effect'

import { fingerprint, instrument, targets } from './write-runtime/instrument.ts'
import { sourceDigest, verifiedSource } from './write-runtime/source-snapshot.ts'

const root = resolve(import.meta.dir, '../../..')

const inputs = [
  'apps',
  'packages',
  'bun.lock',
  'bunfig.toml',
  'package.json',
  'tsconfig.json',
  'tsconfig.base.json',
]

const boundaries = {
  'packages/agent-loop/src/queued-database-append.ts':
    'c5cf7627d305c21b6d1abc24430f44e5af1cdacd26ba6ab3633176fc148f92d2',
  'packages/agent-loop/src/database-protocol.ts':
    'e2e52b0fe93bab19f83277ff9db8ec76e194fc27077ea9aa9e32da034acad4bc',
  'packages/agent-loop/src/database-statements.ts':
    '960f5370e7aebb60c7a3cb14d7d6794ac321fd4c439544d64e69968e4579052c',
  'packages/agent-loop/src/thread-database.ts':
    '54b54558de14b2b055e68148502c0d977811c8a7179680745d5443f1d5df6d2c',
  'packages/agent-loop/src/model-context.ts':
    'a77645ac283a2520b5427761fce78e3e60efd40c2baf0c41632d7094b7a7a64a',
  'packages/agent-loop/src/cell-worker-pool.ts':
    '9e10d676f70cd84367615b9fb70fc34d22259d2cb9740ddeedaf4b556589e322',
  'packages/agent-loop/src/cell-worker.ts':
    '21605893f4959928b2f58058a34759ec443ec3ca25c0de9378cbb1e7d4f7aef3',
  'packages/agent-loop/src/cell-vm.ts':
    '41873f9b85e8ddbb107627fef487f6e1c3c0e4be5c04f4b57cbc6b86c215bd90',
  'apps/server/scripts/agent-loop-options.ts':
    '3f5b6d32573403a5fb02b904cbe0d652644b3a0a647d13b5f60470e49f506d64',
  'apps/server/scripts/agent-loop-runtime.ts':
    'bdfbdf28dd092b346b7a3a29925cac3bc475705b657ad3c9bcec78ff4c091781',
  'apps/server/scripts/agent-loop-counter.ts':
    '0d7fa5b9ca9c8bc6614a3717f479be5d6a87bab9a09121a89c0c5c324aca5217',
  'apps/server/scripts/agent-loop-database.ts':
    '5d6f61ea2af3e3597bd6ddaf22880d86aa6b0e75365477a50f2545a48c4439b4',
}

const probes = [
  import.meta.resolve('./write-runtime/host-probe.ts'),
  import.meta.resolve('./write-runtime/worker-probe.ts'),
  import.meta.resolve('./write-runtime/pool-probe.ts'),
  import.meta.resolve('./write-runtime/turn-probe.ts'),
].map((url) => `apps/server/scripts/write-runtime/${basename(url)}`)

const destination = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const parent = yield* fs.realPath(dirname(directory))
  const path = join(parent, basename(directory))
  const source = yield* fs.realPath(root)

  if (path === source || path.startsWith(source + sep)) {
    throw new Error('Stage outside the checkout')
  }

  yield* fs.makeDirectory(path, { mode: 0o700 })

  return path
})

const snapshot = Effect.gen(function* () {
  const head = yield* Effect.promise(() => Bun.$`git rev-parse HEAD`.cwd(root).quiet())
  const commit = head.text().trim()

  const tracked = yield* Effect.promise(() => Bun.$`git ls-files -z -- ${inputs}`.cwd(root).quiet())

  const changes = yield* Effect.promise(() =>
    Bun.$`git diff --no-ext-diff --name-only -z ${commit} -- ${inputs}`.cwd(root).quiet(),
  )

  const changed = changes.text().split('\0').filter(Boolean)
  const paths = new Set([...tracked.text().split('\0').filter(Boolean), ...probes])
  const files = [...paths].toSorted()
  const digest = yield* sourceDigest(root, files)

  return { files, commit, changed, digest }
})

const copyWorkspace = Effect.fnUntraced(function* (tree: string) {
  const fs = yield* FileSystem.FileSystem
  const before = yield* snapshot
  const { files } = before

  yield* Effect.forEach(
    new Set(files.map(dirname)),
    (path) => fs.makeDirectory(join(tree, path), { recursive: true }),
    { concurrency: 8, discard: true },
  )

  yield* Effect.forEach(files, (path) => fs.copyFile(join(root, path), join(tree, path)), {
    concurrency: 16,
    discard: true,
  })

  const copied = yield* sourceDigest(tree, files)

  return verifiedSource(before, copied, yield* snapshot)
})

const patch = Effect.fnUntraced(function* (tree: string) {
  const fs = yield* FileSystem.FileSystem
  const manifest: Record<string, { source?: string; probe: string }> = {}

  for (const [path, expected] of Object.entries(boundaries)) {
    const hash = fingerprint(yield* fs.readFileString(join(tree, path)))

    if (hash !== expected) {
      throw new Error(`Unreviewed source: ${path}`)
    }

    manifest[path] = { source: hash, probe: hash }
  }

  for (const path of Record.keys(targets)) {
    const file = join(tree, path)
    const source = yield* fs.readFileString(file)
    const result = instrument(path, source)

    yield* fs.writeFileString(file, result)

    manifest[path] = { source: fingerprint(source), probe: fingerprint(result) }
  }

  const directory = 'packages/agent-loop/src/write-runtime'

  yield* fs.makeDirectory(join(tree, directory))

  for (const source of probes) {
    const path = join(directory, basename(source))
    const body = yield* fs.readFileString(join(tree, source))

    yield* fs.writeFileString(join(tree, path), body, { flag: 'wx' })

    manifest[path] = { probe: fingerprint(body) }
  }

  return manifest
})

const stage = Effect.gen(function* () {
  const [directory] = Bun.argv.slice(2)

  if (!directory || !isAbsolute(directory) || Bun.argv.length !== 3) {
    throw new Error('Usage: bun apps/server/scripts/write-runtime.ts /absolute/new-directory')
  }

  const fs = yield* FileSystem.FileSystem
  const tree = yield* destination(resolve(directory))

  const identity = yield* copyWorkspace(tree)
  const files = yield* patch(tree)

  yield* Effect.promise(() =>
    Bun.$`${process.execPath} install --frozen-lockfile --ignore-scripts`.cwd(tree).quiet(),
  )

  const manifest = { ...identity, bun: Bun.version, files }

  const path = join(tree, 'write-runtime.json')

  yield* fs.writeFileString(path, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })

  yield* Console.log(path)
})

await stage.pipe(Effect.provide(BunFileSystem.layer), Effect.runPromise)
