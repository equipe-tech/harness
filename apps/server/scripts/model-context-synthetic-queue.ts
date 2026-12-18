import type { InputId, RunId } from '@harness/contracts/ids'

import type { SyntheticScenario } from './model-context-synthetic.ts'

const team = 'team@example.test'

const instructions = (s: SyntheticScenario) =>
  [
    {
      path: 'packages/billing/AGENTS.md',
      text: s.text.prose(900),
      changed: false,
    },
    {
      path: 'packages/storage/AGENTS.md',
      text: s.text.prose(600),
      changed: false,
    },
  ] as const

const askAndAnswer = (s: SyntheticScenario, run: RunId) => {
  const asking = s.open(run)

  s.think(asking, 200)

  s.ask(asking, s.question())

  s.end(asking)

  s.mark()

  s.answer(run)

  s.mark()
}

const firstRun = (s: SyntheticScenario) => {
  const run = s.run()
  const request = s.queue({ delivery: 'Interrupt', account: team })
  const opening = s.open(run, { accept: [request], account: team })

  s.work(opening)

  s.end(opening)

  s.steps(run, 15)

  const early = s.queue()
  const withdrawn = s.queue()

  s.steps(run, 10)

  s.withdraw(withdrawn)

  s.mark()

  const requeued = s.queue()

  s.steps(run, 8)

  s.withdraw(requeued)

  s.mark()

  s.steps(run, 10)

  const interrupt = s.queue({ delivery: 'Interrupt' })

  s.mark()

  const accepting = s.open(run, { accept: [interrupt], instructions: instructions(s) })

  s.work(accepting)

  s.end(accepting)

  s.steps(run, 30)

  askAndAnswer(s, run)

  s.steps(run, 20)

  const overflow = s.open(run, { compaction: 'Overflow' })

  s.work(overflow)

  s.end(overflow)

  s.mark()

  s.steps(run, 25)

  s.finish(run)

  return { early, requeued }
}

const pausedRun = (s: SyntheticScenario, early: InputId, requeued: InputId) => {
  const run = s.run()
  const opening = s.open(run, { accept: [early] })

  s.work(opening)

  s.end(opening)

  const failed = s.open(run)

  s.retry(failed, 'RateLimited', 1)

  s.mark()

  const retried = s.open(run)

  s.work(retried)

  s.end(retried)

  s.steps(run, 25)

  s.queue({ inputId: requeued })

  s.mark()

  s.steps(run, 8)

  const paused = s.open(run)

  s.work(paused)

  s.end(paused)

  s.pause(run, 'ProviderUnavailable', 'The provider is unavailable.')

  s.mark()

  const continuation = s.queueContinuation()

  s.mark()

  const resumed = s.open(run, { accept: [continuation] })

  s.work(resumed)

  s.end(resumed)

  s.steps(run, 20)

  askAndAnswer(s, run)

  s.steps(run, 35)

  const second = s.open(run, { compaction: 'Overflow' })

  s.work(second)

  s.end(second)

  s.steps(run, 10)

  s.finish(run)
}

const backgroundRun = (s: SyntheticScenario, requeued: InputId) => {
  const run = s.run()
  const opening = s.open(run, { accept: [requeued] })

  s.work(opening)

  const startedAt = 1_781_000_000_000

  const session = s.openSession(run, {
    id: 1,
    name: 'build',
    command: 'bun run build',
    completion: 'resume',
    status: 'running',
    startedAt,
    lastLine: '',
  })

  s.end(opening)

  s.steps(run, 15)

  s.finish(run)

  s.closeSession(run, session, 'Exited', {
    name: 'build',
    completion: 'resume',
    status: 'completed',
    finishedAt: startedAt + 90_000,
    exitCode: 0,
  })

  const continuation = s.queueContinuation([{ id: session, status: 'completed', exitCode: 0 }])

  s.mark()

  const resumed = s.run()
  const accepting = s.open(resumed, { accept: [continuation], account: team })

  s.work(accepting)

  s.end(accepting)

  s.steps(resumed, 25)

  s.finish(resumed)

  s.queue({ delivery: 'Interrupt' })

  s.queue()

  s.mark()
}

export const writeQueuedInputs = (s: SyntheticScenario) => {
  const { early, requeued } = firstRun(s)

  pausedRun(s, early, requeued)

  backgroundRun(s, requeued)
}
