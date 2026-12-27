import {
  appendFileSync,
  lstatSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { Effect, Schema } from 'effect'

const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

const databaseName = Schema.decodeUnknownSync(
  Schema.Literals([
    'commit.sqlite',
    'reply.sqlite',
    'upgrade.sqlite',
    'downgrade.sqlite',
    'threads.sqlite',
  ]),
)

export const crashDatabase = () => {
  const token = Schema.decodeUnknownSync(Schema.String.check(Schema.isUUID(4)))(Bun.argv[2])
  const directory = realpathSync(process.cwd())
  const { uid, mode } = lstatSync(directory)

  if (
    dirname(directory) !== realpathSync(tmpdir()) ||
    uid !== process.getuid?.() ||
    (mode & 0o077) !== 0
  ) {
    throw new Error('Expected a private temporary directory for the crash fixture.')
  }

  const ticket = join(directory, token)
  const database = join(directory, databaseName(readFileSync(ticket, 'utf8')))

  if (!lstatSync(database).isFile()) {
    throw new Error('Expected a regular fixture database.')
  }

  unlinkSync(ticket)

  return database
}

export const reportCrash = (database: string, value: Schema.Json) =>
  appendFileSync(database + '.reports', JSON.stringify(value) + '\n')

export const crashProcess = (fixture: string, database: string, ...args: ReadonlyArray<string>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const directory = dirname(database)
      const token = crypto.randomUUID()

      writeFileSync(join(directory, token), databaseName(basename(database)), { flag: 'wx' })

      return Bun.spawn([process.execPath, '--no-env-file', fixture, token, ...args], {
        cwd: directory,
        stdin: 'ignore',
        stdout: 'inherit',
        stderr: 'inherit',
      })
    }),
    (child) =>
      Effect.promise(async () => {
        const code = await child.exited

        if (child.signalCode !== 'SIGKILL') {
          throw new Error(
            `${fixture} at ${args.at(-1)}: expected SIGKILL, got ${child.signalCode ?? code}`,
          )
        }

        const report = Bun.file(database + '.reports')

        const output = (await report.exists()) ? await report.text() : ''

        return {
          signal: child.signalCode,
          reports: output
            .split('\n')
            .filter(Boolean)
            .map((line) => decodeReport(line)),
        }
      }),
    (child) =>
      Effect.promise(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
        }

        return child.exited
      }),
  )
