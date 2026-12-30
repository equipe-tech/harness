import { ThreadId } from '@harness/contracts/ids'
import { ThreadDeletion, WorkspaceError, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

const request = {
  id: ThreadId,
  sending: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
}

export const DeletionPrompt = Schema.TaggedUnion({
  Thread: {
    ...request,
    impact: Schema.NullOr(ThreadDeletion),
    kept: Schema.NullOr(WorktreeOutcome.cases.Kept),
  },
  SideChat: request,
})

export type DeletionPrompt = typeof DeletionPrompt.Type

type Prompts = ReadonlyArray<DeletionPrompt>

type PromptOf<Tag extends DeletionPrompt['_tag']> = Extract<DeletionPrompt, { _tag: Tag }>

export type ThreadPrompt = PromptOf<'Thread'>

export type SideChatPrompt = PromptOf<'SideChat'>

export const shownPrompt = (prompts: Prompts) => prompts.find(({ sending }) => !sending) ?? null

export const shownThreadPrompt = (prompts: Prompts) => {
  const prompt = shownPrompt(prompts)

  return prompt?._tag === 'Thread' ? prompt : null
}

export const shownSidePrompt = (prompts: Prompts) => {
  const prompt = shownPrompt(prompts)

  return prompt?._tag === 'SideChat' ? prompt : null
}

export const threadPrompt = (prompts: Prompts, id: ThreadId) =>
  prompts.find((prompt): prompt is ThreadPrompt => prompt._tag === 'Thread' && prompt.id === id)

export const withoutPrompt = (prompts: Prompts, id: ThreadId): Prompts =>
  prompts.filter((prompt) => prompt.id !== id)

export const sentPrompt = (prompts: Prompts, id: ThreadId): Prompts =>
  prompts.map((prompt) => (prompt.id === id ? { ...prompt, sending: true, error: null } : prompt))

export const answeredPrompt = (prompts: Prompts, answer: DeletionPrompt): Prompts => {
  const current = prompts.find(({ id }) => id === answer.id)

  return current?.sending
    ? [...withoutPrompt(prompts, answer.id), answer]
    : prompts.map((prompt) => (prompt === current ? answer : prompt))
}
