import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { BrowserHost, Html } from 'effect/ui/html'

import { TimelinePositions } from '../services/TimelinePositions.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { conversation } from './Conversation.ts'
import { ThreadFind } from './ThreadFind.ts'

const said = (
  sequence: number,
  role: 'User' | 'Assistant',
  text: string,
  final = role === 'Assistant',
): TimelineEntry => ({
  _tag: 'Message',
  sequence,
  role,
  text,
  sentAt: null,
  ...(final && { final: true as const }),
})

const sampler = [
  '# Heading sample',
  'Plain **sam**ple with `sample` and [a sample link](https://example.org/a).',
  '- item sample\n- [x] task sample\n  1. nested sample',
  '> quoted sample',
  '| sample | b |\n| --- | --- |\n| c | sample |',
  '```ts\nconst sample = "sample"\n```',
  '```mermaid\ngraph TD; A[sample] --> B\n```',
  'Formula $sample$ here, https://github.com/acme/sample/pull/7 and ./src/sample.ts too.',
  ':::Flow{label="Flow sample"}\n- Start (sample) -> **sample**\n:::',
  ':::Chart{type="bar" label="Chart sample"}\n| Day | Runs |\n| - | -: |\n| sample | 2 |\n| b | 3 |\n:::',
].join('\n\n')

const filler = (start: number) =>
  Array.from({ length: 100 }, (_, index) => [
    said(start + index * 2, 'User', `Task ${index}`),
    said(
      start + 1 + index * 2,
      'Assistant',
      `Reply ${index}${'\n\nAnother paragraph.'.repeat(index % 5)}`,
    ),
  ]).flat()

const timeline: ReadonlyArray<TimelineEntry> = [
  ...filler(100),
  said(1001, 'User', `Long prompt${'\nMore context.'.repeat(30)}\nburied prompt needle`),
  said(1002, 'Assistant', 'Narration with a folded needle.', false),
  {
    _tag: 'Work',
    sequence: 1003,
    steps: [{ _tag: 'Thought', sequence: 1003, text: 'tool needle' }],
    open: false,
    startedAt: null,
    finishedAt: null,
  },
  said(1004, 'Assistant', 'Visible needle.'),
  {
    _tag: 'ThreadRequest',
    sequence: 1005,
    request: InputId.make('request'),
    target: ThreadId.make('worker'),
    text: `Request${'\n\nLine.'.repeat(60)}\n\nrequest needle`,
    sentAt: null,
    status: 'completed',
  },
  said(1010, 'Assistant', sampler),
  ...filler(1100),
  said(1900, 'User', 'Latest task'),
  said(1901, 'Assistant', 'Last words, tail needle.'),
]

const fixtureMessage = Schema.Literals(['Opened', 'Closed', 'Streamed', 'Saved'])

const Fixture = Html.component({
  name: 'ThreadFindFixture',
  model: Schema.Struct({
    request: Schema.NullOr(Schema.Natural),
    streamed: Schema.Natural,
    saved: Schema.Boolean,
  }),
  message: fixtureMessage,
}).make({
  init: () => ({ request: null, streamed: 0, saved: false }),
  update: ($, message) => {
    switch (message) {
      case 'Opened':
        return $.evolve({ request: (request) => (request ?? -1) + 1 })
      case 'Closed':
        return $.evolve({ request: null })
      case 'Streamed':
        return $.evolve({ streamed: (streamed) => streamed + 1 })
      case 'Saved':
        return $.evolve({ saved: true })
    }
  },
  view: (h, { request, streamed, saved }) => {
    const text = 'live needle\n\n'.repeat(streamed)
    const streams = streamed > 0 && !saved

    const thread: ThreadDetail = {
      id: ThreadId.make('find'),
      project: '/workspace',
      projectName: 'Workspace',
      title: 'Conversation',
      provider: 'Codex',
      status: streams ? 'Running' : 'Done',
      lastActivityAt: null,
      sequence: 1901,
      runStartedAt: null,
      model: 'codex',
      thinking: 'medium',
      speed: 'standard',
      timeline: saved ? [...timeline, said(1902, 'Assistant', text)] : timeline,
      ...(streams && { streaming: text }),
    }

    return h.main.class('sheet').children(
      h.header.children(
        h.button.id('open').on('click', 'Opened').children('Open'),
        h.button.id('stream').on('click', 'Streamed').children('Stream'),
        h.button.id('save').on('click', 'Saved').children('Save'),
      ),
      conversation(h, thread, false, [], 'Summary'),
      request !== null &&
        ThreadFind(h, {
          props: {
            timeline: thread.timeline,
            ...(thread.streaming !== undefined && { streaming: thread.streaming }),
            worker: false,
            complete: true,
            request,
          },
          onEmit: { Closed: () => 'Closed' as const, ChangedSearch: () => undefined },
        }),
    )
  },
})

BrowserHost.mount(Fixture, {}, document.body).pipe(
  Layer.provide(TimelinePositions.layer),
  Layer.provide(WorkspaceClient.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.launch,
  Effect.runFork,
)
