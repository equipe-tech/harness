import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Console, Effect, FileSystem, Record } from 'effect'

import { fingerprint, instrument, targets } from './write-runtime/instrument.ts'
import { boundaries, checkBoundary } from './write-runtime/reviewed-sources.ts'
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

  for (const path of Record.keys(boundaries)) {
    const hash = checkBoundary(path, yield* fs.readFileString(join(tree, path)))

    manifest[path] = { source: hash, probe: hash }
  }

  const transpiler = new Bun.Transpiler({ loader: 'ts' })

  for (const path of Record.keys(targets)) {
    const file = join(tree, path)
    const source = yield* fs.readFileString(file)
    const result = instrument(path, source)

    transpiler.transformSync(result)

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
