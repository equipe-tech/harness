import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'

import { makeCoordination } from './coordination.ts'
import { startProject } from './thread-starts.fixture.ts'

const project = '/project'

const grant = (field: 'enabled' | 'results' | 'manage', checked = true) =>
  ({ project, change: { _tag: 'Grant', field, checked } }) as const

const recipient = (thread: ThreadId, checked = true) =>
  ({ project, change: { _tag: 'Recipient', thread, checked } }) as const

const enable = grant('enabled')
const unauthorized = { _tag: 'WorkspaceError', reason: 'Unauthorized' }

const fixture = Effect.gen(function* () {
  const {
    catalog,
    filename,
    thread: { origin: _, ...thread },
  } = yield* startProject

  const create = (id: string, owner = project) =>
    catalog.create({
      ...thread,
      project: owner,
      cwd: '/checkout/' + id,
      startId: ThreadId.make(id),
    })

  const source = yield* create('a')
  const target = yield* create('b')

  return { catalog, filename, source, target, create, coordination: makeCoordination(filename) }
})

test('checks coordinator, project, archive and current contact grants at each use', () =>
  Effect.gen(function* () {
    const { catalog, filename, source, target, create, coordination } = yield* fixture
    const { access, eligible, get, set, started } = coordination
    const other = yield* create('c', '/elsewhere')
    const worker = ThreadId.make('worker')

    yield* Layer.build(ThreadStore.sqlite(filename))

    yield* catalog.prepareWorker(worker, source)

    expect(yield* Effect.flip(access(source))).toMatchObject(unauthorized)
    expect(yield* Effect.flip(started(source, target))).toMatchObject(unauthorized)

    yield* set(enable)

    yield* set(grant('manage'))

    yield* set(recipient(target))

    expect(yield* access(source)).toEqual({ project, manage: true, results: false })
    expect(yield* access(source, target)).toEqual({ project, manage: true, results: false })
    expect(yield* eligible(source)).toEqual([target])
    expect(yield* eligible(target)).toEqual([])
    expect(yield* Effect.flip(access(target, target))).toMatchObject(unauthorized)
    expect(yield* Effect.flip(eligible(worker))).toMatchObject(unauthorized)
    expect(yield* Effect.flip(access(worker, target))).toMatchObject(unauthorized)
    expect(yield* Effect.flip(started(source, worker))).toMatchObject(unauthorized)
    expect(yield* Effect.flip(started(source, other))).toMatchObject(unauthorized)

    expect(yield* Effect.flip(set(recipient(other)))).toMatchObject({
      reason: 'InvalidSettings',
    })

    expect(yield* Effect.flip(set(recipient(worker)))).toMatchObject({
      reason: 'InvalidSettings',
    })

    expect((yield* get(project)).recipients).toEqual([target])

    yield* catalog.archives.archive(target, 1)

    expect(yield* eligible(source)).toEqual([])
    expect(yield* Effect.flip(access(source, target))).toMatchObject(unauthorized)
    expect(yield* Effect.flip(access(target))).toMatchObject(unauthorized)

    yield* catalog.archives.unarchive(target)

    yield* set(grant('results'))

    yield* set(grant('manage', false))

    yield* set(recipient(target, false))

    expect(yield* access(source)).toEqual({ project, manage: false, results: true })
    expect(yield* Effect.flip(access(source, target))).toMatchObject(unauthorized)

    yield* set(recipient(target))

    yield* set(grant('enabled', false))

    expect(yield* Effect.flip(access(source, target))).toMatchObject(unauthorized)
    expect(yield* Effect.flip(eligible(source))).toMatchObject(unauthorized)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('grants only the starter contact and keeps a later group move across start replay', () =>
  Effect.gen(function* () {
    const { source, target, create, coordination, filename } = yield* fixture
    const peer = yield* create('c')
    const next = yield* create('d')

    yield* coordination.set(enable)

    yield* coordination.started(source, target)

    const { groups: initial } = yield* coordination.get(project)

    expect(initial.map(({ threads }) => threads)).toEqual([[source, target]])

    const { groups } = yield* coordination.group({
      project,
      action: 'create',
      name: 'Client',
      threads: [target, peer],
    })

    const moved = groups.find(({ name }) => name === 'Client')

    expect(moved?.threads).toEqual([target, peer])

    const reopened = makeCoordination(filename)

    yield* reopened.started(source, target)

    expect((yield* reopened.get(project)).groups).toEqual(groups)
    expect(yield* reopened.eligible(source)).toEqual([target])
    expect(yield* reopened.eligible(peer)).toEqual([])
    expect(yield* Effect.flip(reopened.access(peer, target))).toMatchObject(unauthorized)
    expect(yield* Effect.flip(reopened.started(peer, target))).toMatchObject(unauthorized)
    expect(yield* Effect.flip(reopened.access(target, source))).toMatchObject(unauthorized)

    yield* reopened.group({ project, action: 'remove', threads: [target] })

    yield* reopened.started(source, target)

    const sender = initial[0]?.id ?? 'missing'

    yield* reopened.group({ project, action: 'rename', group: sender, name: 'API', icon: 'branch' })

    yield* reopened.started(source, next)

    const senderGroup = (yield* reopened.get(project)).groups.find((group) => group.id === sender)

    expect(senderGroup).toEqual({
      id: sender,
      name: 'API',
      icon: 'branch',
      threads: [source, next],
    })

    expect(yield* reopened.eligible(source)).toEqual([target, next])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('replaying a start cannot restore contact after explicit revocation or disabling coordination', () =>
  Effect.gen(function* () {
    const { source, target, create, coordination } = yield* fixture
    const other = yield* create('c')

    yield* coordination.set(enable)

    yield* coordination.started(source, target)

    yield* coordination.started(source, other)

    yield* coordination.set(recipient(target))

    yield* coordination.set(recipient(target, false))

    expect(yield* coordination.eligible(source)).toEqual([other])
    expect(yield* Effect.flip(coordination.started(source, target))).toMatchObject(unauthorized)

    yield* coordination.set(grant('enabled', false))

    yield* coordination.set(enable)

    expect(yield* Effect.flip(coordination.started(source, other))).toMatchObject(unauthorized)
    expect(yield* coordination.eligible(source)).toEqual([])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('removing a project clears explicit and start grants even after re-enabling it', () =>
  Effect.gen(function* () {
    const { source, target, create, catalog, coordination } = yield* fixture
    const peer = yield* create('c')

    yield* coordination.set(enable)

    yield* coordination.set(recipient(peer))

    yield* coordination.set(grant('results'))

    yield* coordination.set(grant('manage'))

    yield* coordination.started(source, target)

    expect(yield* coordination.eligible(source)).toEqual([target, peer])

    yield* catalog.removeProject(project, 1)

    expect(yield* Effect.flip(coordination.access(source))).toMatchObject(unauthorized)
    expect(yield* Effect.flip(coordination.set(enable))).toMatchObject({ reason: 'NotFound' })

    yield* catalog.addProject(project)

    expect(yield* coordination.get(project)).toMatchObject({
      enabled: false,
      results: false,
      manage: false,
      recipients: [],
    })

    yield* coordination.set(enable)

    expect(yield* Effect.flip(coordination.started(source, target))).toMatchObject(unauthorized)
    expect(yield* coordination.eligible(source)).toEqual([])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('deleting a coordinator preserves its independent peer without retaining contact grants', () =>
  Effect.gen(function* () {
    const { source, target, create, catalog, coordination } = yield* fixture

    yield* coordination.set(enable)

    yield* coordination.set(recipient(source))

    yield* coordination.started(source, target)

    const snapshot = yield* catalog.deletions.snapshot(source)

    yield* catalog.deletions.remove(source, snapshot, null)

    expect(yield* coordination.get(project)).toMatchObject({
      recipients: [],
      starts: [],
      groups: [{ threads: [target] }],
    })

    expect(yield* Effect.flip(coordination.access(source))).toMatchObject(unauthorized)

    const replacement = yield* create(source)

    expect(yield* coordination.eligible(replacement)).toEqual([])
    expect(yield* coordination.eligible(target)).toEqual([])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('group edits reject foreign members and stale removals without moving any thread', () =>
  Effect.gen(function* () {
    const { source, target, create, coordination } = yield* fixture
    const other = yield* create('c', '/elsewhere')
    const { group, get } = coordination

    const {
      groups: [first],
    } = yield* group({ project, action: 'create', threads: [source], name: 'API' })

    const id = first?.id ?? 'missing'

    const add = { project, action: 'add', group: id, expectedGroup: null } as const

    expect(yield* Effect.flip(group({ ...add, threads: [target, other] }))).toMatchObject({
      reason: 'InvalidSettings',
    })

    expect((yield* get(project)).groups).toEqual([{ id, name: 'API', threads: [source] }])

    yield* group({ ...add, threads: [target] })

    expect((yield* get(project)).groups).toEqual([{ id, name: 'API', threads: [source, target] }])

    yield* group({ project, action: 'create', threads: [target], name: 'Client' })

    const remove = (thread: ThreadId) =>
      group({ project, action: 'remove', group: id, threads: [thread] })

    expect(yield* Effect.flip(remove(target))).toMatchObject({ reason: 'InvalidSettings' })

    yield* remove(source)

    expect((yield* get(project)).groups).toMatchObject([{ name: 'Client', threads: [target] }])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('stale adds and moves preserve the membership chosen by another client', () =>
  Effect.gen(function* () {
    const { source, target, create, coordination, filename } = yield* fixture
    const peer = yield* create('c')
    const second = makeCoordination(filename)

    const api = yield* coordination.group({
      project,
      action: 'create',
      name: 'API',
      threads: [source],
    })

    const group = api.groups[0]?.id ?? 'missing'
    const add = { project, group, action: 'add', threads: [target] } as const
    const staleAdd = coordination.group({ ...add, threads: [peer, target], expectedGroup: null })

    const move = (name: string) =>
      second.group({ project, action: 'create', name, threads: [target] })

    const client = yield* move('Client')
    const previous = client.groups.find(({ name }) => name === 'Client')?.id ?? 'missing'

    expect(yield* Effect.flip(staleAdd)).toMatchObject({ reason: 'InvalidSettings' })
    expect(yield* Effect.flip(coordination.group(add))).toMatchObject({ reason: 'InvalidSettings' })

    expect((yield* coordination.get(project)).groups).toEqual([
      { id: group, name: 'API', threads: [source] },
      { id: previous, name: 'Client', threads: [target] },
    ])

    const staleMove = coordination.group({ ...add, expectedGroup: previous })
    const next = yield* move('Web')
    const current = next.groups.find(({ name }) => name === 'Web')?.id ?? 'missing'

    expect(yield* Effect.flip(staleMove)).toMatchObject({ reason: 'InvalidSettings' })

    expect((yield* coordination.get(project)).groups).toEqual([
      { id: group, name: 'API', threads: [source] },
      { id: current, name: 'Web', threads: [target] },
    ])

    yield* coordination.group({ ...add, expectedGroup: current })

    expect((yield* second.get(project)).groups).toEqual([
      { id: group, name: 'API', threads: [source, target] },
    ])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('creates, adds and removes a selection across groups by thread ID, not selection order', () =>
  Effect.gen(function* () {
    const { source, target, create, coordination, filename } = yield* fixture
    const peer = yield* create('c')
    const other = yield* create('d')
    const { group } = coordination
    const start = { project, action: 'create' } as const

    yield* group({ ...start, name: 'API', threads: [source, peer] })

    const { groups } = yield* group({ ...start, name: 'Web', threads: [target, other] })
    const api = groups[0]?.id ?? 'missing'
    const web = groups[1]?.id ?? 'missing'

    const merged = yield* group({
      ...start,
      name: 'Client',
      icon: 'fileCode',
      threads: [source, target],
      expectedMemberships: [
        { thread: target, group: web },
        { thread: source, group: api },
      ],
    })

    const client = merged.groups.find(({ name }) => name === 'Client')?.id ?? 'missing'

    expect(merged.groups).toEqual([
      { id: api, name: 'API', threads: [peer] },
      { id: client, name: 'Client', icon: 'fileCode', threads: [source, target] },
      { id: web, name: 'Web', threads: [other] },
    ])

    yield* group({
      project,
      action: 'add',
      group: client,
      threads: [peer, other],
      expectedMemberships: [
        { thread: peer, group: api },
        { thread: other, group: web },
      ],
    })

    const reopened = makeCoordination(filename)

    expect((yield* reopened.get(project)).groups).toEqual([
      { id: client, name: 'Client', icon: 'fileCode', threads: [source, target, peer, other] },
    ])

    const split = yield* group({ ...start, name: 'Split', threads: [peer] })
    const separate = split.groups[1]?.id ?? 'missing'

    yield* group({
      project,
      action: 'remove',
      threads: [source, peer],
      expectedMemberships: [
        { thread: peer, group: separate },
        { thread: source, group: client },
      ],
    })

    expect((yield* reopened.get(project)).groups).toEqual([
      { id: client, name: 'Client', icon: 'fileCode', threads: [target, other] },
    ])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('rejects stale or inexact membership snapshots without moving any selected thread', () =>
  Effect.gen(function* () {
    const { source, target, create, coordination, filename } = yield* fixture
    const peer = yield* create('c')
    const second = makeCoordination(filename)
    const destination = yield* coordination.group({ project, action: 'create', threads: [peer] })
    const group = destination.groups[0]?.id ?? 'missing'
    const selected = { project, threads: [source, target] }
    const first = { thread: source, group: null }
    const last = { thread: target, group: null }
    const extra = { thread: peer, group }
    const invalid = { reason: 'InvalidSettings' }

    for (const expectedMemberships of [
      [first],
      [first, first],
      [first, extra],
      [first, last, extra],
    ]) {
      const edit = coordination.group({ ...selected, action: 'create', expectedMemberships })

      expect(yield* Effect.flip(edit)).toMatchObject(invalid)
    }

    const stale = { ...selected, expectedMemberships: [first, last] }

    const changed = yield* second.group({
      project,
      action: 'create',
      name: 'New',
      threads: [target],
    })

    expect(yield* Effect.flip(coordination.group({ ...stale, action: 'create' }))).toMatchObject(
      invalid,
    )

    expect(
      yield* Effect.flip(coordination.group({ ...stale, action: 'add', group })),
    ).toMatchObject(invalid)

    expect(yield* Effect.flip(coordination.group({ ...stale, action: 'remove' }))).toMatchObject(
      invalid,
    )

    expect((yield* second.get(project)).groups).toEqual(changed.groups)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('delayed edits to other grants and recipients preserve revocations across tabs', () =>
  Effect.gen(function* () {
    const { source, target, create, coordination, filename } = yield* fixture
    const peer = yield* create('peer')
    const second = makeCoordination(filename)

    yield* coordination.set(enable)

    yield* coordination.set(grant('results'))

    yield* coordination.set(recipient(target))

    const allowManagement = second.set(grant('manage'))
    const grantPeer = second.set(recipient(peer))

    yield* coordination.set(grant('results', false))

    yield* coordination.set(recipient(target, false))

    yield* allowManagement

    yield* grantPeer

    expect(yield* coordination.access(source)).toEqual({ project, results: false, manage: true })
    expect(yield* coordination.eligible(source)).toEqual([peer])

    yield* coordination.set(grant('enabled', false))

    expect(yield* Effect.flip(second.set(recipient(target)))).toMatchObject({
      reason: 'InvalidSettings',
    })

    expect(yield* Effect.flip(second.set(grant('results')))).toMatchObject({
      reason: 'InvalidSettings',
    })

    yield* second.set(recipient(peer, false))

    expect(yield* coordination.get(project)).toMatchObject({
      enabled: false,
      results: false,
      manage: true,
      recipients: [],
    })
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('revokes a single start by origin without a global grant or a regrant on retry', () =>
  Effect.gen(function* () {
    const { source, target, create, coordination, filename } = yield* fixture
    const peer = yield* create('peer')
    const other = yield* create('other')

    yield* coordination.set(enable)

    yield* coordination.started(source, target)

    yield* coordination.started(peer, other)

    const revoke = (sender: ThreadId) =>
      coordination.set({ project, change: { _tag: 'RevokeStart', source: sender, target } })

    yield* revoke(peer)

    expect(yield* coordination.get(project)).toMatchObject({
      starts: [
        { source, target },
        { source: peer, target: other },
      ],
      recipients: [],
    })

    yield* revoke(source)

    yield* revoke(source)

    const reopened = makeCoordination(filename)

    expect(yield* Effect.flip(reopened.started(source, target))).toMatchObject(unauthorized)
    expect(yield* Effect.flip(reopened.access(source, target))).toMatchObject(unauthorized)
    expect(yield* reopened.eligible(peer)).toEqual([other])

    expect(yield* reopened.get(project)).toMatchObject({
      starts: [{ source: peer, target: other }],
      recipients: [],
    })

    yield* reopened.set(recipient(other))

    yield* reopened.set({ project, change: { _tag: 'RevokeStart', source: peer, target: other } })

    expect(yield* reopened.get(project)).toMatchObject({ starts: [], recipients: [other] })
    expect(yield* Effect.flip(reopened.started(peer, other))).toMatchObject(unauthorized)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('an agent cannot confirm a guessed group name or icon until the project shares full history', () =>
  Effect.gen(function* () {
    const { catalog, source, target, coordination } = yield* fixture
    const threads = [target]

    yield* coordination.set(enable)

    yield* coordination.set(grant('manage'))

    yield* coordination.set(recipient(target))

    const { groups } = yield* coordination.group({
      project,
      action: 'create',
      name: 'Layoffs',
      icon: 'alert',
      threads,
    })

    const group = groups[0]?.id ?? 'missing'
    const rename = { action: 'rename', group, name: 'Public' } as const

    const reasons = Effect.forEach(
      [
        { ...rename, expectedName: 'Layoffs' },
        { ...rename, expectedName: 'Hiring' },
        { ...rename, expectedIcon: 'alert' },
        { ...rename, expectedIcon: 'bolt' },
        { action: 'ungroup', group, threads, name: 'Layoffs' },
        { action: 'ungroup', group, threads, name: 'Hiring' },
      ] as const,
      (input) =>
        coordination.manageGroup(source, input).pipe(
          Effect.flip,
          Effect.map(({ reason }) => reason),
        ),
    )

    expect(yield* reasons).toEqual([
      'Unauthorized',
      'Unauthorized',
      'Unauthorized',
      'Unauthorized',
      'Unauthorized',
      'Unauthorized',
    ])

    expect((yield* coordination.get(project)).groups).toEqual([
      { id: group, name: 'Layoffs', icon: 'alert', threads: [target] },
    ])

    const { version } = yield* catalog.memory.read(project)

    yield* catalog.memory.update({
      project,
      version,
      change: { _tag: 'Configure', policy: { enabled: true, history: 'All', workers: false } },
    })

    const guess = coordination.manageGroup(source, { ...rename, expectedName: 'Hiring' })

    expect(yield* Effect.flip(guess)).toMatchObject({ reason: 'InvalidSettings' })

    yield* coordination.manageGroup(source, {
      ...rename,
      expectedName: 'Layoffs',
      expectedIcon: 'alert',
    })

    expect((yield* coordination.get(project)).groups).toEqual([
      { id: group, name: 'Public', icon: 'alert', threads: [target] },
    ])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('ungroup rejects an old confirmation even when the member count is unchanged', () =>
  Effect.gen(function* () {
    const { source, target, create, coordination, filename } = yield* fixture
    const other = yield* create('other')
    const second = makeCoordination(filename)
    const name = 'API'
    const threads = [source, target]

    const created = yield* coordination.group({ project, action: 'create', name, threads })
    const group = created.groups[0]?.id ?? 'missing'
    const confirmed = coordination.group({ project, action: 'ungroup', group, name, threads })

    yield* second.group({ project, group, action: 'remove', threads: [target] })

    expect(yield* Effect.flip(confirmed)).toMatchObject({ reason: 'InvalidSettings' })

    yield* second.group({ project, group, action: 'add', threads: [other], expectedGroup: null })

    expect(yield* Effect.flip(confirmed)).toMatchObject({ reason: 'InvalidSettings' })

    expect((yield* coordination.get(project)).groups).toEqual([
      { id: group, name, threads: [source, other] },
    ])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))
