import { test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { issued } from '../../app-scene.test-utils.ts'
import { ChangeQuotaResume, QuotaResumeNoDeps } from './QuotaResume.ts'

const target = { id: ThreadId.make('work'), runId: RunId.make('paused'), stopSequence: 12 }

const props = {
  ...target,
  model: 'claude-sonnet-4-6',
  provider: 'Claude',
  account: 'bound',
  now: 1000,
  blocked: false,
} as const

const full = { window: 'five_hour', observedAt: 900, resetsAt: 3000, usedPercent: 100 }
const other = { ...full, window: 'seven_day_opus', resetsAt: 9000 }
const account = { id: 'bound', label: 'Work', provider: 'Claude' } as const

const schedule = HtmlLocator.role('button', { name: 'Auto-resume after reset' })
const cancel = HtmlLocator.role('button', { name: 'Cancel auto-resume' })
const saving = HtmlLocator.role('button', { name: 'Saving…' })

test('schedules the last applicable reset for the failed run, not a different account or model', () => {
  HtmlScene.start(QuotaResumeNoDeps, props)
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
    .expect(saving)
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
    .expect(schedule)
    .toBeAbsent()
    .click(cancel)
    .expectExact(
      issued(ChangeQuotaResume.make({ ...target, change: { _tag: 'Cancel', token: 'saved' } })),
    )
    .expect(saving)
    .toBeDisabled(true)
})
