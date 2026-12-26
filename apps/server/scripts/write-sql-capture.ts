import { recordedWorker } from './write-sql/recorded-worker.ts'

const output = process.env.WRITE_SQL_CAPTURE

if (!output) {
  throw new Error('WRITE_SQL_CAPTURE names the file for the writer trace')
}

if (await Bun.file(output).exists()) {
  throw new Error(`${output} already exists`)
}

process.on('exit', () => {
  if (Bun.file(output).size === 0) {
    process.stderr.write(`The benchmark ended without a writer trace in ${output}\n`)

    process.exitCode = 1
  }
})

globalThis.Worker = recordedWorker(output)

await import('./benchmark-agent-loop.ts')
