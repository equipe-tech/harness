import { recordedWorker } from './write-sql/recorded-worker.ts'

const output = process.env.WRITE_SQL_CAPTURE

if (!output) {
  throw new Error('WRITE_SQL_CAPTURE names the file for the writer trace')
}

if (await Bun.file(output).exists()) {
  throw new Error(`${output} already exists`)
}

if (!Bun.argv.slice(2).includes('--turns')) {
  throw new Error('Pass --turns to verify the complete workload before publishing a trace')
}

const Recorded = recordedWorker(output)

process.on('exit', () => {
  if (!Recorded.published) {
    process.stderr.write(`The benchmark ended without a writer trace in ${output}\n`)

    process.exitCode = 1
  }
})

globalThis.Worker = Recorded

await import('./benchmark-agent-loop.ts')
