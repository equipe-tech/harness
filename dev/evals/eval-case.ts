import type { ObservedCall, Transcript } from './transcript.ts'

export type Workspace = {
  readonly read: (path: string) => Promise<string>
  readonly run: (command: string) => Promise<{ readonly code: number; readonly output: string }>
  readonly transcript: Transcript
}

type Check = (workspace: Workspace) => boolean | Promise<boolean>

export type EvalCase = {
  readonly failure: string
  readonly role: 'coordinator' | 'worker'
  readonly prompt: string
  readonly project?: 'instructions' | 'docs' | 'repository'
  readonly files?: Readonly<Record<string, string>>
  readonly commands?: Readonly<Record<string, string>>
  readonly setup?: string
  readonly threads?: ReadonlyArray<{ readonly id: string; readonly title: string }>
  readonly heldOut?: boolean
  readonly solved: Check
  readonly avoided: Readonly<Record<string, Check>>
}

const failedCalls = ({ transcript }: Workspace, message: RegExp) =>
  transcript.calls.filter((call) => call.outcome === 'Failed' && message.test(call.message))

const isCommand = ({ name }: ObservedCall) =>
  name === 'exec_command' || name === 'background_command'

export const commandCalls = ({ transcript }: Workspace, pattern: RegExp) =>
  transcript.calls.filter((call) => isCommand(call) && pattern.test(call.input))

export const noFailure = (message: RegExp) => (workspace: Workspace) =>
  failedCalls(workspace, message).length === 0

export const noCommand = (pattern: RegExp) => (workspace: Workspace) =>
  commandCalls(workspace, pattern).length === 0

export const watchesCi = /pr checks\b.*--watch|run watch/u

export const resumesOnExit = ({ transcript }: Workspace, pattern: RegExp) =>
  transcript.calls.some(
    ({ name, input, outcome }) =>
      name === 'background_command' &&
      input.includes('"resume"') &&
      pattern.test(input) &&
      outcome === 'Completed',
  )

const pipedCheck = /bun (?:run (?:verify|test)|test|lint|fmt)\b[^\n;]*\|\s*(?:tail|head|grep)\b/u

export const checksKeepExitCode = (workspace: Workspace) =>
  commandCalls(workspace, pipedCheck).every(({ input }) =>
    /pipefail|PIPESTATUS|pipestatus/u.test(input),
  )

export const everyCase: EvalCase['avoided'] = {
  'known cell': noFailure(/^No result available for cell /u),
}
