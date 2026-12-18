import type { InputId, RunId, ToolCallId } from '@harness/contracts/ids'

import type { SyntheticScenario } from './model-context-synthetic.ts'

const work = 'work@example.test'
const personal = 'personal@example.test'

const olderRun = (s: SyntheticScenario) => {
  const run = s.run()
  const first = s.queue({ account: work, delivery: 'Interrupt' })
  const response = s.open(run, { accept: [first], account: work })

  s.work(response)

  s.end(response)

  s.steps(run, 21)

  const asking = s.open(run)

  s.think(asking, 300)

  s.ask(asking, s.question())

  s.end(asking)

  s.mark()

  s.answer(run)

  s.mark()

  s.steps(run, 15)

  s.finish(run)
}

const splitResponse = (
  s: SyntheticScenario,
  run: RunId,
  ending: 'Completed' | 'Yielded',
  note: () => void,
) => {
  const response = s.open(run)

  s.think(response, 400)

  const cell = s.exec(response, { calls: s.workCalls(2), ending })

  note()

  const cut = s.sequence()

  s.say(response, 500)

  s.end(response)

  const next = s.open(run, { compaction: { firstKept: cut } })

  s.work(next)

  s.end(next)

  s.mark()

  return cell
}

const park = (s: SyntheticScenario, run: RunId, task: ToolCallId) => {
  const response = s.open(run)

  s.work(response)

  s.message(response, task)

  s.end(response)

  s.mark()
}

const coordinatorRun = (s: SyntheticScenario) => {
  const run = s.run()
  const request = s.queue({ account: work })
  const opening = s.open(run, { accept: [request], account: work })

  s.work(opening)

  const [first, second, third] = [s.delegate(opening), s.delegate(opening), s.delegate(opening)]

  s.end(opening)

  s.mark()

  s.reply(first, s.question())

  s.mark()

  s.steps(run, 9)

  const later = s.queue({ account: work })

  s.steps(run, 21)

  park(s, run, first)

  s.reply(second, s.question())

  s.mark()

  const interrupt = s.queue({ delivery: 'Interrupt' })

  s.mark()

  const accepting = s.open(run, { accept: [interrupt] })

  const opened = s.exec(accepting, {
    calls: [s.sessionCall(), ...s.workCalls(1)],
    ending: 'Completed',
  })

  s.end(accepting)

  s.steps(run, 15)

  const asking = s.open(run)

  s.say(asking, 300)

  s.ask(asking, s.question())

  s.end(asking)

  s.mark()

  s.answer(run)

  s.mark()

  s.steps(run, 24)

  return { run, later, opened, first, second, third }
}

const coordinatorRunContinued = (
  s: SyntheticScenario,
  { run, opened, first, second, third }: ReturnType<typeof coordinatorRun>,
) => {
  park(s, run, second)

  s.reply(third)

  s.mark()

  s.reply(first, s.question())

  s.mark()

  const held = splitResponse(s, run, 'Yielded', () => {
    s.reply(second)
  })

  const [session] = opened.sessions

  splitResponse(s, run, 'Completed', () => {
    if (session !== undefined) {
      s.closeSession(run, session, 'Lost')
    }
  })

  s.steps(run, 12)

  const collecting = s.open(run)

  s.wait(collecting, held.cellId, { calls: s.workCalls(1), ending: 'Completed' })

  s.end(collecting)

  s.mark()

  s.steps(run, 15)

  park(s, run, first)

  s.reply(first)

  s.mark()

  s.steps(run, 12)

  const delegating = s.open(run)

  s.work(delegating)

  const fourth = s.delegate(delegating)

  s.end(delegating)

  s.reply(fourth, s.question())

  s.mark()

  const overflow = s.open(run, { compaction: 'Overflow' })

  s.work(overflow)

  s.end(overflow)

  s.mark()

  s.steps(run, 15)

  park(s, run, fourth)

  s.reply(fourth)

  s.mark()

  s.finish(run)
}

const accountChange = (s: SyntheticScenario, later: InputId) => {
  const run = s.run()
  const opening = s.open(run, { accept: [later], account: work })

  s.work(opening)

  const fifth = s.delegate(opening)

  s.end(opening)

  s.reply(fifth, s.question())

  s.steps(run, 15)

  const blocked = s.queue()
  const asking = s.open(run)

  s.work(asking)

  const sixth = s.delegate(asking)

  s.message(asking, fifth)

  s.end(asking)

  s.mark()

  s.reply(sixth, s.question())

  s.open(run)

  s.changeAccount(run)

  s.endRun(run, {
    reason: 'AccountChanged',
    message: 'The provider account changed during the run.',
  })

  s.mark()

  const switched = s.queue({ account: personal, delivery: 'Interrupt' })

  s.mark()

  return [blocked, switched]
}

const personalRun = (s: SyntheticScenario, accepted: ReadonlyArray<InputId>) => {
  const run = s.run()
  const opening = s.open(run, { accept: accepted, account: personal })

  s.work(opening)

  s.end(opening)

  s.steps(run, 9)

  s.useModel('claude-opus-5-5')

  s.steps(run, 6)

  s.mark()

  s.useModel('gpt-6.3-astra')

  s.fallBack(run, work)

  s.steps(run, 15)

  s.finish(run)

  s.queue()
}

export const writeCoordinatorWorkers = (s: SyntheticScenario) => {
  olderRun(s)

  const coordinator = coordinatorRun(s)

  coordinatorRunContinued(s, coordinator)

  personalRun(s, accountChange(s, coordinator.later))
}
