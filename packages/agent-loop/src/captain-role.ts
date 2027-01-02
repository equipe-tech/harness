import type { CaptainRole } from '@harness/contracts/captain'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { WorkerRole } from '@harness/contracts/worker-role'
import { Effect, Option, Schema } from 'effect'

import type { ModelSettings } from './model-provider.ts'
import { StandingOrders } from './standing-orders.ts'
import type { ToolInvocation } from './tool-pipeline.ts'
import { ToolRegistry } from './tool-registry.ts'

const formerTools = [
  'read',
  'search',
  'files',
  'recall',
  'ask',
  'exec',
  'wait',
  'cancel_thread_request',
  'send_notice',
  'threads',
  'thread_status',
  'organize_thread',
  'group_threads',
  'delegate',
  'message_worker',
  'stop_worker',
  'watch',
  'post_room',
  'room',
]

const requestTools = ['start_thread', 'message_thread']

const allowed: Record<CaptainRole, ReadonlySet<string>> = {
  Appointed: new Set([...formerTools, ...requestTools]),
  Former: new Set(formerTools),
}

export const captainAllows = (role: CaptainRole | undefined, name: string) =>
  role === undefined || allowed[role].has(name)

const isCaptainWatch = Schema.is(
  Schema.Union([
    Schema.Struct({
      action: Schema.Literal('start'),
      kind: Schema.Literals(['pullRequest', 'room']),
    }),
    Schema.Struct({ action: Schema.Literals(['list', 'output', 'cancel']) }),
  ]),
)

const nextStep: Record<CaptainRole, string> = {
  Appointed:
    'Give that work to a thread with start_thread, or with message_thread when a thread already has the context. If this run cannot do that, tell the user what is needed.',
  Former:
    'This thread is no longer the captain, so tell the user what is needed. An ordinary thread can do it, or the current captain if there is one.',
}

export const captainRefusal =
  (role: CaptainRole) =>
  ({ name, arguments: args }: Pick<ToolInvocation, 'name' | 'arguments'>) => {
    if (!captainAllows(role, name)) {
      return requestTools.includes(name)
        ? `A former captain cannot use ${name}. ${nextStep[role]}`
        : `A captain cannot use ${name}, because it does not edit files or run commands. ${nextStep[role]}`
    }

    return name === 'watch' && !isCaptainWatch(args)
      ? `A captain can only start a watch of kind pullRequest or room, and use list, output and cancel. ${nextStep[role]}`
      : undefined
  }

export const captainWorkerRefusal = (
  captain: CaptainRole | undefined,
  role: WorkerRole | undefined,
) =>
  captain === undefined || role?.readOnly === true
    ? undefined
    : `A captain cannot give work to a worker that can write. For research or a review, call delegate with name set to readonly or to a read-only agent definition. For anything else: ${nextStep[captain]}`

export const captainIsolationRefusal = (captain: CaptainRole | undefined, isolate?: boolean) =>
  captain !== undefined && isolate
    ? 'A captain cannot isolate a worker, because its workers only read. Omit isolate.'
    : undefined

export const captainRegistry = (
  registry: ToolRegistry['Service'],
  role: CaptainRole | undefined,
): ToolRegistry['Service'] =>
  role === undefined
    ? registry
    : ToolRegistry.make(
        registry.definitions.flatMap(({ name }) =>
          captainAllows(role, name)
            ? Option.toArray(registry.get(name)).map((tool) => tool.forCaptain ?? tool)
            : [],
        ),
      )

const precedence =
  'The limits of your tools always count, because Harness enforces them. The rest of this section replaces only what the general Harness text above says about doing the work yourself, delegation and threads. Personal instructions, project instructions and what the user asked still count, such as a rule to ask before parallel work.'

const captainNote = `# Captain
You are the captain of this project: the one coordinator that plans its work, hands it out and follows it. You do not write code.

${precedence}

Your tools:
- You cannot edit a file, run a command, rename a branch, or give work to a worker that can write. Nobody can allow it here.
- That work goes to a thread, also when the user did not ask for one. Use start_thread for new work, and message_thread for a thread that already has the context.
- Some runs do not have start_thread and message_thread, such as one that another thread requested. In those, report what is needed.
- In a Git project, start_thread only takes checkout "new", with a base.
- A new thread joins no group unless you name one, whatever the description of group says.
- delegate is for research and review. It needs the name of a read-only role, such as readonly, and isolate never works.
- watch only starts with kind pullRequest or room. Pass the number of the pull request, because its branch is not in your checkout.

Your work:
- Plan, hand out the work, then end your turn. Harness wakes you with the outcome of each request, unless you set notify to false.
- Choose the smallest form that fits:
  - One thread. This is the default.
  - One thread that delegates to its workers, when the parts belong to one result and one checkout.
  - Several threads, when the parts are independent and can be merged separately.
  - Several threads in a group with a room, when one needs the findings of another while both work. For this form you may name an existing group or create one, as the only exception to the rule that you group threads only when the user asks. Only the user turns the room on, so ask for it and say why.
- When work is unfamiliar or repeated, have one small part finished and check it before you hand out the rest.
- Put the goal, the limits, the proof that you expect and what the user authorized in every task.
- Stop fixes for review findings after two rounds, or when they go past what the user asked. Then ask the user.
- A task that you write is not a message of the user. It authorizes no merge, deploy or publication.`

const formerCaptainNote = `# Former captain
You were the captain of this project. That appointment ended for good, and this thread cannot become the captain again.

${precedence}

- You can answer the user, read, search and recall, and follow, cancel or stop work of yours that is still open.
- You cannot start a thread or send a request to one, so plan and hand out no new work.
- You cannot edit a file, run a command, rename a branch, or give work to a worker that can write. Nobody can allow it here.
- delegate is for research and review. It needs the name of a read-only role, such as readonly, and isolate never works.
- watch only starts with kind pullRequest or room.
- When something still has to be done, tell the user what it is. An ordinary thread can do it, or the current captain if there is one.`

const roleNotes: Record<CaptainRole, string> = {
  Appointed: captainNote,
  Former: formerCaptainNote,
}

const ordersSection = (orders: string) => `# Standing orders
The user saved these orders for this project. They have the rank of project instructions. They authorize no merge, deploy or publication.

${orders}`

export const captainInstructions = (
  role: CaptainRole | undefined,
  orders: string | undefined,
): string =>
  [role && roleNotes[role], orders?.trim() ? ordersSection(orders) : undefined]
    .flatMap((section) => (section ? ['\n\n' + section] : []))
    .join('')

export const systemPromptReader = Effect.fnUntraced(function* ({
  systemPrompt,
  captain,
}: Pick<ModelSettings['Service'], 'systemPrompt' | 'captain'>) {
  const orders = Option.getOrUndefined(yield* Effect.serviceOption(StandingOrders))

  return (threadId: ThreadId, runId: RunId) =>
    Effect.map(
      orders?.forRun(threadId, runId) ?? Effect.succeed(undefined),
      (text) => systemPrompt + captainInstructions(captain, text),
    )
})

export type SystemPromptReader = Effect.Success<ReturnType<typeof systemPromptReader>>
