import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { BrowserHost, Html } from 'effect/ui/html'

import { TimelinePositions } from '../services/TimelinePositions.ts'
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
  reading: Schema.Boolean,
  paged: Schema.Boolean,
  inline: Schema.Boolean,
  returnZen: Schema.Boolean,
  echo: Schema.Boolean,
  code: Schema.Boolean,
  worker: Schema.Boolean,
  thoughts: Schema.Boolean,
  middle: Schema.Boolean,
  tall: Schema.Boolean,
  zen: Schema.Boolean,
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

const finalReply = (sequence: number): TimelineEntry => ({
  _tag: 'Message',
  role: 'Assistant',
  text: 'All done.' + '\n\nMore detail.'.repeat(40),
  sequence,
  sentAt: null,
  final: true,
})

const latestReplies = (
  start: number,
  props: typeof fixtureProps.Type,
): ReadonlyArray<TimelineEntry> =>
  props.paged
    ? Array.from({ length: 200 }, (_, index): TimelineEntry => ({
        _tag: 'Message',
        role: 'Assistant',
        text: `Paragraph ${index}`,
        sequence: start + index,
        sentAt: null,
        final: true,
      }))
    : props.reading
      ? [finalReply(start)]
      : []

const detail = (count: number, props: typeof fixtureProps.Type): ThreadDetail => {
  const replies = latestReplies(602 + count, props)
  const history = props.zen ? continuation : props.tall ? tallReplies : transcript

  return {
    id: ThreadId.make('history'),
    project: '/workspace',
    projectName: 'Workspace',
    title: 'Conversation',
    provider: 'Codex',
    status: props.completed ? 'Done' : 'Running',
    lastActivityAt: null,
    sequence: 601 + count + replies.length,
    runStartedAt: null,
    model: 'codex',
    thinking: 'medium',
    speed: 'standard',
    timeline: [
      ...(props.inline ? history.slice(0, 8) : history),
      task,
      {
        _tag: 'Work',
        sequence: 602,
        startedAt: null,
        finishedAt: null,
        open: !props.completed,
        steps: Array.from({ length: count }, (_, index) => stepAt(index, props)),
      },
      ...replies,
    ],
  }
}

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

const localPrompt = { inputId: InputId.make('local'), text: 'Next task' }

const nextTurn = (
  previous: ThreadDetail,
  { reading, echo }: typeof fixtureProps.Type,
): ThreadDetail => {
  const sequence = previous.sequence + 1

  return {
    ...previous,
    sequence: reading ? sequence + 1 : sequence,
    timeline: [
      ...previous.timeline,
      { ...task, sequence, ...(echo ? localPrompt : { text: 'Next task' }) },
      ...(reading ? [finalReply(sequence + 1)] : []),
    ],
  }
}

const pendingPrompt = (echo: boolean, prompted: boolean) =>
  echo && !prompted ? localPrompt : undefined

const readingMode = (props: typeof fixtureProps.Type, returned: boolean) =>
  props.zen || (returned && props.returnZen) ? 'Zen' : 'Full'

const fixtureMessage = Schema.Literals(['Appended', 'Prompted', 'Removed', 'Switched'])

const workerView = (
  h: Html.H<typeof fixtureMessage.Type>,
  thread: ThreadDetail,
  reading: boolean,
  appended: boolean,
) => {
  const worker: ThreadDetail = {
    ...thread,
    status: 'Done',
    coordinator: ThreadId.make('parent'),
    timeline: reading
      ? [task, finalReply(602), ...(appended ? [finalReply(603)] : [])]
      : workerHistory,
  }

  return h.main
    .class('sheet')
    .children(
      reading && h.button.id('switch').on('click', 'Switched').children('Switch'),
      reading && h.button.id('append').on('click', 'Appended').children('Append'),
      conversation(h, worker, false, [], 'Full', { label: 'Worker conversation' }),
    )
}

const Fixture = Html.component({
  name: 'ConversationFixture',
  props: fixtureProps,
  model: Schema.Struct({
    count: Schema.Natural,
    prompted: Schema.Boolean,
    away: Schema.Boolean,
    returned: Schema.Boolean,
  }),
  message: fixtureMessage,
}).make({
  init: ($) => ({ count: $.props.count, prompted: false, away: false, returned: false }),
  update: ($, message) =>
    message === 'Switched'
      ? $.evolve({ away: (away) => !away, returned: true })
      : message === 'Prompted'
        ? $.evolve({ prompted: true })
        : $.evolve({ count: (count) => count + (message === 'Appended' ? 1 : -1) }),
  view: (h, { count, prompted, away, returned }) => {
    const previous = detail(count, h.props)

    if (away) {
      return h.main
        .class('sheet')
        .children(
          h.button.id('back').on('click', 'Switched').children('Back'),
          conversation(h, { ...previous, id: ThreadId.make('other') }, false, [], 'Full'),
        )
    }

    if (h.props.code) {
      return h.main
        .class('sheet')
        .children(
          h.button.id('save').on('click', 'Prompted').children('Save reply'),
          conversation(h, codeReply(previous, prompted), false, [], 'Full'),
        )
    }

    const thread = prompted ? nextTurn(previous, h.props) : previous

    if (h.props.worker) {
      return workerView(h, thread, h.props.reading, count > h.props.count)
    }

    return h.main.class('sheet').children(
      h.props.reading && h.button.id('switch').on('click', 'Switched').children('Switch'),
      h.button.id('append').on('click', 'Appended').children('Append'),
      h.props.count === 49 && h.button.id('remove').on('click', 'Removed').children('Remove'),
      h.props.completed && h.button.id('prompt').on('click', 'Prompted').children('Prompt'),
      conversation(h, thread, false, [], readingMode(h.props, returned), {
        retained: returned && !prompted,
        pending: pendingPrompt(h.props.echo, prompted),
      }),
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
      reading: document.body.hasAttribute('data-reading'),
      paged: document.body.hasAttribute('data-paged'),
      inline: document.body.hasAttribute('data-inline'),
      returnZen: document.body.hasAttribute('data-return-zen'),
      echo: document.body.hasAttribute('data-echo'),
      code: document.body.hasAttribute('data-code'),
      worker: document.body.hasAttribute('data-worker'),
      thoughts: document.body.hasAttribute('data-thoughts'),
      middle: document.body.hasAttribute('data-middle'),
      tall: document.body.hasAttribute('data-tall'),
      zen: document.body.hasAttribute('data-zen'),
    },
    document.body,
  )

  yield* Effect.never
}).pipe(
  Effect.scoped,
  Effect.provide(TimelinePositions.layer),
  Effect.provide(WorkspaceClient.layer),
  Effect.provide(FetchHttpClient.layer),
  Effect.runFork,
)
