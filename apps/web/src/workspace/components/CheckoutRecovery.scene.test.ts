import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { CheckoutReport } from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { issued } from '../../app-scene.test-utils.ts'
import { button } from '../../projects/components/project-dialog-play.test-utils.ts'
import { ApplyCheckoutRepair, CheckCheckout, CheckoutRecoveryNoDeps } from './CheckoutRecovery.ts'

const id = ThreadId.make('missing')

const report: CheckoutReport = {
  id,
  revision: 'r1',
  failure: 'BranchMissing',
  path: '/work/feature',
  project: '/work/root',
  branch: 'feature',
  head: 'abc123',
  remote: 'origin/feature',
  alternate: '/work/other',
}

const start = () =>
  HtmlScene.start(CheckoutRecoveryNoDeps, { id, failure: 'WorktreeMissing' }).expectExact(
    issued(CheckCheckout.make({ id })),
  )

test('requires confirmation of a remote-tracking repair and checks the result before offering another action', () => {
  start()
    .resolve(CheckCheckout, report)
    .expect(button('Restore worktree'))
    .toBeAbsent()
    .click(button('Use remote-tracking ref'))
    .expectNone()
    .click(button('Confirm remote'))
    .expectExact(
      issued(ApplyCheckoutRepair.make({ id, revision: 'r1', action: { _tag: 'Remote' } })),
    )
    .expect(button('Confirm remote'))
    .toBeDisabled()
    .resolve(ApplyCheckoutRepair, Component.noop)
    .expectExact(issued(CheckCheckout.make({ id })))
    .resolve(CheckCheckout, { ...report, failure: null })
    .expect(button('Use remote-tracking ref'))
    .toBeAbsent()
    .expect(button('Reconnect'))
    .toBeAbsent()
    .expectNone()
})

test('rejects relative paths and reconnects only the last path with the checked revision', () => {
  const path = HtmlLocator.role('textbox', { name: 'Absolute path on the server' })

  start()
    .resolve(CheckCheckout, report)
    .click(button('Reconnect'))
    .expect(path)
    .toHaveValue('/work/other')
    .type(path, 'relative')
    .expect(button('Confirm reconnect'))
    .toBeDisabled()
    .type(path, '/work/current')
    .click(button('Confirm reconnect'))
    .expectExact(
      issued(
        ApplyCheckoutRepair.make({
          id,
          revision: 'r1',
          action: { _tag: 'Reconnect', path: '/work/current' },
        }),
      ),
    )
    .fail(ApplyCheckoutRepair, new WorkspaceError({ reason: 'WorktreeConflict' }))
    .expect(button('Reconnect'))
    .toBeAbsent()
    .click(button('Check again'))
    .resolve(CheckCheckout, {
      ...report,
      revision: 'r2',
      failure: 'WorktreeMissing',
      head: null,
      remote: null,
    })
    .expect(button('Use commit'))
    .toBeAbsent()
    .expect(button('Use remote-tracking ref'))
    .toBeAbsent()
    .click(button('Restore worktree'))
    .click(button('Confirm restore'))
    .expectExact(
      issued(ApplyCheckoutRepair.make({ id, revision: 'r2', action: { _tag: 'Restore' } })),
    )
})

test('does not offer a repair for another thread or an unavailable model', () => {
  start()
    .resolve(CheckCheckout, { ...report, id: ThreadId.make('different') })
    .expect(button('Use commit'))
    .toBeAbsent()
    .click(button('Check again'))
    .resolve(CheckCheckout, { ...report, failure: 'ModelUnavailable' })
    .expect(HtmlLocator.role('button'))
    .toBeAbsent()
})
