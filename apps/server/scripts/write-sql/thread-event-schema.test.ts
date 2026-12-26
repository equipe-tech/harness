import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { applyArm, readCensus } from './thread-event-schema.ts'
import type { Arm } from './thread-event-schema.ts'

const database = () => {
  const db = new Database(':memory:')

  db.exec(`
    CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT);
    CREATE TABLE totals (thread_id TEXT PRIMARY KEY, events INTEGER);
    CREATE TABLE log (note TEXT);
    CREATE INDEX plain ON thread_events (sequence);
    CREATE INDEX partial_plain ON thread_events (sequence) WHERE sequence > 5;
    CREATE INDEX ended ON thread_events (thread_id, payload)
      WHERE json_extract(payload, '$.tag') = 'Ended';
    CREATE TRIGGER count_ended AFTER INSERT ON thread_events
    WHEN EXISTS (
      SELECT 1 FROM thread_events INDEXED BY ended
      WHERE thread_id = NEW.thread_id AND json_extract(payload, '$.tag') = 'Ended'
    )
    BEGIN
      INSERT INTO totals VALUES (NEW.thread_id, 1)
        ON CONFLICT (thread_id) DO UPDATE SET events = events + 1;
    END;
    CREATE TRIGGER forget AFTER DELETE ON thread_events BEGIN DELETE FROM totals; END;
    CREATE TRIGGER log_total AFTER INSERT ON totals BEGIN INSERT INTO log VALUES ('total'); END;
    CREATE TRIGGER log_changed AFTER UPDATE ON totals BEGIN INSERT INTO log VALUES ('change'); END;
  `)

  return db
}

const eventTotal = (arm: Arm) => {
  using db = database()

  applyArm(db, arm)

  db.run("INSERT INTO thread_events VALUES ('a', 1, json_object('tag', 'Ended'))")

  return {
    indexes: readCensus(db).indexes.map(({ name }) => name),
    totals: db.query('SELECT events FROM totals').values(),
  }
}

test('the census separates partial JSON indexes and follows what each trigger can write', () => {
  using db = database()

  const { counts, indexes, triggers } = readCensus(db)

  expect(counts).toEqual({
    partial_json_indexes: 1,
    other_indexes: 2,
    triggers: 2,
    insert_triggers: 1,
    update_triggers: 0,
    delete_triggers: 1,
    triggers_on_other_tables: 2,
  })

  expect(indexes.find(({ name }) => name === 'ended')).toEqual({
    name: 'ended',
    class: 'partial-json',
    json_calls: 1,
    stores_payload: true,
    hinted_by: ['count_ended'],
  })

  expect(triggers[0]).toEqual({
    name: 'count_ended',
    timing: 'AFTER',
    action: 'INSERT',
    json_calls: 1,
    index_hints: ['ended'],
    writes: ['INSERT totals', 'UPDATE totals'],
    can_fire: ['log_total', 'log_changed'],
  })
})

test('an arm without JSON indexes keeps a hinted trigger working and keeps other indexes', () => {
  expect(eventTotal('no-indexes')).toEqual({
    indexes: ['plain', 'partial_plain'],
    totals: [[1]],
  })
})

test('an arm without triggers keeps every index and stops the projection', () => {
  expect(eventTotal('no-triggers')).toEqual({
    indexes: ['plain', 'partial_plain', 'ended'],
    totals: [],
  })
})
