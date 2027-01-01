import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema, Struct } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { threadScene } from '../../app-scene.test-utils.ts'
import { defaultPreferences, WorkDisplay } from '../../settings/preferences.ts'
import { RevealReply } from '../reply-reveal.ts'
import { conversation, FollowLatestTurn } from './Conversation.ts'

const Timeline = Html.component({
  name: 'ConversationScene',
  props: Schema.Struct({
    thread: ThreadDetail,
    display: WorkDisplay,
    pending: Schema.optionalKey(Schema.Struct({ text: Schema.String })),
  }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    conversation(h, h.props.thread, false, [], h.props.display, { pending: h.props.pending }),
})

const worker: ThreadDetail = {
  id: ThreadId.make('worker'),
  coordinator: ThreadId.make('coordinator'),
  project: '/workspace',
  projectName: 'Workspace',
  title: 'Inspect',
  provider: 'Codex',
  status: 'Done',
  lastActivityAt: null,
  sequence: 200,
  runStartedAt: null,
  model: 'codex',
  thinking: 'medium',
  speed: 'standard',
  timeline: Array.from({ length: 200 }, (_, index) => ({
    _tag: 'Work',
    sequence: index + 1,
    startedAt: null,
    finishedAt: null,
    open: false,
    steps: [{ _tag: 'WorkerQuestion', sequence: index + 1, text: `Question ${index}?` }],
  })),
}

test('links a queued request to its sending thread even in Zen without a user bubble', () => {
  const recipient = Struct.omit(worker, ['coordinator'])
  const sender = { ...recipient, id: ThreadId.make('api&v2'), title: 'thread api&v2' }

  threadScene(
    { threads: [recipient, sender], preview: false },
    { ...defaultPreferences, workDisplay: 'Zen' },
  )({
    ...recipient,
    timeline: [
      {
        _tag: 'Message',
        role: 'Agent',
        sequence: 1,
        text: 'Check the contract',
        origin: {
          thread: ThreadId.make('api&v2'),
          request: InputId.make('check'),
          kind: 'Request',
        },
        queued: true,
        sentAt: null,
      },
    ],
  })
    .expect(HtmlLocator.role('button', { name: 'Request from thread api&v2' }))
    .toHaveAttribute('aria-expanded', 'true')
    .expect(HtmlLocator.role('link', { name: 'Open thread' }))
    .toHaveAttribute('href', '?thread=api%26v2')
    .expect(Locator.text('Queued'))
    .toExist()
    .expect(Locator.text('Check the contract'))
    .toExist()
    .expect(Locator.className('message-user'))
    .toBeAbsent()
})

test('follows the turn that Zen renders when it hides the reply between two messages', () => {
  const message = { _tag: 'Message', sentAt: null } as const

  HtmlScene.start(Timeline, {
    thread: {
      ...worker,
      timeline: [
        { ...message, role: 'User', sequence: 1, text: 'Fix it.', inputId: InputId.make('fix') },
        { ...message, role: 'Assistant', sequence: 2, text: 'Reading.' },
        {
          ...message,
          role: 'User',
          sequence: 3,
          text: 'Add a test.',
          inputId: InputId.make('test'),
          joined: true,
        },
      ],
    },
    display: 'Zen',
  })
    .expect(Locator.className('turn-latest'))
    .toHaveAttribute('data-turn', '1')
    .expectMount(FollowLatestTurn({ id: worker.id, turn: 1, input: InputId.make('fix') }))
})

test('bounds worker notices inside a single long Zen turn and includes both ends', () => {
  const zen = HtmlScene.start(Timeline, {
    thread: {
      ...worker,
      timeline: [{ _tag: 'RunContinued', sequence: 1 }, ...worker.timeline.slice(1)],
    },
    display: 'Zen',
  })

  zen
    .expect(Locator.text('Question 1?', { exact: false }))
    .toExist()
    .expect(Locator.text('Question 199?', { exact: false }))
    .toExist()

  expect(zen.all(Locator.tag('p')).length).toBeLessThan(64)
})

test('retains saved command outcomes in Zen and distinguishes automatic resumes from user input', () => {
  HtmlScene.start(Timeline, {
    thread: {
      ...worker,
      timeline: [
        {
          _tag: 'BackgroundFinished',
          sequence: 1,
          name: 'Build',
          status: 'completed',
          exitCode: 0,
        },
        { _tag: 'BackgroundFinished', sequence: 2, name: 'Lint', status: 'error', exitCode: 2 },
        { _tag: 'RunContinued', sequence: 3, background: true },
      ],
    },
    display: 'Summary',
  })
    .expect(Locator.text('Build · Completed · exit 0'))
    .toExist()
    .props((props) => ({ ...props, display: 'Zen' }))
    .expect(Locator.text('Lint · Error · exit 2'))
    .toExist()
    .expect(Locator.text('Run resumed automatically after a background command finished.'))
    .toExist()
    .expect(Locator.className('message-user'))
    .toBeAbsent()
})

test('leaves a usage limit pause to the composer band and keeps its times once the run resumes', () => {
  const runId = RunId.make('limited')

  const pause = {
    _tag: 'RunStopped',
    sequence: 2,
    cause: 'Paused',
    reason: 'UsageLimitReached',
    at: 1000,
  } as const

  const owner = { ...Struct.omit(worker, ['coordinator']), provider: 'Claude' } as const

  const queued = {
    _tag: 'Message',
    sequence: 3,
    role: 'User',
    text: 'Then run the checks.',
    sentAt: 1500,
    queued: true,
  } as const

  const paused: ThreadDetail = {
    ...owner,
    status: 'Failed',
    runId,
    stopSequence: 2,
    failure: { reason: 'UsageLimitReached', message: 'Limit.' },
    quotaResume: {
      account: 'work',
      runId,
      stopSequence: 2,
      schedule: { token: 't', resetsAt: 5000 },
    },
    timeline: [pause, queued],
  }

  const continued = { _tag: 'RunContinued', sequence: 4, at: 6000 } as const

  HtmlScene.start(Timeline, { thread: paused, display: 'Summary' })
    .expect(Locator.className('run-stop'))
    .toBeAbsent()
    .expect(Locator.className('message-queued'))
    .toHaveText(/^Sends at /u)
    .props((props) => ({
      ...props,
      thread: { ...owner, timeline: [pause, continued, Struct.omit(queued, ['queued'])] },
    }))
    .expect(Locator.text('Usage limit reached', { exact: false }))
    .toHaveText(/^Paused at .+ · Usage limit reached$/u)
    .expect(Locator.text('Resumed at', { exact: false }))
    .toExist()
    .expect(Locator.className('message-queued'))
    .toBeAbsent()
})

test('exposes pending input without presenting it as a committed user message', () => {
  const view = HtmlScene.start(Timeline, {
    thread: {
      ...worker,
      timeline: [{ _tag: 'Message', role: 'User', text: 'Saved', sequence: 1, sentAt: null }],
    },
    display: 'Zen',
    pending: { text: 'Sending next task' },
  })

  view
    .expect(HtmlLocator.role('status', { name: /pending/iu }))
    .toHaveText('Sending next task')
    .expect(Locator.className('message-user'))
    .toHaveCount(1)
})

test('switching to Zen removes streaming text and shows only server-marked answers', () => {
  const thread: ThreadDetail = {
    ...Struct.omit(worker, ['coordinator']),
    status: 'Running',
    sequence: 4,
    timeline: [
      { _tag: 'Message', sequence: 1, sentAt: null, role: 'User', text: 'Estimate the cost.' },
      { _tag: 'Message', sequence: 2, sentAt: null, role: 'Assistant', text: 'Calculating.' },
      {
        _tag: 'Work',
        sequence: 3,
        startedAt: null,
        finishedAt: null,
        open: false,
        steps: [
          { _tag: 'WorkerQuestion', sequence: 3, text: 'Which currency?' },
          { _tag: 'Thought', sequence: 4, text: 'Check the rates.' },
        ],
      },
    ],
    streaming: 'Partial estimate',
  }

  HtmlScene.start(Timeline, { thread, display: 'Recent' })
    .expectMount(RevealReply())
    .expect(Locator.text('Partial estimate'))
    .toExist()
    .props((props) => ({ ...props, display: 'Zen' }))
    .expect(Locator.text('A worker asked: Which currency?'))
    .toExist()
    .expect(Locator.text('Check the rates.'))
    .toBeAbsent()
    .expect(Locator.text('Estimate the cost.'))
    .toExist()
    .expect(Locator.text('Partial estimate'))
    .toBeAbsent()
    .expect(Locator.text('Calculating.'))
    .toBeAbsent()
    .props((props) => ({
      ...props,
      thread: {
        ...thread,
        status: 'Done',
        sequence: 6,
        streaming: '',
        timeline: [
          ...thread.timeline,
          {
            _tag: 'Message',
            sequence: 5,
            sentAt: null,
            role: 'Assistant',
            text: 'Ten dollars.',
            final: true,
          },
        ],
      },
    }))
    .expect(Locator.text('Ten dollars.'))
    .toExist()
    .expect(Locator.text('Calculating.'))
    .toBeAbsent()
})

test('counts Unicode separators and treats CRLF as one break in a prompt preview', () => {
  const prompt = { _tag: 'Message', role: 'User', sentAt: null } as const
  const text = 'one\r\ntwo\u2028three\u2029four\nfive\rsix\u2028seven\u2029eight'

  const scene = HtmlScene.start(Timeline, {
    display: 'Summary',
    thread: {
      ...worker,
      timeline: [
        { ...prompt, sequence: 1, text: 'a\r\nb\r\nc\r\nd\r\ne\r\nf' },
        { ...prompt, sequence: 2, text },
      ],
    },
  })

  scene.expect(HtmlLocator.role('button', { name: 'Show more' })).toHaveCount(1)

  expect(scene.all(Locator.className('message-user')).map((node) => Locator.textOf(node))).toEqual([
    'a\r\nb\r\nc\r\nd\r\ne\r\nf',
    'one\r\ntwo\u2028three\u2029four\nfive\rsix…',
  ])
})

test('shows when a limited run resumed after a report arrived during the pause', () => {
  const timeline: ThreadDetail['timeline'] = [
    { _tag: 'RunStopped', sequence: 2, cause: 'Paused', reason: 'UsageLimitReached', at: 1000 },
    {
      _tag: 'Message',
      sequence: 3,
      role: 'Assistant',
      text: 'The import works.',
      report: true,
      sentAt: 1500,
    },
    { _tag: 'RunContinued', sequence: 4, at: 6000 },
  ]

  HtmlScene.start(Timeline, { thread: { ...worker, timeline }, display: 'Summary' })
    .expect(Locator.className('run-continue'))
    .toHaveText(/^Resumed at /u)
    .expect(Locator.text('The import works.'))
    .toExist()
})
