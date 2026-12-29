import type { ThreadId } from '@harness/contracts/ids'

type Prompt = { readonly id: ThreadId; readonly sending: boolean }

export const shownPrompt = <P extends Prompt>(prompts: ReadonlyArray<P>) =>
  prompts.find(({ sending }) => !sending) ?? null

export const withoutPrompt = <P extends Prompt>(prompts: ReadonlyArray<P>, id: ThreadId) =>
  prompts.filter((prompt) => prompt.id !== id)

export const answeredPrompt = <P extends Prompt>(
  prompts: ReadonlyArray<P>,
  answer: P,
): ReadonlyArray<P> => {
  const current = prompts.find(({ id }) => id === answer.id)

  return current?.sending
    ? [...withoutPrompt(prompts, answer.id), answer]
    : prompts.map((prompt) => (prompt === current ? answer : prompt))
}
