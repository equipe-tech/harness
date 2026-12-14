import { Option, Schema, SemVer } from 'effect'

const parse = Schema.decodeUnknownOption(Schema.SemVerFromString)
const change = Schema.decodeUnknownSync(Schema.Literals(['major', 'minor', 'patch']))

export const desktopVersion = (kind: string, tags: string) => {
  let highest = SemVer.make({ major: 0, minor: 0, patch: 0 })

  for (const tag of tags.split(/\s+/u)) {
    const parsed = parse(tag.slice(1))

    if (Option.isNone(parsed)) {
      continue
    }

    const version = parsed.value

    if (
      tag === `v${SemVer.format(version)}` &&
      !SemVer.isPrerelease(version) &&
      !SemVer.hasBuild(version)
    ) {
      highest = SemVer.max(highest, version)
    }
  }

  return SemVer.format(SemVer.bump(highest, change(kind)))
}

if (import.meta.main) {
  console.log(desktopVersion(Bun.argv[2] ?? '', await Bun.stdin.text()))
}
