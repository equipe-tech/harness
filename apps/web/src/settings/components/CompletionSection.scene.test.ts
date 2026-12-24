import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { issued } from '../../app-scene.test-utils.ts'
import {
  CompletionSectionNoDeps,
  PreviewCompletion,
  SetCompletionPolicy,
} from './CompletionSection.ts'

const off = { inactivityDays: null, merged: false, suggestClosed: false }
const global = { project: null, revision: 'base', policy: off, inherited: off }
const project = '/work/ledger'
const inherited = { inactivityDays: 7, merged: true, suggestClosed: false }
const local = { project, revision: 'base:local', policy: null, inherited }
const live = { project: null, live: true }
const days = HtmlLocator.label('Days of inactivity')
const inherit = HtmlLocator.role('switch', { name: 'Use global rules' })
const merge = HtmlLocator.role('switch', { name: 'Complete on merge' })
const closed = HtmlLocator.role('switch', { name: 'Suggest on close' })
const save = HtmlLocator.role('button', { name: 'Save rules' })
const preview = HtmlLocator.role('button', { name: 'Preview' })
const results = HtmlLocator.role('list', { name: 'Completion preview' })
const alert = HtmlLocator.role('alert')

test('previews the last edit and renders decisions and holds only for the current draft', () => {
  const earlier = issued(
    PreviewCompletion.make({
      project: null,
      revision: 'base',
      policy: { inactivityDays: 14, merged: true, suggestClosed: true },
    }),
  )

  HtmlScene.start(CompletionSectionNoDeps, live)
    .loaded('completion', global)
    .expect(save)
    .toBeDisabled()
    .expect(inherit)
    .toBeAbsent()
    .click(merge)
    .click(closed)
    .type(days, '3651')
    .expect(save)
    .toBeDisabled()
    .expect(preview)
    .toBeDisabled()
    .type(days, '14')
    .click(preview)
    .expectExact(earlier)
    .keepPending(PreviewCompletion)
    .type(days, '3')
    .click(preview)
    .expectExact(
      earlier,
      issued(
        PreviewCompletion.make({
          project: null,
          revision: 'base',
          policy: { inactivityDays: 3, merged: true, suggestClosed: true },
        }),
      ),
    )
    .resolve(earlier, [
      { id: ThreadId.make('old'), title: 'Old', outcome: 'Complete', reason: 'Merged' },
    ])
    .expect(results)
    .toBeAbsent()
    .resolve(PreviewCompletion, [
      { id: ThreadId.make('one'), title: 'API', outcome: 'Complete', reason: 'Merged' },
      { id: ThreadId.make('two'), title: 'UI', outcome: 'Hold', reason: 'Unread result' },
      { id: ThreadId.make('three'), title: 'Docs', outcome: 'Suggest', reason: 'Closed' },
    ])
    .expect(results)
    .toHaveText(/API.*Merged.*Complete.*UI.*Unread result.*Hold.*Docs.*Closed.*Suggest/u)
    .type(days, '')
    .expect(results)
    .toBeAbsent()
    .click(save)
    .expectExact(
      issued(
        SetCompletionPolicy.make({
          project: null,
          revision: 'base',
          policy: { inactivityDays: null, merged: true, suggestClosed: true },
        }),
      ),
    )
})

test('overrides inherited rules, waits for confirmation and uses the returned revision to restore inheritance', () => {
  const override = { project, revision: 'base:next', policy: off, inherited }

  HtmlScene.start(CompletionSectionNoDeps, { project, live: true })
    .loaded('completion', local)
    .expect(days)
    .toHaveValue('7')
    .expect(merge)
    .toBeDisabled()
    .click(inherit)
    .click(merge)
    .type(days, '')
    .click(save)
    .expectExact(
      issued(
        SetCompletionPolicy.make({
          project,
          revision: 'base:local',
          policy: { inactivityDays: null, merged: false, suggestClosed: false },
        }),
      ),
    )
    .expect(HtmlLocator.role('status'))
    .toHaveText('Saving…')
    .expect(inherit)
    .toBeDisabled()
    .resolve(SetCompletionPolicy, override)
    .loaded('completion', override)
    .expect(HtmlLocator.role('status'))
    .toHaveText('Saved')
    .expect(save)
    .toBeDisabled()
    .click(inherit)
    .expect(days)
    .toHaveValue('7')
    .click(preview)
    .expectExact(issued(PreviewCompletion.make({ project, revision: 'base:next', policy: null })))
    .resolve(PreviewCompletion, [])
    .click(save)
    .expectExact(issued(SetCompletionPolicy.make({ project, revision: 'base:next', policy: null })))
    .fail(SetCompletionPolicy, new WorkspaceError({ reason: 'Busy' }))
    .expect(alert)
    .toExist()
    .expect(save)
    .toBeDisabled()
})

test('rejects another scope’s query and late save even with the same revision', () => {
  const other = { ...local, project: '/work/atlas', policy: off }

  HtmlScene.start(CompletionSectionNoDeps, { project, live: true })
    .loaded('completion', local)
    .click(inherit)
    .type(days, '20')
    .click(save)
    .keepPending(SetCompletionPolicy)
    .props({ project: other.project, live: true })
    .loaded('completion', local)
    .expect(days)
    .toBeAbsent()
    .loaded('completion', other)
    .type(days, '4')
    .resolve(SetCompletionPolicy, {
      ...local,
      revision: 'new',
      policy: { ...inherited, inactivityDays: 20 },
    })
    .expect(days)
    .toHaveValue('4')
    .click(save)
    .expectExact(
      issued(
        SetCompletionPolicy.make({
          project: '/work/atlas',
          revision: 'base:local',
          policy: { inactivityDays: 4, merged: false, suggestClosed: false },
        }),
      ),
    )
    .resolve(SetCompletionPolicy, { ...other, project, revision: 'new' })
    .expect(alert)
    .toExist()
})

test('never rebases a draft onto a refreshed revision or submits during refresh or read-only mode', () => {
  const target = { project: null, revision: 'base' }

  Story.start(CompletionSectionNoDeps, live)
    .loaded('completion', global)
    .send({ _tag: 'EditedRule', ...target, change: { days: '5' } })
    .loaded('completion', global, { waiting: true })
    .send({ _tag: 'RequestedSave', ...target })
    .expectNone()
    .loaded('completion', global)
    .props({ project: null, live: false })
    .send({ _tag: 'RequestedSave', ...target })
    .expectNone()
    .props(live)
    .loaded('completion', { ...global, revision: 'new', policy: inherited })
    .send({ _tag: 'RequestedSave', ...target })
    .expectNone()
    .send({ _tag: 'RequestedSave', project: null, revision: 'new' })
    .expectNone()
})
