import { GitHubRemote } from '@harness/contracts/github-links'
import { EnvironmentId, InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { CreateThread, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'

export const ProjectDraft = Schema.Struct({
  environmentId: EnvironmentId,
  project: CreateThread.fields.project,
  remoteProject: GitHubRemote,
  model: CreateThread.fields.model,
  thinking: CreateThread.fields.thinking,
  speed: CreateThread.fields.speed,
  text: CreateThread.fields.text.check(Schema.isPattern(/\S/u)),
})

type Draft = typeof ProjectDraft.Type

type Intent = { readonly inputId: InputId; readonly draft: Draft }

export const invalidProjectInput = () => new WorkspaceError({ reason: 'InvalidInput' })

const decode = Schema.decodeUnknownEffect(ProjectDraft, { onExcessProperty: 'error' })
const isNonce = Schema.is(Schema.String.check(Schema.isUUID(4)))

const payload = ({ project, remoteProject, model, thinking, speed, text }: Draft) =>
  ({
    project,
    remoteProject: { owner: remoteProject.owner, name: remoteProject.name },
    model,
    thinking,
    speed,
    text,
    background: true,
    checkout: {
      _tag: 'NewWorktree',
      base: 'next',
      fromRemote: true,
      source: { remote: 'origin', branch: 'next' },
    },
  }) as const

const boundInput = (draft: Draft, nonce: string) => {
  const contents = JSON.stringify([nonce, draft.environmentId, payload(draft)])
  const digest = new Bun.CryptoHasher('sha256').update(contents).digest('base64url')

  return InputId.make(`${nonce}.${digest}`)
}

export const projectIntent = Effect.fnUntraced(function* (input: Draft) {
  const draft = yield* decode(input).pipe(Effect.mapError(invalidProjectInput))
  const inputId = boundInput(draft, crypto.randomUUID())

  Object.freeze(draft.remoteProject)

  return Object.freeze({ inputId, draft: Object.freeze(draft) })
})

export const projectRequest = Effect.fnUntraced(function* ({ draft: input, inputId }: Intent) {
  const draft = yield* decode(input).pipe(Effect.mapError(invalidProjectInput))
  const [nonce] = inputId.split('.', 1)

  if (!isNonce(nonce) || inputId !== boundInput(draft, nonce)) {
    return yield* invalidProjectInput()
  }

  return { environmentId: draft.environmentId, request: { ...payload(draft), inputId } }
})

const sameRequest = Schema.toEquivalence(CreateThread)

const accepted = (thread: ThreadDetail, request: CreateThread) =>
  thread.timeline.some(
    (entry) =>
      entry._tag === 'Message' &&
      entry.role === 'User' &&
      !entry.queued &&
      entry.inputId === request.inputId &&
      entry.text === request.text &&
      !entry.attachments?.length &&
      !entry.mentions?.length,
  )

export const projectState = (
  { environmentId, request }: Effect.Success<ReturnType<typeof projectRequest>>,
  threadId: ThreadId,
  thread: ThreadDetail,
) => {
  const key = { environmentId, inputId: request.inputId, threadId }
  const unknown = { ...key, acceptance: 'Unknown' } as const

  if (thread.id !== threadId) {
    return unknown
  }

  const { startup, status, sequence, branch, cwd } = thread

  if (startup) {
    if (thread.project !== request.project || !sameRequest(startup.request, request)) {
      return unknown
    }

    return startup.failure
      ? { ...key, acceptance: 'Failed' as const, status, reason: startup.failure }
      : { ...key, acceptance: 'Reserved' as const }
  }

  if (thread.starting || !accepted(thread, request)) {
    return unknown
  }

  return {
    ...key,
    acceptance: 'Accepted' as const,
    status,
    sequence,
    branch,
    cwd,
    reason: thread.failure?.reason,
  }
}
