import { beforeAll, expect, test } from 'bun:test'

import { Effect } from 'effect'

import { heldWaitsSql } from './background-waits.ts'
import { withJournal } from './workspace-change-journal.fixture.ts'

test('the wait names of a thread list walk its runs once and compare its inputs without a rescan', () =>
  withJournal((_read, db) =>
    Effect.sync(() => {
      const steps = db
        .query<{ readonly detail: string }, []>(
          `EXPLAIN QUERY PLAN SELECT ${heldWaitsSql('t.id')} FROM threads t`,
        )
        .all()
        .map(({ detail }) => detail)

      expect(steps.filter((step) => step === 'RECURSIVE STEP')).toHaveLength(1)
      expect(steps.filter((step) => step.includes('LIST SUBQUERY'))).toEqual([])
    }),
  ))

const decide = `
  const { Database } = await import('bun:sqlite')
  const { wakeDecision } = await import(${JSON.stringify(import.meta.resolve('./outcome-wakes.ts'))})
  const db = new Database(process.argv[1], { readonly: true })
  console.log(JSON.stringify(db.query('SELECT * FROM (' + wakeDecision('?1') + ')').get('corrupt')))
`

const failure = { reason: 'OutputLimitReached', message: 'Incomplete.' }

const stoppedBeforeStart = [
  { _tag: 'InputQueued', inputId: 'start' },
  { _tag: 'InputAccepted', inputId: 'start', runId: 'own' },
  { _tag: 'RunEnded', runId: 'own' },
  { _tag: 'InputQueued', inputId: 'incoming', origin: { kind: 'Request' } },
  { _tag: 'RunEnded', runId: 'request', failure },
  { _tag: 'InputAccepted', inputId: 'incoming', runId: 'request' },
  { _tag: 'RunEnded', runId: 'request', failure },
]

let decided: { readonly stdout: string; readonly signal: string | number | undefined } | undefined

beforeAll(
  () =>
    withJournal((_read, db) =>
      Effect.sync(() => {
        const add = db.query(
          "INSERT INTO thread_events (thread_id, sequence, payload) VALUES ('corrupt', ?, ?)",
        )

        stoppedBeforeStart.forEach((event, index) => add.run(index + 1, JSON.stringify(event)))

        const child = Bun.spawnSync([process.execPath, '--eval', decide, db.filename], {
          timeout: 5000,
          killSignal: 'SIGKILL',
        })

        decided = { stdout: child.stdout.toString().trim(), signal: child.signalCode }
      }),
    ),
  15_000,
)

test('a request run that is stored as stopped before it started ends the walk and holds the wake', () => {
  expect(decided).toEqual({
    stdout: '{"succeeded":0,"outcomes":0,"waits":0}',
    signal: undefined,
  })
})
