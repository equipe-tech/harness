import type { Database } from 'bun:sqlite'

type SchemaObject = {
  readonly type: 'table' | 'index' | 'trigger' | 'view'
  readonly name: string
  readonly target: string
  readonly sql: string
}

type SchemaTrigger = SchemaObject & { readonly hints: ReadonlyArray<string> }

const indexHint = /\s+INDEXED\s+BY\s+"?(\w+)"?/giu
const jsonCall = /\bjson\w*\(/giu
const triggerEvent = /\b(BEFORE|AFTER)\s+(INSERT|UPDATE|DELETE)\b/iu

const writeTargets = [
  { action: 'INSERT', pattern: /\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+"?(\w+)"?/giu },
  { action: 'UPDATE', pattern: /\bINSERT\s+INTO\s+"?(\w+)"?[^;]*?\bDO\s+UPDATE\s+SET\b/giu },
  { action: 'UPDATE', pattern: /\bUPDATE\s+(?!SET\b|OF\b|ON\b)"?(\w+)"?/giu },
  { action: 'DELETE', pattern: /\bDELETE\s+FROM\s+"?(\w+)"?/giu },
]

const captured = (sql: string, pattern: RegExp) => [
  ...new Set([...sql.matchAll(pattern)].map(([, name = '']) => name)),
]

const jsonCalls = (sql: string) => sql.match(jsonCall)?.length ?? 0

const schemaObjects = (db: Database) =>
  db
    .query<SchemaObject, []>(
      'SELECT type, name, tbl_name AS target, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid',
    )
    .all()

const schemaTriggers = (objects: ReadonlyArray<SchemaObject>) =>
  objects.flatMap((trigger) =>
    trigger.type === 'trigger' ? [{ ...trigger, hints: captured(trigger.sql, indexHint) }] : [],
  )

const eventIndexes = (db: Database, objects: ReadonlyArray<SchemaObject>) => {
  const partial = new Set(
    db
      .query<{ name: string }, []>(
        "SELECT name FROM pragma_index_list('thread_events') WHERE partial = 1",
      )
      .all()
      .map(({ name }) => name),
  )

  return objects.flatMap(({ type, target, name, sql }) =>
    type === 'index' && target === 'thread_events'
      ? [{ name, sql, class: partial.has(name) && jsonCalls(sql) > 0 ? 'partial-json' : 'other' }]
      : [],
  )
}

export const removeIndexHints = (sql: string) => sql.replaceAll(indexHint, '')

const triggerFacts = (trigger: SchemaTrigger, objects: ReadonlyArray<SchemaObject>) => {
  const [, timing = 'BEFORE', action = 'UNKNOWN'] = triggerEvent.exec(trigger.sql) ?? []

  const writes = writeTargets.flatMap((write) =>
    captured(trigger.sql, write.pattern).map((table) => ({ action: write.action, table })),
  )

  const cascades = objects.filter(
    ({ type, target, sql }) =>
      type === 'trigger' &&
      writes.some(
        (write) =>
          write.table === target && triggerEvent.exec(sql)?.[2]?.toUpperCase() === write.action,
      ),
  )

  return {
    name: trigger.name,
    timing: timing.toUpperCase(),
    action: action.toUpperCase(),
    json_calls: jsonCalls(trigger.sql),
    index_hints: trigger.hints,
    writes: writes.map((write) => `${write.action} ${write.table}`),
    can_fire: cascades.map(({ name }) => name),
  }
}

export const readCensus = (db: Database) => {
  const objects = schemaObjects(db)
  const allTriggers = schemaTriggers(objects)

  const triggers = allTriggers.flatMap((trigger) =>
    trigger.target === 'thread_events' ? [triggerFacts(trigger, objects)] : [],
  )

  const indexes = eventIndexes(db, objects).map(({ sql, ...index }) => ({
    ...index,
    json_calls: jsonCalls(sql),
    stores_payload: /,\s*payload\s*\)/iu.test(sql),
    hinted_by: allTriggers.flatMap(({ name, hints }) => (hints.includes(index.name) ? [name] : [])),
  }))

  const partialJson = indexes.filter((index) => index.class === 'partial-json').length
  const firedBy = (action: string) => triggers.filter((trigger) => trigger.action === action).length

  return {
    counts: {
      partial_json_indexes: partialJson,
      other_indexes: indexes.length - partialJson,
      triggers: triggers.length,
      insert_triggers: firedBy('INSERT'),
      update_triggers: firedBy('UPDATE'),
      delete_triggers: firedBy('DELETE'),
      triggers_on_other_tables: allTriggers.length - triggers.length,
    },
    indexes,
    triggers,
  }
}

export const arms = [
  'product',
  'product-repeat',
  'unhinted',
  'no-indexes',
  'no-triggers',
  'neither',
] as const

export type Arm = (typeof arms)[number]

export const armSchemas = {
  product: { hints: true, indexes: true, triggers: true },
  'product-repeat': { hints: true, indexes: true, triggers: true },
  unhinted: { hints: false, indexes: true, triggers: true },
  'no-indexes': { hints: false, indexes: false, triggers: true },
  'no-triggers': { hints: false, indexes: true, triggers: false },
  neither: { hints: false, indexes: false, triggers: false },
}

const replaceTriggers = (db: Database, triggers: ReadonlyArray<SchemaObject>, keep: boolean) => {
  for (const { name } of triggers) {
    db.run(`DROP TRIGGER "${name}"`)
  }

  if (keep) {
    for (const { sql } of triggers) {
      db.run(removeIndexHints(sql))
    }
  }
}

const verifyHints = (objects: ReadonlyArray<SchemaObject>) => {
  const names = new Set(objects.map(({ name }) => name))

  const broken = objects.filter(({ sql }) =>
    captured(sql, indexHint).some((index) => !names.has(index)),
  )

  if (broken.length > 0) {
    throw new Error(`Dropped index required by ${broken.map(({ name }) => name).join(', ')}`)
  }
}

export const applyArm = (db: Database, arm: Arm) => {
  const { hints, indexes, triggers } = armSchemas[arm]
  const objects = schemaObjects(db)

  const dropped = indexes
    ? []
    : eventIndexes(db, objects).filter((index) => index.class === 'partial-json')

  db.transaction(() => {
    if (!hints) {
      verifyHints(objects)

      const byTable = Map.groupBy(schemaTriggers(objects), (trigger) => trigger.target)

      for (const [target, group] of byTable) {
        if (target === 'thread_events') {
          replaceTriggers(db, group, triggers)
        } else if (group.some((trigger) => trigger.hints.length > 0)) {
          replaceTriggers(db, group, true)
        }
      }
    }

    for (const { name } of dropped) {
      db.run(`DROP INDEX "${name}"`)
    }

    verifyHints(schemaObjects(db))
  })()
}
