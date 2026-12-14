import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assembleDesktopRelease } from './desktop-release.ts'

const releaseDate = '2026-01-02T03:04:05.000Z'
const scratch = () => mkdtempDisposableSync(join(tmpdir(), 'desktop-release-'))

const artifacts = ['arm64', 'x64'].flatMap((arch) => [
  `Harness-macos-${arch}.dmg`,
  `Harness-macos-${arch}.zip`,
  `Harness-macos-${arch}.zip.blockmap`,
  `Harness-linux-${arch}.AppImage`,
  `Harness-linux-${arch}.deb`,
])

const fixture = (root: string) => {
  const input = join(root, 'input')
  const output = join(root, 'output')

  mkdirSync(input)

  for (const name of artifacts) {
    const trailer = name.endsWith('.AppImage') ? [0, 0, 0, 7] : []

    writeFileSync(join(input, name), Buffer.from([0, 255, ...Buffer.from(name), ...trailer]))
  }

  const assemble = (version = '1.2.3') =>
    assembleDesktopRelease([version, input, output], new Date(releaseDate))

  return { input, output, assemble }
}

test('routes each updater to its architecture and the digest of its own download', async () => {
  using root = scratch()
  const { input, output, assemble } = fixture(root.path)

  await assemble()

  const download = (url: string) => {
    const bytes = readFileSync(join(input, url))

    return {
      url,
      size: bytes.length,
      sha512: createHash('sha512').update(bytes).digest('base64'),
      ...(url.endsWith('.AppImage') && { blockMapSize: 7 }),
    }
  }

  const checkFeed = (name: string, primary: string, ...others: ReadonlyArray<string>) => {
    const info = Bun.YAML.parse(readFileSync(join(output, name), 'utf8'))
    const first = download(primary)

    expect(info).toMatchObject({
      version: '1.2.3',
      releaseDate,
      files: [first, ...others.map(download)],
      path: primary,
      sha512: first.sha512,
    })
  }

  checkFeed('latest-mac.yml', 'Harness-macos-x64.zip', 'Harness-macos-arm64.zip')

  checkFeed('latest-linux.yml', 'Harness-linux-x64.AppImage', 'Harness-linux-x64.deb')

  checkFeed('latest-linux-arm64.yml', 'Harness-linux-arm64.AppImage', 'Harness-linux-arm64.deb')
})

test('stages unchanged downloads and checksums every public file except SHA256SUMS', async () => {
  using root = scratch()
  const { input, output, assemble } = fixture(root.path)

  await assemble()

  for (const name of artifacts) {
    expect(readFileSync(join(output, name))).toEqual(readFileSync(join(input, name)))
  }

  const files = readdirSync(output).filter((name) => name !== 'SHA256SUMS')

  expect(files.sort()).toEqual(
    [...artifacts, 'latest-mac.yml', 'latest-linux.yml', 'latest-linux-arm64.yml'].sort(),
  )

  const sums = readFileSync(join(output, 'SHA256SUMS'), 'utf8')

  expect(sums.trimEnd().split('\n')).toEqual(
    files.map((name) => {
      const hash = createHash('sha256')
        .update(readFileSync(join(output, name)))
        .digest('hex')

      return `${hash}  ${name}`
    }),
  )
})

test.each(['v1.2.3', '1.2', '1.02.3', '1.2.3-rc.1', '1.2.3+build'])(
  'rejects %s before creating a stable release',
  async (version) => {
    using root = scratch()
    const { output, assemble } = fixture(root.path)

    await expect(assemble(version)).rejects.toMatchObject({ _tag: 'SchemaError' })

    expect(existsSync(output)).toBe(false)
  },
)

test.each([
  {
    asset: 'Harness-macos-arm64.zip.blockmap',
    reason: 'missing',
    change: (path: string) => rmSync(path),
  },
  {
    asset: 'Harness-linux-x64.deb',
    reason: 'empty',
    change: (path: string) => writeFileSync(path, ''),
  },
  {
    asset: 'Harness-linux-arm64.AppImage',
    reason: 'invalid block map',
    change: (path: string) => writeFileSync(path, 'truncated'),
  },
  {
    asset: 'Harness-windows-x64.exe',
    reason: 'unexpected',
    change: (path: string) => writeFileSync(path, 'stale'),
  },
  {
    asset: 'Harness-macos-arm64.dmg',
    reason: 'not a regular file',
    change: (path: string) => {
      rmSync(path)

      mkdirSync(path)
    },
  },
])('refuses $reason input: $asset', async ({ asset, reason, change }) => {
  using root = scratch()
  const { input, output, assemble } = fixture(root.path)

  change(join(input, asset))

  await expect(assemble()).rejects.toMatchObject({ _tag: 'InvalidAsset', asset, reason })

  expect(existsSync(output)).toBe(false)
})

test('never merges with or removes an existing release directory', async () => {
  using root = scratch()
  const { output, assemble } = fixture(root.path)

  mkdirSync(output)

  writeFileSync(join(output, 'latest.yml'), 'previous')

  await expect(assemble()).rejects.toMatchObject({ code: 'EEXIST' })

  expect(readFileSync(join(output, 'latest.yml'), 'utf8')).toBe('previous')
  expect(readdirSync(output)).toEqual(['latest.yml'])
})
