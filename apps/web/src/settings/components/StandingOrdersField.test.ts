import { expect, test } from 'bun:test'

import { standingOrdersLimit } from '@harness/contracts/captain'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import {
  KeepOrdersDraft,
  LoadOrdersDraft,
  RefreshStandingOrders,
  SaveStandingOrders,
} from '../standing-orders.ts'
import type { OrdersDraft } from '../standing-orders.ts'
import { StandingOrdersFieldNoDeps } from './StandingOrdersField.ts'

const field = HtmlLocator.role('textbox', { name: 'Standing orders' })
const save = HtmlLocator.role('button', { name: 'Save standing orders' })
const saved = { text: 'Use Effect.', revision: 1 }
const elsewhere = { text: 'Use Bun.', revision: 2 }

const opened = (draft: OrdersDraft | null = null) =>
  HtmlScene.start(StandingOrdersFieldNoDeps, { project: '/work/harness', live: true })
    .resolve(LoadOrdersDraft, draft)
    .loaded('orders', saved)

const typed = (view: ReturnType<typeof opened>, text: string) =>
  view.type(field, text).resolve(KeepOrdersDraft, Component.noop)

const lastArgs = (view: ReturnType<typeof opened>) => view.pending.at(-1)?.command.args

test('text typed during a save stays and saves over the revision that the save returned', () => {
  const view = typed(opened(), 'First').click(save).expectExact(SaveStandingOrders)

  view
    .keepPending(SaveStandingOrders)
    .type(field, 'Second')
    .resolve(KeepOrdersDraft, Component.noop)
    .resolve(SaveStandingOrders, { text: 'First', revision: 2 })
    .loaded('orders', { text: 'First', revision: 2 })

  expect(lastArgs(view)).toEqual({
    project: '/work/harness',
    draft: { text: 'Second', revision: 2 },
  })

  view.resolve(KeepOrdersDraft, Component.noop).expect(field).toHaveValue('Second').click(save)

  expect(lastArgs(view)).toEqual({ project: '/work/harness', text: 'Second', revision: 2 })

  view.expectExact(SaveStandingOrders)
})

test('orders changed elsewhere keep the text until the user picks one side', () => {
  const conflicted = () =>
    typed(opened(), 'Mine')
      .click(save)
      .fail(SaveStandingOrders, new WorkspaceError({ reason: 'StandingOrdersChanged' }))
      .loaded('orders', elsewhere)
      .expect(field)
      .toHaveValue('Mine')
      .expect(save)
      .toBeAbsent()

  conflicted()
    .click(HtmlLocator.role('button', { name: 'Load saved orders' }))
    .resolve(KeepOrdersDraft, Component.noop)
    .expect(field)
    .toHaveValue('Use Bun.')

  const kept = conflicted()
    .click(HtmlLocator.role('button', { name: 'Keep my text' }))
    .resolve(KeepOrdersDraft, Component.noop)
    .click(save)

  expect(lastArgs(kept)).toEqual({ project: '/work/harness', text: 'Mine', revision: 2 })

  kept.expectExact(SaveStandingOrders)
})

test('an unsaved draft from an earlier visit returns and conflicts with newer saved orders', () => {
  opened({ text: 'Earlier', revision: 0 })
    .expect(field)
    .toHaveValue('Earlier')
    .expect(HtmlLocator.role('alert'))
    .toHaveText('These orders changed elsewhere. Your text is still here.')
})

test('orders over the limit stay in the field and cannot be saved', () => {
  typed(opened(), 'a'.repeat(standingOrdersLimit + 1))
    .expect(Locator.text('1 character over the limit of 8,000'))
    .toExist()
    .expect(save)
    .toBeDisabled()
})

test('a failed read after a refusal offers only a retry and never the stale orders', () => {
  const load = HtmlLocator.role('button', { name: 'Load saved orders' })

  const view = typed(opened(), 'Mine')
    .click(save)
    .fail(SaveStandingOrders, new WorkspaceError({ reason: 'StandingOrdersChanged' }))
    .loadFailed('orders', new WorkspaceError({ reason: 'Unavailable' }))
    .expect(load)
    .toBeAbsent()
    .expect(HtmlLocator.role('button', { name: 'Keep my text' }))
    .toBeAbsent()
    .expect(Locator.text('Use Effect.'))
    .toBeAbsent()
    .expect(field)
    .toHaveValue('Mine')
    .click(HtmlLocator.role('button', { name: 'Try again' }))
    .resolve(RefreshStandingOrders, Component.noop)
    .loaded('orders', elsewhere)
    .expect(load)
    .toExist()

  expect(view.pending).toEqual([])
})

test('a conflict does not call the text safe when the browser could not keep it', () => {
  opened({ text: 'Earlier', revision: 0 })
    .type(field, 'Later')
    .fail(KeepOrdersDraft, 'Unsaved')
    .expect(HtmlLocator.role('alert'))
    .toHaveText(
      'These orders changed elsewhere. Not saved. Leaving this page may lose your latest changes.',
    )
})

test('an edit after a save that landed without a reply builds on the saved revision', () => {
  const view = typed(opened(), 'Mine')
    .click(save)
    .fail(SaveStandingOrders, new WorkspaceError({ reason: 'Unavailable' }))
    .loaded('orders', { text: 'Mine', revision: 2 })
    .type(field, 'Mine too')

  expect(lastArgs(view)).toMatchObject({ draft: { text: 'Mine too', revision: 2 } })

  view.resolve(KeepOrdersDraft, Component.noop).expect(save).toExist()
})
