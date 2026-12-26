import { appendFileSync } from 'node:fs'

import { Effect, Schema } from 'effect'

const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

export const reportCrash = (database: string, value: Schema.Json) =>
  appendFileSync(database + '.reports', JSON.stringify(value) + '\n')

export const crashProcess = (fixture: string, database: string, ...args: ReadonlyArray<string>) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      Bun.spawn([process.execPath, '--no-env-file', fixture, database, ...args], {
        stdin: 'ignore',
        stdout: 'inherit',
        stderr: 'inherit',
      }),
    ),
    (child) =>
      Effect.promise(async () => {
        await child.exited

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
