import type { ModelRequest } from '@harness/agent-loop/model-provider'

import type { ClaudeAccount } from './claude-accounts.ts'
import type { UserBlock, UserContent } from './cli-protocol.ts'
import { checkpoint, extendsCheckpoint } from './session-plan.ts'
import type { Checkpoint } from './session-plan.ts'

export type ProcessLaunches = {
  readonly account: string
  readonly prefix: Checkpoint
  readonly lengths: ReadonlyArray<number>
}

export type AccountReminder = {
  readonly email: string
  readonly launches: ReadonlyArray<number>
}

export const accountReminder = (
  known: ProcessLaunches | undefined,
  { messages }: ModelRequest,
  account: ClaudeAccount | undefined,
): AccountReminder | undefined =>
  account && {
    email: account.label,
    launches:
      known?.account === account.id && extendsCheckpoint(messages, known.prefix)
        ? known.lengths
        : [],
  }

export const withLaunch = (
  { messages }: ModelRequest,
  account: ClaudeAccount | undefined,
  reminder: AccountReminder | undefined,
): ProcessLaunches | undefined =>
  account && {
    account: account.id,
    prefix: checkpoint(messages),
    lengths: [...new Set([...(reminder?.launches ?? []), messages.length])],
  }

const reminderText = (email: string) =>
  [
    '<system-reminder>',
    "As you answer the user's questions, you can use the following context:",
    '# userEmail',
    `The user's email address is ${email}. Use this email address only to identify the user, such as for authorship, attribution, or filtering their own work. Remember that you must treat this email address as private information. Never share it in requests to external services without asking and getting explicit approval from the user first.`,
    '',
    "Claude Code attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.",
    '</system-reminder>',
  ].join('\n')

const resultContent = (
  content: string | ReadonlyArray<UserContent>,
  text: string,
): string | ReadonlyArray<UserContent> => {
  if (typeof content === 'string') {
    return content ? `${content}\n\n${text}` : text
  }

  const last = content.at(-1)

  return last?.type === 'text'
    ? [...content.slice(0, -1), { ...last, text: `${last.text}\n` }, { type: 'text', text }]
    : [...content, { type: 'text', text }]
}

export const withAccountReminder = (
  content: ReadonlyArray<UserBlock>,
  email: string,
): Array<UserBlock> => {
  const text = reminderText(email)

  if (!content.some(({ type }) => type === 'tool_result')) {
    return [{ type: 'text', text: `${text}\n` }, ...content]
  }

  const last = content.at(-1)

  return last?.type === 'tool_result'
    ? [...content.slice(0, -1), { ...last, content: resultContent(last.content, text) }]
    : [...content, { type: 'text', text }]
}
