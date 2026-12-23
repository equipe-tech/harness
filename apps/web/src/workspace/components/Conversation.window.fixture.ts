import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { BrowserHost, Html } from 'effect/ui/html'

import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { turnPreviews } from '../turns.ts'
import { conversation } from './Conversation.ts'
import { JumpToLatest } from './JumpToLatest.ts'
import { TurnNavigator } from './TurnNavigator.ts'

const promptText = (title: string) =>
  document.body.hasAttribute('data-long-prompts')
    ? `${title.padEnd(299, '.')} https://example.org/details${' Check these values.'.repeat(10)}`
    : title

const transcript = Array.from({ length: 300 }, (_, index): ReadonlyArray<TimelineEntry> => [
  {
    _tag: 'Message',
    sequence: 2 * index + 1,
    role: 'User',
    text: promptText(`Task ${index}`),
    sentAt: null,
  },
  {
    _tag: 'Message',
    sequence: 2 * index + 2,
    role: 'Assistant',
    text: `**Reply ${index}**` + '\n\nAnother paragraph.'.repeat(index % 4),
    sentAt: null,
    final: true,
  },
]).flat()

const tallReplies = transcript.map((entry) =>
  entry._tag === 'Message' && entry.role === 'Assistant' && entry.sequence < 60
    ? { ...entry, text: entry.text + '\n\nMore detail.'.repeat(20) }
    : entry,
)

const task: TimelineEntry = {
  _tag: 'Message',
  role: 'User',
  sentAt: null,
  sequence: 601,
  text: promptText('Latest task'),
}

const readStep = (sequence: number, target: string): WorkStep => ({
  _tag: 'Tool',
  sequence,
  kind: 'Read',
  name: 'read',
  target,
  status: 'Completed',
  startedAt: null,
  finishedAt: null,
})

const workerHistory = Array.from({ length: 300 }, (_, index): TimelineEntry => ({
  _tag: 'Work',
  sequence: index + 1,
  startedAt: null,
  finishedAt: null,
  open: false,
  steps:
    index % 25 === 1
      ? [readStep(index + 1, `history-${index}-a.ts`), readStep(index + 2, `history-${index}-b.ts`)]
      : [readStep(index + 1, `source-${index}.ts`)],
}))

const fixtureProps = Schema.Struct({
  count: Schema.Natural,
  completed: Schema.Boolean,
  narrated: Schema.Boolean,
  code: Schema.Boolean,
  worker: Schema.Boolean,
  thoughts: Schema.Boolean,
  middle: Schema.Boolean,
  tall: Schema.Boolean,
  short: Schema.Boolean,
  zen: Schema.Boolean,
  summary: Schema.Boolean,
  intermediate: Schema.Natural,
  answer: Schema.Natural,
  trailing: Schema.Natural,
  answers: Schema.Boolean,
})

const thoughtStep = (index: number, long: boolean): WorkStep => ({
  _tag: 'Thought',
  sequence: 602 + index,
  text: `Step ${index + 1}` + '\nMore detail'.repeat(long ? 8 : 0),
})

const stepAt = (index: number, props: typeof fixtureProps.Type) => {
  if (props.middle) {
    return thoughtStep(index, index === 24)
  }

  return props.thoughts && index % 10 === 0
    ? thoughtStep(index, index % 50 === 0)
    : readStep(602 + index, `file-${index}.ts`)
}

const continuation: ReadonlyArray<TimelineEntry> = [
  ...transcript.slice(0, 2),
  { _tag: 'RunContinued', sequence: 3 },
  {
    _tag: 'Work',
    sequence: 4,
    startedAt: null,
    finishedAt: null,
    open: false,
    steps: Array.from({ length: 300 }, (_, index) => ({
      _tag: 'WorkerQuestion',
      sequence: 4 + index,
      text: `Question ${index}?`,
    })),
  },
]

const paragraphs = (count: number) => '\n\nMore detail.'.repeat(count)

const narration = (count: number, props: typeof fixtureProps.Type) =>
  Array.from({ length: props.intermediate + 1 }, (_, index): TimelineEntry => {
    const answer = index === props.intermediate

    return {
      _tag: 'Message',
      role: 'Assistant',
      text: answer
        ? 'All done.' + paragraphs(props.answer)
        : 'Checking files.' + paragraphs(props.tall ? 40 : 0),
      sequence: 602 + count + index,
      sentAt: null,
      ...(answer && props.completed && { final: true }),
    }
  })

const trailingCommands = (count: number, props: typeof fixtureProps.Type) =>
  Array.from({ length: props.trailing }, (_, index): TimelineEntry => ({
    _tag: 'BackgroundFinished',
    sequence: 603 + count + props.intermediate + index,
    name: 'Checks',
    status: 'completed',
  }))

const reply = (sequence: number, text: string) =>
  ({ _tag: 'Message', role: 'Assistant', text, sequence, sentAt: null }) as const

const answeredRun = (completed: boolean): ReadonlyArray<TimelineEntry> => {
  return [
    ...Array.from({ length: 4 }, (_, index): ReadonlyArray<TimelineEntry> => [
      reply(1000 + index * 2, 'Asking.'),
      {
        _tag: 'Answer',
        sequence: 1001 + index * 2,
        questions: ['Which?'],
        reply: { _tag: 'Text', text: 'That one.' },
      },
    ]).flat(),
    ...Array.from({ length: 70 }, (_, index) => reply(1100 + index, 'Checking files.')),
    ...Array.from({ length: 80 }, (_, index) => ({
      ...reply(1200 + index, 'Answer part ' + index + '.'),
      ...(completed && { final: true as const }),
    })),
  ]
}

const detail = (count: number, props: typeof fixtureProps.Type): ThreadDetail => ({
  id: ThreadId.make('history'),
  project: '/workspace',
  projectName: 'Workspace',
  title: 'Conversation',
  provider: 'Codex',
  status: props.completed ? 'Done' : 'Running',
  lastActivityAt: null,
  sequence: 601 + count + (props.narrated ? props.intermediate + 1 : 0),
  runStartedAt: null,
  model: 'codex',
  thinking: 'medium',
  speed: 'standard',
  timeline: [
    ...(props.zen
      ? continuation
      : (props.tall ? tallReplies : transcript).slice(0, props.short ? 24 : undefined)),
    task,
    {
      _tag: 'Work',
      sequence: 602,
      startedAt: null,
      finishedAt: null,
      open: !props.completed,
      steps: Array.from({ length: count }, (_, index) => stepAt(index, props)),
    },
    ...(props.answers ? answeredRun(props.completed) : []),
    ...(props.narrated && !props.answers ? narration(count, props) : []),
    ...(props.completed ? trailingCommands(count, props) : []),
  ],
})

const snippet = '~~~js\nconst total = 42\n~~~'
const draft = [snippet, snippet, snippet].join('\n\n')

const codeReply = (thread: ThreadDetail, saved: boolean): ThreadDetail => {
  if (!saved) {
    return { ...thread, streaming: draft }
  }

  return {
    ...thread,
    sequence: thread.sequence + 1,
    timeline: [
      ...thread.timeline,
      {
        _tag: 'Message',
        role: 'Assistant',
        text: draft.replace('42', '99'),
        sequence: thread.sequence + 1,
        sentAt: null,
      },
    ],
    streaming: draft,
  }
}

const Fixture = Html.component({
  name: 'ConversationFixture',
  props: fixtureProps,
  model: Schema.Struct({
    count: Schema.Natural,
    prompted: Schema.Boolean,
    finished: Schema.Boolean,
  }),
  message: Schema.Literals(['Appended', 'Prompted', 'Removed', 'Finished']),
}).make({
  init: ($) => ({ count: $.props.count, prompted: false, finished: false }),
  update: ($, message) => {
    if (message === 'Finished') {
      return $.evolve({ finished: true })
    }

    return message === 'Prompted'
      ? $.evolve({ prompted: true })
      : $.evolve({ count: (count) => count + (message === 'Appended' ? 1 : -1) })
  },
  view: (h, { count, prompted, finished }) => {
    const previous = detail(count, finished ? { ...h.props, completed: true } : h.props)
    const display = h.props.summary ? 'Summary' : 'Full'

    if (h.props.code) {
      return h.main
        .class('sheet')
        .children(
          h.button.id('save').on('click', 'Prompted').children('Save reply'),
          conversation(h, codeReply(previous, prompted), false, [], 'Full'),
        )
    }

    const sequence = previous.sequence + 1

    const thread: ThreadDetail = prompted
      ? {
          ...previous,
          sequence,
          timeline: [...previous.timeline, { ...task, sequence, text: 'Next task' }],
        }
      : previous

    if (h.props.worker) {
      const worker: ThreadDetail = {
        ...thread,
        status: 'Done',
        coordinator: ThreadId.make('parent'),
        timeline: workerHistory,
      }

      return h.main
        .class('sheet')
        .children(conversation(h, worker, false, [], 'Full', 'Worker conversation'))
    }

    return h.main.class('sheet').children(
      h.button.id('append').on('click', 'Appended').children('Append'),
      h.props.count === 49 && h.button.id('remove').on('click', 'Removed').children('Remove'),
      h.props.completed && h.button.id('prompt').on('click', 'Prompted').children('Prompt'),
      h.props.narrated && h.button.id('finish').on('click', 'Finished').children('Finish'),
      conversation(h, thread, false, [], h.props.zen ? 'Zen' : display),
      TurnNavigator(h, { props: { turns: turnPreviews(thread.timeline) } }),
      h.div.class('composer-area').children(
        JumpToLatest(h, {
          props: { progress: { sequence: thread.sequence, streamed: 0, notice: null } },
        }),
      ),
    )
  },
})

Effect.gen(function* () {
  yield* BrowserHost.mountEffect(
    Fixture,
    {
      count: Number(document.body.dataset['count'] ?? 150),
      completed: document.body.hasAttribute('data-completed'),
      narrated: document.body.hasAttribute('data-narrated'),
      code: document.body.hasAttribute('data-code'),
      worker: document.body.hasAttribute('data-worker'),
      thoughts: document.body.hasAttribute('data-thoughts'),
      middle: document.body.hasAttribute('data-middle'),
      tall: document.body.hasAttribute('data-tall'),
      short: document.body.hasAttribute('data-short'),
      zen: document.body.hasAttribute('data-zen'),
      summary: document.body.hasAttribute('data-summary'),
      intermediate: Number(document.body.dataset['intermediate'] ?? 1),
      answer: Number(document.body.dataset['answer'] ?? 0),
      trailing: Number(document.body.dataset['trailing'] ?? 0),
      answers: document.body.hasAttribute('data-answers'),
    },
    document.body,
  )

  yield* Effect.never
}).pipe(
  Effect.scoped,
  Effect.provide(WorkspaceClient.layer),
  Effect.provide(FetchHttpClient.layer),
  Effect.runFork,
)
