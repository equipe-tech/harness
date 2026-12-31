import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { readThreadMemory } from './memory-reader.ts'
import { runScenario, startProject } from './thread-starts.fixture.ts'

test('scoped decisions keep their full choice and condition within the memory note limit', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, thread } = yield* startProject
      const caller = yield* catalog.create(thread)
      const choice = 'c'.repeat(320)
      const appliesWhen = 'a'.repeat(320)
      const instead = 'i'.repeat(320)

      yield* catalog.decisions.configure({
        version: 'initial',
        observer: { enabled: true, model: 'observer', thinking: 'low' },
      })

      yield* catalog.memory.update({
        project: thread.project,
        version: 'initial',
        change: {
          _tag: 'Save',
          id: null,
          note: { kind: 'Preference', topic: 'Units', text: 'Prefer metric.', source: null },
        },
      })

      {
        using db = new Database(filename)

        db.run(
          `INSERT INTO project_decisions (project,number,choice,applies_when,instead,why,created_at)
            VALUES (?,1,?,?,?,?,0),(?,2,'Keep labels short.',NULL,NULL,NULL,0)`,
          [thread.project, choice, appliesWhen, instead, '🧪'.repeat(160), thread.project],
        )
      }

      const memory = yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
        readThreadMemory(sql, caller),
      ).pipe(Effect.provide(threadDatabaseReader(filename)))

      expect(memory?.entries.map(({ topic, text }) => ({ topic, text }))).toEqual([
        { topic: 'Units', text: 'Prefer metric.' },
        {
          topic: 'D1',
          text: `${choice} Applies when: ${appliesWhen} Instead of: ${instead} Why: ${'🧪'.repeat(102)}…`,
        },
        { topic: 'D2', text: 'Keep labels short.' },
      ])
    }),
  ))
