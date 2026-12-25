import { delimiter, dirname, isAbsolute, join } from 'node:path'

import { ToolFailure } from '@harness/agent-loop/tool-registry'
import { Effect, FileSystem } from 'effect'

declare const HARNESS_RIPGREP_CHECKSUM: string

const checksums = new Map(
  Object.entries({
    'darwin-arm64': '6ef40346bf31fcce79d9614c7745c198542925a0c7d4911e1ffe794c53392ac1',
    'darwin-x64': 'f999495980a5e6f1e7d26461ef5768b4013a62df610ed7d77a8b2de247a5b228',
    'linux-arm64': 'e152ea689d6e8420357e592f0d8253b96476c164118ca3e6e13074fa1705ddda',
    'linux-x64': '193906679498de4d939345b937fa24e0e69a03c244bd70c859f5e41232713f21',
  }),
)

const unreadableBinary = () =>
  new ToolFailure({ message: 'Cannot read bundled ripgrep. Reinstall dependencies.' })

const verifyRipgrepBinary = Effect.fnUntraced(function* (path: string, checksum: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.stat(path).pipe(Effect.mapError(unreadableBinary))

  if (info.type !== 'File') {
    return yield* unreadableBinary()
  }

  const bytes = yield* fs.readFile(path).pipe(Effect.mapError(unreadableBinary))

  if (new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !== checksum) {
    return yield* new ToolFailure({
      message: 'Bundled ripgrep checksum mismatch. Reinstall dependencies.',
    })
  }

  return { path, bytes }
})

export const verifiedRipgrep = Effect.gen(function* () {
  const platform = `${process.platform}-${process.arch}`

  const checksum =
    typeof HARNESS_RIPGREP_CHECKSUM === 'string'
      ? HARNESS_RIPGREP_CHECKSUM
      : checksums.get(platform)

  if (checksum === undefined) {
    return yield* new ToolFailure({ message: `Bundled ripgrep does not support ${platform}.` })
  }

  if (Bun.isStandaloneExecutable) {
    return yield* verifyRipgrepBinary(join(dirname(process.execPath), 'runtime', 'rg'), checksum)
  }

  const { rgPath } = yield* Effect.tryPromise({
    try: () => import('@vscode/ripgrep'),
    catch: () =>
      new ToolFailure({
        message: `Bundled ripgrep is missing for ${platform}. Install dependencies with optional packages enabled.`,
      }),
  })

  return yield* verifyRipgrepBinary(rgPath, checksum)
})

export const readVerifiedRipgrepPath = Effect.map(verifiedRipgrep, ({ path }) => path)

export const stageCommandRipgrep = Effect.gen(function* () {
  const { bytes } = yield* verifiedRipgrep
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-rg-' })

  if (!isAbsolute(directory) || directory.includes(delimiter)) {
    return yield* new ToolFailure({ message: 'Cannot put the ripgrep directory on PATH.' })
  }

  yield* fs.writeFile(join(directory, 'rg'), bytes, { flag: 'wx', mode: 0o700 })

  return directory
})

export const commandRipgrepDirectory = Effect.suspend(() => {
  if (typeof HARNESS_RIPGREP_CHECKSUM === 'string') {
    return Effect.map(readVerifiedRipgrepPath, (path) => join(dirname(path), 'search'))
  }

  return Bun.isStandaloneExecutable
    ? stageCommandRipgrep
    : Effect.map(readVerifiedRipgrepPath, dirname)
})
