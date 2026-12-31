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

export const askAndAnswer = (s: SyntheticScenario, run: RunId, thought = 200) => {
  const asking = s.open(run)

  s.think(asking, thought)

  s.ask(asking, s.question())

  s.end(asking)

  s.mark()

  s.answer(run)

  s.mark()
}

const firstRun = (s: SyntheticScenario) => {
  const run = s.run()
  const request = s.queue({ delivery: 'Interrupt', account: team })

  s.respond(run, { accept: [request], account: team })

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

  s.respond(run, { accept: [interrupt], instructions: instructions(s) })

  s.steps(run, 30)

  askAndAnswer(s, run)

  s.steps(run, 20)

  s.respond(run, { compaction: 'Overflow' })

  s.mark()

  s.steps(run, 25)

  s.finish(run)

  return { early, requeued }
}

const pausedRun = (s: SyntheticScenario, early: InputId, requeued: InputId) => {
  const run = s.run()

  s.respond(run, { accept: [early] })

  const failed = s.open(run)

  s.retry(failed, 'RateLimited', 1)

  s.mark()

  s.steps(run, 26)

  s.queue({ inputId: requeued })

  s.mark()

  s.steps(run, 8)

  s.respond(run)

  s.pause(run, 'ProviderUnavailable', 'The provider is unavailable.')

  s.mark()

  const continuation = s.queueContinuation()

  s.mark()

  s.respond(run, { accept: [continuation] })

  s.steps(run, 20)

  askAndAnswer(s, run)

  s.steps(run, 35)

  s.respond(run, { compaction: 'Overflow' })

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

  s.respond(resumed, { accept: [continuation], account: team })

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
