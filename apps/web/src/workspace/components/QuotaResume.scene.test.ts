import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { issued } from '../../app-scene.test-utils.ts'
import { noModelPreferences } from '../../settings/model-preferences.ts'
import { ChangeQuotaResume, ContinueOnModel, QuotaResumeNoDeps } from './QuotaResume.ts'

const target = { id: ThreadId.make('work'), runId: RunId.make('paused'), stopSequence: 12 }

const props = {
  ...target,
  model: 'claude-sonnet-4-6',
  provider: 'Claude',
  thinking: 'max',
  speed: 'standard',
  account: 'bound',
  now: 1000,
  blocked: false,
  retry: true,
  preferences: noModelPreferences,
} as const

const full = { window: 'five_hour', observedAt: 900, resetsAt: 3000, usedPercent: 100 }
const other = { ...full, window: 'seven_day_opus', resetsAt: 9000 }
const account = { id: 'bound', label: 'Work', provider: 'Claude' } as const

const schedule = HtmlLocator.role('button', { name: /^Resume / })
const cancel = HtmlLocator.role('button', { name: 'Don’t resume' })
const retry = HtmlLocator.role('button', { name: 'Retry' })
const addAccount = HtmlLocator.role('button', { name: 'Add Claude account' })

test('schedules the last applicable reset for the failed run, not a different account or model', () => {
  HtmlScene.start(QuotaResumeNoDeps, props)
    .keepPending('choices')
    .loaded('usage', {
      accounts: [
        { ...account, id: 'other', windows: [full] },
        { ...account, provider: 'Codex', windows: [full] },
        { ...account, windows: [other, { ...full, resetsAt: 999 }] },
      ],
    })
    .expect(schedule)
    .toBeAbsent()
    .loaded('usage', {
      accounts: [
        {
          ...account,
          windows: [other, full, { ...full, window: 'seven_day_sonnet', resetsAt: 7000 }],
        },
      ],
    })
    .click(schedule)
    .expectExact(
      issued(ChangeQuotaResume.make({ ...target, change: { _tag: 'Schedule', resetsAt: 7000 } })),
    )
    .expect(schedule)
    .toBeDisabled(true)
    .fail(ChangeQuotaResume, new WorkspaceError({ reason: 'Busy' }))
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(schedule)
    .toBeDisabled(false)
    .props({ ...props, now: 7000 })
    .expect(schedule)
    .toBeAbsent()
})

test('can cancel a restored schedule even after reset and without a current usage reading', () => {
  HtmlScene.start(QuotaResumeNoDeps, { ...props, schedule: { token: 'saved', resetsAt: 900 } })
    .keepPending('usage')
    .keepPending('choices')
    .expect(schedule)
    .toBeAbsent()
    .expect(HtmlLocator.role('status'))
    .toHaveText('Waiting for quota')
    .click(cancel)
    .expectExact(
      issued(ChangeQuotaResume.make({ ...target, change: { _tag: 'Cancel', token: 'saved' } })),
    )
    .expect(cancel)
    .toBeDisabled(true)
})

test('offers a retry when no blocking reset is known and asks the parent to add an account', () => {
  HtmlScene.start(QuotaResumeNoDeps, props)
    .keepPending('choices')
    .expect(retry)
    .toBeAbsent()
    .loaded('usage', { accounts: [{ ...account, windows: [{ ...full, usedPercent: 40 }] }] })
    .expect(HtmlLocator.role('status'))
    .toHaveText('Paused')
    .expect(schedule)
    .toBeAbsent()
    .expect(retry)
    .toBeDisabled(false)
    .props({ ...props, retry: false })
    .expect(retry)
    .toBeDisabled(true)
    .click(addAccount)
    .emitted({ _tag: 'RequestedAccount' })
})

const model = (id: string, provider: 'Claude' | 'Codex', thinkingLevels: Array<string>) => ({
  id,
  name: id.toUpperCase(),
  provider,
  thinkingLevels,
  speeds: ['standard', 'fast'],
})

const choices = {
  quotas: {},
  host: 'local',
  projects: [],
  model: 'claude-sonnet-4-6',
  thinking: 'medium',
  speed: 'standard',
}

test('continues the paused run on a connected model from the other provider', () => {
  const continueWith = HtmlLocator.role('button', { name: /^Continue with / })

  const models = [
    model('claude-sonnet-4-6', 'Claude', ['medium', 'max']),
    model('gpt-ignored', 'Codex', ['low']),
    model('gpt-picked', 'Codex', ['medium', 'xhigh']),
  ]

  const scene = HtmlScene.start(QuotaResumeNoDeps, {
    ...props,
    speed: 'fast',
    preferences: { default: null, picker: ['claude-sonnet-4-6', 'gpt-picked'] },
  })
    .keepPending('usage')
    .loaded('choices', { ...choices, models, accounts: [account] })
    .expect(continueWith)
    .toBeAbsent()
    .loaded('choices', {
      ...choices,
      models,
      accounts: [account, { ...account, id: 'chatgpt', provider: 'Codex' }],
    })
    .expect(continueWith)
    .toHaveText('Continue with GPT-PICKED')
    .click(continueWith)

  const original = scene.pending.at(-1)?.command.args

  expect(original).toEqual({
    ...target,
    inputId: expect.any(String),
    model: 'gpt-picked',
    thinking: 'medium',
    speed: 'fast',
  })

  scene
    .expect(continueWith)
    .toBeDisabled(true)
    .fail(ContinueOnModel, new WorkspaceError({ reason: 'Busy' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Could not continue with the other model. Try again.')
    .expect(continueWith)
    .toBeDisabled(false)
    .click(continueWith)
    .fail(ContinueOnModel, new WorkspaceError({ reason: 'BranchMissing' }))
    .expect(HtmlLocator.role('group', { name: 'Checkout recovery' }))
    .toExist()
    .click(continueWith)
    .expectExact(ContinueOnModel)

  expect(scene.pending.at(-1)?.command.args).toEqual(original)
})

test('a pause of the team limit names it, resumes at its own reset and can continue at once', () => {
  const teamLimit = { percent: 80, account: 'bound', window: 'five_hour', resetsAt: 3000 }

  HtmlScene.start(QuotaResumeNoDeps, { ...props, teamLimit })
    .keepPending('choices')
    .loaded('usage', { accounts: [{ ...account, windows: [{ ...full, usedPercent: 85 }] }] })
    .expect(Locator.text('Team limit of 80% reached'))
    .toExist()
    .expect(HtmlLocator.role('button', { name: 'Continue' }))
    .toBeDisabled(false)
    .click(schedule)
    .expectExact(
      issued(ChangeQuotaResume.make({ ...target, change: { _tag: 'Schedule', resetsAt: 3000 } })),
    )
})
