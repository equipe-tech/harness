import { test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { Conversation } from './Conversation.ts'

const thread: ThreadDetail = {
  id: ThreadId.make('thread-conversation'),
  project: '/work/harness',
  projectName: 'harness',
  title: 'Fix the rounding',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
  sequence: 0,
  runId: RunId.make('run-conversation'),
  runStartedAt: 1000,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}

const scene = (detail: ThreadDetail) =>
  HtmlScene.start(Conversation, { thread: detail, markRead: false })

const workBlock = Locator.and(Locator.tag('details'), Locator.className('work'))
const workTitle = Locator.inside(workBlock, Locator.tag('summary'))
const workingLine = Locator.className('working-line')

const command = {
  _tag: 'Tool',
  sequence: 3,
  kind: 'Command',
  name: 'exec_command',
  target: '',
  startedAt: 1000,
} as const

test('keeps the work block of a running thread open and folds it when the run ends', () => {
  scene({
    ...thread,
    timeline: [
      {
        _tag: 'Work',
        sequence: 3,
        open: true,
        startedAt: 1000,
        finishedAt: null,
        steps: [{ ...command, status: 'Running', finishedAt: null }],
      },
    ],
  })
    .expect(workBlock)
    .toHaveAttribute('open', '')
    .expect(workTitle)
    .toHaveText('Ran 1 command')
    .props({
      markRead: false,
      thread: {
        ...thread,
        status: 'Done',
        timeline: [
          {
            _tag: 'Work',
            sequence: 3,
            open: false,
            startedAt: 1000,
            finishedAt: 85_000,
            steps: [{ ...command, status: 'Completed', finishedAt: 84_000 }],
          },
        ],
      },
    })
    .expect(workBlock)
    .toHaveAttribute('open', false)
    .expect(workTitle)
    .toHaveText('Worked for 1m 24s · ran 1 command')
})

test('keeps a tool call running after a message closes its work block', () => {
  const step = Locator.className('step')

  const timeline: ThreadDetail['timeline'] = [
    {
      _tag: 'Work',
      sequence: 3,
      open: false,
      startedAt: 1000,
      finishedAt: 2000,
      steps: [{ ...command, status: 'Running', finishedAt: null }],
    },
    { _tag: 'Message', sequence: 4, role: 'Assistant', text: 'The tests are running.' },
  ]

  scene({ ...thread, timeline })
    .expect(step)
    .toHaveText('Running a command')
    .props({ markRead: false, thread: { ...thread, status: 'Idle', timeline } })
    .expect(step)
    .toHaveText('Ran a commandinterrupted')
})

test('counts the run time on the working line until the run ends', () => {
  scene(thread)
    .given({ now: 84_000 })
    .expect(workingLine)
    .toHaveText(/for 1m 23s$/u)
    .props({ markRead: false, thread: { ...thread, status: 'Done' } })
    .expect(workingLine)
    .toHaveCount(0)
})

test('reports in the timeline why a run paused', () => {
  scene({
    ...thread,
    status: 'Failed',
    timeline: [{ _tag: 'RunStopped', sequence: 4, cause: 'Paused', reason: 'UsageLimitReached' }],
  })
    .expect(Locator.text('Run paused. The provider usage limit was reached.'))
    .toExist()
})
