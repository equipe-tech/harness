import type { RunId } from '@harness/contracts/ids'

import type { SyntheticScenario } from './model-context-synthetic.ts'

const legacyRun = (s: SyntheticScenario) => {
  const run = s.run()
  const request = s.queue({ delivery: 'Interrupt' })
  const opening = s.open(run, { accept: [request] })

  s.exec(opening, { calls: s.workCalls(2), ending: 'Completed', legacy: true })

  s.end(opening)

  const yielding = s.open(run)
  const legacy = s.exec(yielding, { calls: s.workCalls(2), ending: 'Yielded', legacy: true })

  s.end(yielding)

  s.steps(run, 13)

  const collecting = s.open(run)

  s.wait(collecting, legacy.cellId, { calls: s.workCalls(1), ending: 'Completed', legacy: true })

  s.end(collecting)

  s.mark()

  const orphaning = s.open(run)

  s.exec(orphaning, { calls: s.workCalls(1), ending: 'Yielded' })

  s.end(orphaning)

  s.steps(run, 15)

  s.finish(run)

  s.mark()
}

const splitResponse = (
  s: SyntheticScenario,
  run: RunId,
  session: number | undefined,
  ending: 'Completed' | 'Yielded',
) => {
  const response = s.open(run)

  s.think(response, 300)

  const cell = s.exec(response, { calls: s.workCalls(1), ending })

  if (session !== undefined) {
    s.closeSession(run, session, 'Lost')
  }

  const cut = s.sequence()

  s.say(response, 400)

  s.end(response)

  const next = s.open(run, { compaction: { firstKept: cut } })

  s.work(next)

  s.end(next)

  s.mark()

  return cell
}

const crash = (s: SyntheticScenario, run: RunId) => {
  const response = s.open(run)

  s.think(response, 300)

  const cell = s.exec(response, { calls: s.workCalls(2), ending: 'Crashed' })

  s.restart()

  s.mark()

  return cell
}

const restartedRun = (s: SyntheticScenario) => {
  const run = s.run()
  const request = s.queue()
  const opening = s.open(run, { accept: [request] })

  const first = s.exec(opening, {
    calls: [s.sessionCall(), s.sessionCall(), ...s.workCalls(1)],
    ending: 'Yielded',
  })

  s.end(opening)

  const yielding = s.open(run)
  const second = s.exec(yielding, { calls: s.workCalls(2), ending: 'Yielded' })

  s.end(yielding)

  s.steps(run, 40)

  s.endCell(second.cellId)

  s.mark()

  s.steps(run, 15)

  const waiting = s.open(run)

  s.wait(waiting, first.cellId, { calls: s.workCalls(2), ending: 'Yielded' })

  s.end(waiting)

  s.steps(run, 10)

  const [lost, held] = first.sessions

  splitResponse(s, run, lost, 'Completed')

  splitResponse(s, run, held, 'Yielded')

  const crashed = crash(s, run)

  s.steps(run, 5)

  const replaying = s.open(run)

  s.wait(replaying, crashed.cellId, { calls: s.workCalls(1), ending: 'Yielded' }, true)

  s.end(replaying)

  const ending = s.open(run)
  const ended = s.wait(ending, first.cellId, { calls: s.workCalls(1), ending: 'Yielded' }, true)

  s.end(ending)

  s.endCell(ended.cellId)

  s.steps(run, 8)

  crash(s, run)

  s.steps(run, 35)

  s.finish(run)
}

const cancelledRun = (s: SyntheticScenario) => {
  const run = s.run()
  const request = s.queue({ delivery: 'Interrupt' })
  const opening = s.open(run, { accept: [request] })

  const sessions = s.exec(opening, {
    calls: [s.sessionCall(), s.sessionCall()],
    ending: 'Completed',
  })

  s.end(opening)

  s.steps(run, 15)

  const yielding = s.open(run)

  s.exec(yielding, { calls: s.workCalls(1), ending: 'Yielded' })

  s.end(yielding)

  const asking = s.open(run)

  s.work(asking)

  s.ask(asking, s.question())

  s.end(asking)

  s.cancel(run)

  s.mark()

  const [exited, lost] = sessions.sessions

  if (exited !== undefined && lost !== undefined) {
    s.closeSession(run, exited, 'Exited')

    s.mark()

    s.closeSession(run, lost, 'Lost')

    s.mark()
  }
}

export const writeCodeModeCells = (s: SyntheticScenario) => {
  legacyRun(s)

  restartedRun(s)

  cancelledRun(s)

  const run = s.run()
  const request = s.queue()
  const opening = s.open(run, { accept: [request] })

  s.work(opening)

  s.end(opening)

  s.steps(run, 25)

  s.finish(run)
}
