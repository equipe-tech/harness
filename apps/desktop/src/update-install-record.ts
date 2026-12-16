import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Effect, Option, Schema } from 'effect'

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

const attempt = <A>(action: () => A, fallback: A) => {
  try {
    return action()
  } catch (error) {
    Effect.runSync(Effect.logWarning('Could not update the desktop install record', error))

    return fallback
  }
}

export const installRecord = (directory: string, current: string) => {
  const path = join(directory, 'update-install.json')
  const clear = () => attempt(() => rmSync(path, { force: true }), undefined)

  return {
    takeNotApplied: () => {
      const text = attempt(() => readRecord(path), '')

      clear()

      return notAppliedVersion(text, current)
    },
    record: (target: string) =>
      writeFileSync(path, encodeRecord({ from: current, target }), { mode: 0o600 }),
    clear,
  }
}
