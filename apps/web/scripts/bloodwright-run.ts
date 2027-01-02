import { runTests } from 'bloodwright-core/runner'

const executablePath = process.env.BLOODWRIGHT_EXECUTABLE

const { failed } = await runTests(process.argv.slice(2), {
  timeout: Number(process.env.BLOODWRIGHT_TIMEOUT),
  workers: Number(process.env.BLOODWRIGHT_WORKERS),
  ...(executablePath === undefined ? { channel: 'chrome' } : { executablePath }),
})

process.exitCode = failed === 0 ? 0 : 1
