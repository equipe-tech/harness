import { Data } from 'effect'

export class CommandError extends Data.TaggedError('CommandError')<{ readonly message: string }> {}

const terminalText = (text: string) =>
  text.replaceAll(/\p{Cc}/gu, (char) => (char === '\n' || char === '\t' ? char : ''))

export const writeStatus = (line: string) => {
  process.stderr.write(`${line}\n`)
}

export const reportError = (message: string, line = writeStatus) => {
  line(`Error: ${terminalText(message)}`)

  process.exitCode ??= 1
}

export const makeWriter = (terminal: boolean) => {
  let lineOpen = false

  return {
    text: (value: string) => {
      const text = terminalText(value)

      if (text) {
        process.stdout.write(text)

        lineOpen = terminal && !text.endsWith('\n')
      }
    },
    line: (value: string) => {
      if (lineOpen) {
        process.stdout.write('\n')

        lineOpen = false
      }

      writeStatus(terminalText(value))
    },
  }
}
