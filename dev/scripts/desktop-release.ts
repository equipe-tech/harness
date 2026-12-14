import { copyFileSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Data, Schema, SemVer } from 'effect'

const stableVersion = Schema.SemVerFromString.check(
  Schema.makeFilter((version) =>
    SemVer.isPrerelease(version) || SemVer.hasBuild(version)
      ? 'Expected a stable X.Y.Z version'
      : true,
  ),
)

const parseArguments = Schema.decodeUnknownSync(
  Schema.Tuple([stableVersion, Schema.NonEmptyString, Schema.NonEmptyString]),
)

const feeds = {
  'latest-mac.yml': ['Harness-macos-x64.zip', 'Harness-macos-arm64.zip'],
  'latest-linux.yml': ['Harness-linux-x64.AppImage', 'Harness-linux-x64.deb'],
  'latest-linux-arm64.yml': ['Harness-linux-arm64.AppImage', 'Harness-linux-arm64.deb'],
} as const

const updates = Object.values(feeds).flat()

const downloads = [
  'Harness-macos-x64.dmg',
  'Harness-macos-arm64.dmg',
  ...feeds['latest-mac.yml'].map((name) => `${name}.blockmap`),
]

class InvalidAsset extends Data.TaggedError('InvalidAsset')<{
  readonly asset: string
  readonly reason: 'unexpected' | 'missing' | 'not a regular file' | 'empty' | 'invalid block map'
}> {
  override get message() {
    return `Invalid desktop release asset: ${this.asset} (${this.reason})`
  }
}

const checkArtifacts = (input: string) => {
  const expected = new Set([...updates, ...downloads])

  for (const asset of readdirSync(input)) {
    if (!expected.delete(asset)) {
      throw new InvalidAsset({ asset, reason: 'unexpected' })
    }

    const stat = lstatSync(join(input, asset))

    if (!stat.isFile()) {
      throw new InvalidAsset({ asset, reason: 'not a regular file' })
    }

    if (stat.size === 0) {
      throw new InvalidAsset({ asset, reason: 'empty' })
    }
  }

  const [missing] = expected

  if (missing !== undefined) {
    throw new InvalidAsset({ asset: missing, reason: 'missing' })
  }
}

const stageRelease = async (
  input: string,
  output: string,
  version: string,
  releaseDate: string,
) => {
  const checksums = new Map<string, string>()

  const stage = async (url: string) => {
    const target = join(output, url)

    copyFileSync(join(input, url), target)

    const sha256 = new Bun.CryptoHasher('sha256')
    const sha512 = new Bun.CryptoHasher('sha512')
    let size = 0

    for await (const chunk of Bun.file(target).stream()) {
      sha256.update(chunk)

      sha512.update(chunk)

      size += chunk.byteLength
    }

    checksums.set(url, sha256.digest('hex'))

    const info = { url, size, sha512: sha512.digest('base64') }

    if (!url.endsWith('.AppImage')) {
      return info
    }

    const trailer = await Bun.file(target)
      .slice(Math.max(0, size - 4))
      .arrayBuffer()

    const blockMapSize = trailer.byteLength === 4 ? new DataView(trailer).getUint32(0) : 0

    if (blockMapSize === 0 || blockMapSize >= size - 4) {
      throw new InvalidAsset({ asset: url, reason: 'invalid block map' })
    }

    return { ...info, blockMapSize }
  }

  for (const [channel, [first, ...others]] of Object.entries(feeds)) {
    const primary = await stage(first)

    const files = [primary]

    for (const name of others) {
      files.push(await stage(name))
    }

    const info = { version, releaseDate, files, path: primary.url, sha512: primary.sha512 }
    const metadata = `${JSON.stringify(info, null, 2)}\n`

    writeFileSync(join(output, channel), metadata)

    checksums.set(channel, new Bun.CryptoHasher('sha256').update(metadata).digest('hex'))
  }

  for (const name of downloads) {
    await stage(name)
  }

  const lines = [...checksums.keys()].sort().map((name) => `${checksums.get(name)}  ${name}\n`)

  writeFileSync(join(output, 'SHA256SUMS'), lines.join(''))
}

export const assembleDesktopRelease = async (
  args: ReadonlyArray<string>,
  date: Date,
): Promise<void> => {
  const [version, input, output] = parseArguments(args)

  checkArtifacts(input)

  mkdirSync(output)

  try {
    await stageRelease(input, output, SemVer.format(version), date.toISOString())
  } catch (error) {
    rmSync(output, { recursive: true, force: true })

    throw error
  }
}

if (import.meta.main) {
  await assembleDesktopRelease(Bun.argv.slice(2), new Date())
}
