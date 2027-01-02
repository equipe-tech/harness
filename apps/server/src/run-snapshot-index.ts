import { dirname, join, resolve } from 'node:path'

import { Clock, Effect, FileSystem, Option, Schema } from 'effect'

import { jsonDigest } from './json-digest.ts'
import { inheritedEnvironment, lastConfigValue, snapshotGit } from './run-snapshot-git.ts'
import type { SnapshotRepository } from './run-snapshot-repository.ts'

const storeName = 'harness-snapshot-indexes'
const idleAfter = 14 * 24 * 60 * 60 * 1000
const keptIndexes = 32
const rememberedFolders = 128

const Meta = Schema.fromJsonString(
  Schema.Struct({
    scope: Schema.String,
    cwd: Schema.String,
    tree: Schema.String,
    fingerprint: Schema.String,
  }),
)

const decodeMeta = Schema.decodeEffect(Meta)
const encodeMeta = Schema.encodeEffect(Meta)

const scopePrefix = (scope: string) => `${jsonDigest(scope).slice(0, 16)}-`

const storeRoot = (common: string) => join(common, storeName)

export const indexLocation = ({ common, cwd }: SnapshotRepository, scope: string) => ({
  scope,
  cwd,
  directory: join(storeRoot(common), `${scopePrefix(scope)}${jsonDigest(cwd).slice(0, 16)}`),
})

export type IndexLocation = ReturnType<typeof indexLocation>

const lastSaved = new Map<string, IndexLocation>()

const fileSignature = Effect.fnUntraced(
  function* (path: string) {
    const fs = yield* FileSystem.FileSystem
    const { mtime, size, ino } = yield* fs.stat(path)
    const at = Option.match(mtime, { onNone: () => '', onSome: (date) => date.getTime() })

    return `${at}:${size}:${Option.getOrElse(ino, () => '')}`
  },
  Effect.orElseSucceed(() => '-'),
)

const globalAttributes = (cwd: string, config: string) => {
  if (lastConfigValue(config, 'core.attributesfile') !== undefined) {
    return snapshotGit(cwd, ['config', '--type=path', '--get', 'core.attributesFile'], {
      allowFailure: true,
    }).pipe(Effect.map(({ stdout }) => stdout.replace(/\n$/u, '')))
  }

  const { HOME: home, XDG_CONFIG_HOME: configHome } = inheritedEnvironment(cwd)
  const directory = configHome || (home && join(home, '.config'))

  return Effect.succeed(directory ? join(directory, 'git', 'attributes') : '')
}

const attributeParents = (prefix: string) => {
  const folders = prefix.split('/').filter(Boolean)

  return folders.map((_, index) => folders.slice(0, index).join('/'))
}

export const indexFingerprint = Effect.fnUntraced(function* ({
  cwd,
  common,
  root,
  prefix,
  config,
}: SnapshotRepository) {
  const attributes = yield* globalAttributes(cwd, config)

  const signatures = yield* Effect.forEach(
    [
      join(common, 'info', 'attributes'),
      attributes === '' ? '' : resolve(root, attributes),
      ...['', ...attributeParents(prefix)].map((folder) => join(root, folder, '.gitattributes')),
    ],
    (path) => (path === '' ? Effect.succeed('-') : fileSignature(path)),
    { concurrency: 16 },
  )

  return [config, ...signatures].join('\0')
})

const readMeta = Effect.fnUntraced(function* (location: IndexLocation) {
  const fs = yield* FileSystem.FileSystem
  const saved = yield* fs.readFileString(join(location.directory, 'meta.json'))

  return { location, meta: yield* decodeMeta(saved) }
})

export const savedIndex = Effect.fnUntraced(function* (
  location: IndexLocation,
  fingerprint: string,
) {
  const recent = lastSaved.get(location.cwd)
  const own = readMeta(location)

  const shared =
    recent !== undefined && dirname(recent.directory) === dirname(location.directory)
      ? readMeta(recent).pipe(Effect.catch(() => own))
      : own

  const { location: source, meta } = yield* shared

  const usable =
    meta.scope === source.scope && meta.cwd === location.cwd && meta.fingerprint === fingerprint

  return usable
    ? { tree: meta.tree, path: join(source.directory, `index.${meta.tree}`) }
    : undefined
})

const removeOlderIndexes = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const root = dirname(directory)
  const now = yield* Clock.currentTimeMillis

  const others = yield* Effect.forEach(
    (yield* fs.readDirectory(root)).map((name) => join(root, name)),
    (path) =>
      fs.stat(path).pipe(
        Effect.map(({ mtime }) => Option.match(mtime, { onNone: () => 0, onSome: Number })),
        Effect.orElseSucceed(() => 0),
        Effect.map((at) => ({ path, at })),
      ),
    { concurrency: 16 },
  )

  const stale = others
    .filter(({ path }) => path !== directory)
    .sort((left, right) => right.at - left.at)
    .filter(({ at }, index) => index >= keptIndexes - 1 || now - at > idleAfter)

  yield* Effect.forEach(
    stale,
    ({ path }) => fs.remove(path, { recursive: true, force: true }).pipe(Effect.ignore),
    { discard: true },
  )
})

const rulesChanged = (location: IndexLocation, fingerprint: string) =>
  readMeta(location).pipe(
    Effect.map(({ meta }) => meta.fingerprint !== fingerprint),
    Effect.orElseSucceed(() => false),
  )

export const saveIndex = Effect.fnUntraced(
  function* (location: IndexLocation, indexFile: string, tree: string, fingerprint: string) {
    const fs = yield* FileSystem.FileSystem
    const { directory, scope, cwd } = location
    const metaFile = join(directory, 'meta.json')
    const pending = `${metaFile}.${crypto.randomUUID()}`
    const name = `index.${tree}`

    yield* fs.makeDirectory(directory, { recursive: true })

    yield* fs.writeFileString(pending, yield* encodeMeta({ scope, cwd, tree, fingerprint }))

    if (yield* rulesChanged(location, fingerprint)) {
      yield* fs.remove(metaFile, { force: true })
    }

    yield* fs.rename(indexFile, join(directory, name))

    yield* fs.rename(pending, metaFile)

    lastSaved.delete(cwd)

    lastSaved.set(cwd, location)

    if (lastSaved.size > rememberedFolders) {
      lastSaved.delete([...lastSaved.keys()][0] ?? '')
    }

    yield* Effect.forEach(
      (yield* fs.readDirectory(directory)).filter(
        (entry) => entry.startsWith('index.') && entry !== name,
      ),
      (entry) => fs.remove(join(directory, entry), { force: true }),
      { discard: true },
    )

    yield* removeOlderIndexes(directory)
  },
  (effect) => Effect.ignore(effect),
)

export const removeScopeIndexes = Effect.fnUntraced(
  function* (common: string, scope: string) {
    const fs = yield* FileSystem.FileSystem
    const root = storeRoot(common)

    yield* Effect.forEach(
      (yield* fs.readDirectory(root)).filter((name) => name.startsWith(scopePrefix(scope))),
      (name) => fs.remove(join(root, name), { recursive: true, force: true }),
      { discard: true },
    )
  },
  (effect) => Effect.ignore(effect),
)
