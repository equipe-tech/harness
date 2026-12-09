import { Option } from 'effect'

const progressLine = /^(?:remote: )?([A-Z][a-z]+(?: [a-z]+)*):\s+(\d{1,3})% \((\d+)\/(\d+)\)/u

const failureLine = /^(?:fatal|error|ERROR): (.+)$/u

const messageLimit = 300

type CloneStep = {
  readonly phase: string
  readonly percent: number
  readonly done: number
  readonly total: number
}

export const splitOutput = (pending: string, chunk: string) => {
  const parts = `${pending}${chunk}`.split(/\r\n|\r|\n/u)

  return { lines: parts.slice(0, -1), pending: parts.at(-1) ?? '' }
}

export const cloneStep = (line: string): Option.Option<CloneStep> => {
  const match = progressLine.exec(line.trim())

  return match === null
    ? Option.none()
    : Option.some({
        phase: match[1] ?? '',
        percent: Math.min(Number(match[2]), 100),
        done: Number(match[3]),
        total: Number(match[4]),
      })
}

const explained = (line: string) =>
  line !== '' && !line.startsWith('Cloning into ') && Option.isNone(cloneStep(line))

export const cloneFailure = (lines: ReadonlyArray<string>) => {
  const trimmed = lines.map((line) => line.trim())

  const reported = trimmed
    .map((line) => failureLine.exec(line)?.[1])
    .findLast((message) => message !== undefined)

  const message = reported ?? trimmed.findLast(explained) ?? 'The clone stopped before it finished.'

  return message.length > messageLimit ? `${message.slice(0, messageLimit - 1)}…` : message
}
