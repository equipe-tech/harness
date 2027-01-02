import { expect, test } from 'bun:test'

import { CaptainWork } from '@harness/contracts/captain'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { ReturnFocus } from '#components/ReturnFocus'

import { EndCaptainWork } from '../captain-commands.ts'
import { CaptainWorkEvents, CaptainWorkListNoDeps } from './CaptainWorkList.ts'

const { Run, Input, Request, Watch } = CaptainWork.cases
const props = { id: ThreadId.make('captain'), live: true }
const unavailable = new WorkspaceError({ reason: 'Unavailable' })
const target = ThreadId.make('recipient')
const button = (name: string) => HtmlLocator.role('button', { name })

const request = (id: string, title: string, state: 'Open' | 'Cancelling' | 'Answered') =>
  Request.make({ request: InputId.make(id), target, title, state })

const rowFocus = ReturnFocus({ container: '.captain-work', target: '.captain-work-title' })

const buttonFocus = ReturnFocus({
  container: '.captain-work-row',
  target: '.captain-work-text',
})

const opened = (...work: ReadonlyArray<CaptainWork>) =>
  HtmlScene.start(CaptainWorkListNoDeps, props).loaded('work', work)

test('offers one action for each item and none for a request that is being cancelled', () => {
  const view = opened(
    Run.make({ runId: RunId.make('run'), state: 'Paused' }),
    Input.make({ inputId: InputId.make('input'), text: 'Next step' }),
    request('open', 'Build API', 'Open'),
    request('cancelling', 'Build UI', 'Cancelling'),
    request('answered', 'Write docs', 'Answered'),
    Watch.make({ id: 1, name: 'Checks', state: 'Open' }),
    Watch.make({ id: 2, name: 'Deploy', state: 'Ended' }),
  )

  for (const name of [
    'Stop Current run',
    'Discard Next step',
    'Cancel Build API',
    'Discard Write docs',
    'Cancel Checks',
    'Discard Deploy',
  ]) {
    view.expect(button(name)).toExist()
  }

  view.expect(HtmlLocator.role('button', { name: /^(Stop|Cancel|Discard)/u })).toHaveCount(6)

  opened(request('cancelling', 'Build UI', 'Cancelling'))
    .mounted(rowFocus)
    .click(button('Build UI'))
    .emitted(CaptainWorkEvents.OpenedThread({ id: target }))
})

test('an accepted cancellation stays listed as cancelling and a failure keeps the action', () => {
  opened(request('open', 'Build API', 'Open'))
    .mounted(rowFocus)
    .mounted(buttonFocus)
    .click(button('Cancel Build API'))
    .expectExact(EndCaptainWork)
    .fail(EndCaptainWork, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Could not cancel this. Try again.')
    .click(button('Cancel Build API'))
    .expectExact(EndCaptainWork)
    .resolve(EndCaptainWork, [request('open', 'Build API', 'Cancelling')])
    .loaded('work', [request('open', 'Build API', 'Cancelling')])
    .expect(HtmlLocator.role('listitem'))
    .toHaveText('Build APICancelling')
    .expect(button('Cancel Build API'))
    .toBeAbsent()
})

const requested = (work: CaptainWork, name: string) => {
  const view = opened(work)
    .mounted(rowFocus)
    .mounted(buttonFocus)
    .click(button(name))
    .expectExact(EndCaptainWork)

  return view.pending.at(-1)?.command.args
}

test('sends the state that the row showed', () => {
  expect([
    requested(request('open', 'Build API', 'Open'), 'Cancel Build API'),
    requested(Watch.make({ id: 2, name: 'Deploy', state: 'Ended' }), 'Discard Deploy'),
  ]).toMatchObject([
    { work: { _tag: 'Request', request: 'open', state: 'Open' } },
    { work: { _tag: 'Watch', id: 2, state: 'Ended' } },
  ])
})

test('a failed read keeps the known items and never says that nothing is open', () => {
  opened(request('open', 'Build API', 'Open'))
    .loadFailed('work', unavailable)
    .expect(button('Cancel Build API'))
    .toExist()

  opened()
    .expect(HtmlLocator.role('status'))
    .toHaveText('No open work.')
    .loadFailed('work', unavailable)
    .expect(HtmlLocator.role('status'))
    .toHaveText('')
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Could not check the open work.')
})
