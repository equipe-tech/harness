import { waitingMessage } from './ci/test-slot.ts'

type CheckResult = {
  readonly label: string
  readonly exitCode: number
  readonly output: string
}

const readShowingWaits = async (stream: ReadableStream<Uint8Array<ArrayBuffer>>) => {
  const decoder = new TextDecoder()
  let output = ''

  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true })

    output += text

    if (text.includes(waitingMessage)) {
      console.log(waitingMessage)
    }
  }

  return output
}

export const runCheck = async (
  label: string,
  command: ReadonlyArray<string>,
  options: {
    readonly env: Readonly<Record<string, string | undefined>>
    readonly cwd?: string
  },
): Promise<CheckResult> => {
  const child = Bun.spawn([...command], {
    ...options,
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [stdout, stderr, exitCode] = await Promise.all([
    readShowingWaits(child.stdout),
    new Response(child.stderr).text(),
    child.exited,
  ])

  return { label, exitCode, output: `${stdout}${stderr}` }
}

export const passed = (results: ReadonlyArray<CheckResult>) =>
  results.every(({ exitCode }) => exitCode === 0)

export const reportChecks = (results: ReadonlyArray<CheckResult>) => {
  for (const { label, exitCode, output } of results) {
    console.log(`${exitCode === 0 ? 'ok  ' : 'FAIL'} ${label}`)

    if (exitCode !== 0 && output.length > 0) {
      console.log(output.trimEnd())
    }
  }

  if (!passed(results)) {
    process.exit(1)
  }
}
