import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Option, Schema } from 'effect'

const InstallRecord = Schema.fromJsonString(
  Schema.Struct({ from: Schema.String, target: Schema.String }),
)

const decodeRecord = Schema.decodeUnknownOption(InstallRecord)
const encodeRecord = Schema.encodeSync(InstallRecord)

export const notAppliedVersion = (text: string, current: string) =>
  Option.match(decodeRecord(text), {
    onNone: () => null,
    onSome: ({ from, target }) => (from === current && target !== current ? target : null),
  })

const readRecord = (path: string) => {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return ''
    }

    throw error
  }
}

export const installRecord = (directory: string, current: string) => {
  const path = join(directory, 'update-install.json')
  const clear = () => rmSync(path, { force: true })

  return {
    takeNotApplied: () => {
      const text = readRecord(path)

      clear()

      return notAppliedVersion(text, current)
    },
    record: (target: string) =>
      writeFileSync(path, encodeRecord({ from: current, target }), { mode: 0o600 }),
    clear,
  }
}
