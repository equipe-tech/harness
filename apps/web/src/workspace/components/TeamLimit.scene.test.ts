import { test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { TeamLimit } from '@harness/contracts/team-limit'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { ReturnFocus } from '#components/ReturnFocus'

import { ChangePauses, TeamLimitNoDeps } from './TeamLimit.ts'

const api = ThreadId.make('api')
const web = ThreadId.make('web')
const review = ThreadId.make('review')

const member = (thread: ThreadId, account: string, model = 'gpt') => ({ thread, account, model })

const paused = (thread: ThreadId, change: Partial<TeamLimit['paused'][number]> = {}) => ({
  thread,
  runId: RunId.make('run'),
  stopSequence: 4,
  percent: 80,
  account: 'work',
  window: 300,
  resetsAt: 9000,
  ...change,
})

const limit: TeamLimit = {
  percent: 80,
  members: [member(api, 'work'), member(web, 'work'), member(review, 'max', 'claude-opus-4-8')],
  paused: [],
}

const props = {
  limit,
  members: [
    { id: api, provider: 'Codex' },
    { id: web, provider: 'Codex' },
    { id: review, provider: 'Claude' },
  ],
  now: 1000,
  blocked: false,
} as const

const windowAt = (usedPercent: number, window: number | string = 300) => ({
  window,
  usedPercent,
  observedAt: 900,
  resetsAt: 9000,
})

const usage = (codex: ReadonlyArray<ReturnType<typeof windowAt>>, claude = [windowAt(5)]) => ({
  accounts: [
    { id: 'work', label: 'Work', provider: 'Codex' as const, windows: codex },
    { id: 'max', label: 'Max', provider: 'Claude' as const, windows: claude },
  ],
})

const scene = (change: Partial<TeamLimit> = {}) =>
  HtmlScene.start(TeamLimitNoDeps, { ...props, limit: { ...limit, ...change } })

const team = HtmlLocator.role('group', { name: 'Plan limit' })
const ofCodex = HtmlLocator.role('group', { name: /^2 agents paused at 80% of the Codex 5-hour/u })
const ofClaude = HtmlLocator.role('group', { name: /^1 agent paused at 80% of the Claude 5-hour/u })
const resume = HtmlLocator.role('button', { name: 'Continue' })
const schedule = HtmlLocator.role('button', { name: /^Resume / })
const cancel = HtmlLocator.role('button', { name: /^Don’t resume/ })
const alert = HtmlLocator.role('alert')

test.each([
  [69, ''],
  [70, 'Codex 5-hour limit: 70% used by your whole account. The team pauses at 80%.'],
  [80, 'Codex 5-hour limit: 80% used by your whole account. New team work pauses.'],
])('with %d%% of the account used, the channel says "%s" once', (used, text) => {
  scene()
    .loaded('usage', usage([windowAt(used)]))
    .expect(team)
    .toHaveText(text)
})

test('an account without a window says that its agents do not pause, and another family counts for nobody', () => {
  scene()
    .loaded('usage', usage([], [windowAt(5), windowAt(99, 'seven_day_sonnet')]))
    .expect(team)
    .toHaveText('Codex has not reported a plan limit, so its agents do not pause.')
})

test('Continue and Resume act on every agent of the paused account and on no other', () => {
  const codex = [paused(api), paused(web)]
  const claude = paused(review, { account: 'max', window: 'five_hour' })

  const panel = scene({ paused: [...codex, claude] })
    .mounted(ofCodex, ReturnFocus)
    .mounted(ofClaude, ReturnFocus)
    .keepPending('usage')
    .expect(HtmlLocator.role('status'))
    .toHaveText(/^2 agents paused at 80% of the Codex 5-hour limit\. Resets at .* 1 agent paused/u)

  panel
    .click(Locator.inside(ofCodex, resume))
    .expectExact(ChangePauses.make({ action: 'Continue', members: codex }))
    .expect(Locator.inside(ofCodex, resume))
    .toHaveAttribute('aria-busy', 'true')
    .resolve(ChangePauses, ['["web",4,null]'])
    .expect(alert)
    .toHaveText('Could not continue 1 agent. Try again.')
    .click(Locator.inside(ofClaude, schedule))
    .expectExact(ChangePauses.make({ action: 'Schedule', members: [claude] }))
    .resolve(ChangePauses, [])
})

test('a scheduled resume can be cancelled, and a passed reset leaves only Continue', () => {
  const saved = paused(api, { schedule: { token: 'saved', resetsAt: 9000 } })

  scene({ paused: [saved] })
    .mounted(ReturnFocus)
    .keepPending('usage')
    .click(cancel)
    .expectExact(ChangePauses.make({ action: 'Cancel', members: [saved] }))
    .resolve(ChangePauses, [])
    .props({ ...props, now: 9000, limit: { ...limit, paused: [paused(api)] } })
    .expect(schedule)
    .toBeAbsent()
    .expect(resume)
    .toExist()
})

test('a failure stays with its agent while the others continue and while another account changes', () => {
  const codex = [paused(api), paused(web)]
  const claude = paused(review, { account: 'max', window: 'five_hour' })
  const ofWeb = HtmlLocator.role('group', { name: /^1 agent paused at 80% of the Codex/u })

  scene({ paused: [...codex, claude] })
    .mounted(ofCodex, ReturnFocus)
    .mounted(ofClaude, ReturnFocus)
    .keepPending('usage')
    .click(Locator.inside(ofCodex, resume))
    .resolve(ChangePauses, ['["web",4,null]'])
    .expect(Locator.inside(ofCodex, resume))
    .toHaveAttribute('aria-disabled', 'true')
    .props({ ...props, limit: { ...limit, paused: [paused(web)] } })
    .expect(Locator.inside(ofWeb, alert))
    .toHaveText('Could not continue 1 agent. Try again.')
    .click(Locator.inside(ofWeb, resume))
    .expectExact(ChangePauses.make({ action: 'Continue', members: [paused(web)] }))
    .expect(alert)
    .toBeAbsent()
    .resolve(ChangePauses, [])
})

test('each row states the share and the time that are true for its agents', () => {
  const day = 86_400_000

  scene({
    paused: [
      paused(api),
      paused(web, { percent: 70 }),
      paused(review, { account: 'max', schedule: { token: 'saved', resetsAt: 5 * day } }),
    ],
  })
    .keepPending('usage')
    .expect(HtmlLocator.role('group', { name: /^1 agent paused at 80% .* Resets at /u }))
    .toExist()
    .expect(HtmlLocator.role('group', { name: /^1 agent paused at 70% .* Resets at /u }))
    .toExist()
    .expect(HtmlLocator.role('group', { name: /^1 agent paused at 80% .* Resumes (?!at)/u }))
    .toExist()
})

test('a reading that is missing, expired or ahead of the clock of the browser makes no false claim', () => {
  const missing = { accounts: usage([]).accounts.map((entry) => ({ ...entry, windows: null })) }

  scene()
    .loaded('usage', missing)
    .expect(team)
    .toHaveText('')
    .loaded('usage', usage([{ ...windowAt(90), resetsAt: 999 }]))
    .expect(team)
    .toHaveText('')
    .loaded('usage', usage([{ ...windowAt(72), observedAt: 1500 }]))
    .expect(team)
    .toHaveText(/^Codex 5-hour limit: 72% used/u)
})
