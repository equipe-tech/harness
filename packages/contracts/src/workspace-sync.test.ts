import { expect, test } from 'bun:test'

import { Effect, Schema } from 'effect'

import { ThreadId } from './ids.ts'
import {
  applyWorkspaceFrame,
  confirmWorkspaceFrame,
  threadDelta,
  WireWorkspace,
  workspaceProof,
} from './workspace-sync.ts'
import type { ThreadSummary } from './workspace-sync.ts'

const thread = (id: string): ThreadSummary => ({
  id: ThreadId.make(id),
  project: '/work',
  projectName: 'Work',
  title: id,
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
})

const a = thread('a')
const b = thread('b')
const c = thread('c')
const d = { ...thread('d'), pinnedAt: 1 }
const e = thread('e')
const from = { epoch: 'run', sequence: 7, fingerprint: 'before' }
const cursor = { epoch: 'run', sequence: 8, fingerprint: 'after' }
const workspace = { preview: false, threads: [a, b, c, d], archiveRevision: 3 }
const held = { workspace, cursor: from }
const decode = Schema.decodeUnknownSync(WireWorkspace)

test('starts with a full snapshot and clears the cursor when a legacy server replaces it', () => {
  const state = applyWorkspaceFrame(
    undefined,
    decode({ ...workspace, sync: { _tag: 'Snapshot', cursor: from } }),
  )

  expect(state).toEqual(held)

  const legacy = { threads: [b], preview: true }
  const replaced = applyWorkspaceFrame(state, decode(legacy))

  expect(replaced).toEqual({ workspace: legacy, cursor: undefined })
  expect(replaced?.workspace.threads[0]).toBe(state?.workspace.threads[1])

  expect(
    applyWorkspaceFrame(replaced, {
      ...legacy,
      threads: [],
      sync: { _tag: 'Synchronized', cursor: from },
    }),
  ).toBeUndefined()
})

test('sends only complete upserts and their final positions across a move, insert and removal', () => {
  const unpinned = thread('d')
  const next = { threads: [unpinned, { ...a }, e, { ...c }], preview: true }

  expect(threadDelta(workspace.threads, next.threads)).toEqual({
    threads: [unpinned, e],
    removals: [b.id],
    indices: [0, 2],
  })

  const applied = applyWorkspaceFrame(
    held,
    decode({
      preview: true,
      threads: [unpinned, e],
      sync: { _tag: 'Delta', from, cursor, removals: [b.id], indices: [0, 2] },
    }),
  )

  expect(applied).toEqual({ workspace: next, cursor })
  expect(applied?.workspace.threads[1]).toBe(a)
  expect(applied?.workspace.threads[3]).toBe(c)
  expect(applied?.workspace.threads[0]).not.toHaveProperty('pinnedAt')
})

test('metadata-only deltas and exact resume acknowledgments use the current frame metadata', () => {
  const next = { ...workspace, archiveRevision: 5 }

  expect(threadDelta(workspace.threads, next.threads)).toEqual({
    threads: [],
    removals: [],
    indices: [],
  })

  const applied = applyWorkspaceFrame(held, {
    preview: false,
    archiveRevision: 5,
    threads: [],
    sync: { _tag: 'Delta', from, cursor, removals: [], indices: [] },
  })

  expect(applied).toEqual({ workspace: next, cursor })

  const resume = { preview: true, threads: [], sync: { _tag: 'Synchronized', cursor } } as const

  const confirmed = applyWorkspaceFrame(applied, resume)

  expect(confirmed).toEqual({ workspace: { threads: workspace.threads, preview: true }, cursor })
  expect(confirmed?.workspace.threads).toBe(workspace.threads)
  expect(applyWorkspaceFrame(undefined, resume)).toBeUndefined()
  expect(applyWorkspaceFrame(held, resume)).toBeUndefined()
  expect(applyWorkspaceFrame(applied, { ...resume, threads: [a] })).toBeUndefined()
})

test('a large replacement has no delta, and its snapshot reuses equal rows by id', () => {
  const next = { ...workspace, threads: [e, thread('f'), thread('g'), { ...a }] }

  expect(threadDelta(workspace.threads, next.threads)).toBeUndefined()

  const state = applyWorkspaceFrame(held, decode({ ...next, sync: { _tag: 'Snapshot', cursor } }))

  expect(state?.workspace.threads[3]).toBe(a)

  expect(
    applyWorkspaceFrame(state, { ...workspace, sync: { _tag: 'Snapshot', cursor: from } }),
  ).toBeUndefined()
})

test.each([
  { ...cursor, sequence: 9 },
  { ...cursor, epoch: 'restart' },
])('a snapshot crosses a cursor discontinuity %j', (changed) => {
  expect(
    applyWorkspaceFrame(held, { ...workspace, sync: { _tag: 'Snapshot', cursor: changed } }),
  ).toEqual({ workspace, cursor: changed })
})

const delta = { _tag: 'Delta', from, cursor, removals: [b.id], indices: [0, 2] } as const
const update = { preview: false, threads: [d, e], sync: delta }

test('only a verified resume can remove a thread created and deleted while offline', () =>
  Effect.gen(function* () {
    const offline = ThreadId.make('offline')
    const sync = { ...delta, removals: [b.id, offline] }
    const live = { ...update, sync }
    const proof = 'a8c3043e17139f1f927bba7174d191d815f8ba89ad96630ca310b49d825fbc96'
    const resume = { ...update, sync: { ...sync, proof } }

    expect(yield* confirmWorkspaceFrame(held, resume, true)).toEqual({
      workspace: { preview: false, threads: [d, a, e, c] },
      cursor,
    })

    expect(applyWorkspaceFrame(held, resume)).toBeUndefined()
    expect(yield* confirmWorkspaceFrame(held, live, false)).toBeUndefined()
    expect(yield* confirmWorkspaceFrame(held, live, true)).toBeUndefined()
    expect(yield* confirmWorkspaceFrame(held, resume, false)).toBeUndefined()

    const stale = { ...resume, threads: [d, { ...e, title: 'Stale' }] }
    const duplicate = { ...resume, sync: { ...resume.sync, removals: [b.id, offline, offline] } }
    const conflict = { ...resume, sync: { ...resume.sync, removals: [b.id, e.id] } }

    expect(yield* confirmWorkspaceFrame(held, stale, true)).toBeUndefined()
    expect(yield* confirmWorkspaceFrame(held, duplicate, true)).toBeUndefined()
    expect(yield* confirmWorkspaceFrame(held, conflict, true)).toBeUndefined()
  }).pipe(Effect.timeout('30 seconds'), Effect.runPromise))

test('rejects orphaned, mismatched and replayed deltas', () => {
  expect(applyWorkspaceFrame(undefined, update)).toBeUndefined()
  expect(applyWorkspaceFrame({ workspace, cursor: undefined }, update)).toBeUndefined()

  expect(
    applyWorkspaceFrame({ workspace, cursor: { ...from, fingerprint: 'other' } }, update),
  ).toBeUndefined()

  expect(
    applyWorkspaceFrame({ workspace, cursor: { ...from, epoch: 'restart' } }, update),
  ).toBeUndefined()

  expect(applyWorkspaceFrame({ workspace, cursor }, update)).toBeUndefined()
})

test.each([
  { ...cursor, epoch: 'restart' },
  { ...cursor, sequence: 9 },
  { ...cursor, sequence: 7 },
  { ...cursor, sequence: -1 },
])('rejects an invalid delta target %j', (target) => {
  expect(
    applyWorkspaceFrame(held, { ...update, sync: { ...delta, cursor: target } }),
  ).toBeUndefined()
})

test.each([
  { indices: [0] },
  { indices: [0, 2, 3] },
  { indices: [0, 0] },
  { indices: [2, 1] },
  { indices: [0, 4] },
  { indices: [-1, 0] },
  { removals: [b.id, b.id] },
  { removals: [ThreadId.make('unknown')] },
  { removals: [d.id] },
])('rejects malformed placements and removals %j', (patch) => {
  expect(applyWorkspaceFrame(held, { ...update, sync: { ...delta, ...patch } })).toBeUndefined()
})

test('rejects repeated ids and incomplete upserts rather than accepting a partial list', () => {
  expect(applyWorkspaceFrame(held, { ...update, threads: [d, d] })).toBeUndefined()
  expect(applyWorkspaceFrame(held, { ...workspace, threads: [a, a] })).toBeUndefined()
  expect(Schema.is(WireWorkspace)({ ...update, threads: [d, { id: e.id }] })).toBe(false)
})

test('a resume proof distinguishes a changed alert even when the row status stays the same', () =>
  Effect.gen(function* () {
    const sync = {
      _tag: 'Synchronized',
      cursor: from,
      proof: '41c6f368877c60bf6eff9ebc63ec4120119d2c940aba357ac3507e1ee14c07e8',
    } as const

    const frame = { threads: [], preview: false, sync }

    const previous = (count: number) =>
      ({
        cursor: from,
        workspace: {
          preview: false,
          threads: [{ ...a, status: 'Waiting', alert: { count, sequence: 7, kind: 'Waiting' } }],
        },
      }) as const

    expect(yield* confirmWorkspaceFrame(previous(2), frame, true)).toEqual(previous(2))
    expect(yield* confirmWorkspaceFrame(previous(1), frame, true)).toBeUndefined()
  }).pipe(Effect.runPromise))

test.each<[string, Partial<ThreadSummary>, Partial<ThreadSummary>]>([
  ['side chat access', { sideChat: { access: 'ReadOnly' } }, { sideChat: { access: 'Edits' } }],
  [
    'side chat finish time',
    { sideChat: { access: 'Edits', finishedAt: 1 } },
    { sideChat: { access: 'Edits' } },
  ],
  [
    'group glyph',
    { group: { id: 'g', name: 'Group', look: { glyph: 'star' } } },
    { group: { id: 'g', name: 'Group', look: { glyph: 'moon' } } },
  ],
  [
    'group color',
    { group: { id: 'g', name: 'Group', look: { glyph: 'star', color: 'red' } } },
    { group: { id: 'g', name: 'Group', look: { glyph: 'star', color: 'blue' } } },
  ],
])('a resume proof distinguishes a changed %s', (_name, current, stale) =>
  Effect.gen(function* () {
    const stateOf = (change: Partial<ThreadSummary>) => ({
      cursor: from,
      workspace: { preview: false, threads: [{ ...a, ...change }] },
    })

    const frame = {
      threads: [],
      preview: false,
      sync: {
        _tag: 'Synchronized',
        cursor: from,
        proof: yield* workspaceProof(stateOf(current).workspace),
      },
    } as const

    expect(yield* confirmWorkspaceFrame(stateOf(current), frame, true)).toEqual(stateOf(current))
    expect(yield* confirmWorkspaceFrame(stateOf(stale), frame, true)).toBeUndefined()
  }).pipe(Effect.runPromise),
)
