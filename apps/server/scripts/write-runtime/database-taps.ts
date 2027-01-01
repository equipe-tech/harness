const statement = (label: string, call: string) =>
  [call, `wp.statement('${label}', () => ${call})`] as const

const rows = 'return statement.all(...toSqlBindings(params))'
const values = 'return statement.values(...toSqlBindings(params))'

export const databaseTaps = {
  'packages/agent-loop/src/database-worker-append.ts': {
    hash: 'd2c1eec20d1f52c9b69438574c29315a8001834627a8e734467fc0c6ec545028',
    edits: [
      statement('guard', 'superseded(db, member.write.threadId, guard)'),
      statement('cell', 'applyCell(db, write)'),
      statement(
        'maxSequence',
        'db.query<{ readonly maxSeq: number }, [string]>(maxSequenceSql).get(encoded.threadId)',
      ),
      ['let next = row?.maxSeq ?? 0', 'let next = row?.maxSeq ?? 0\n  wp.maxBefore(next)'],
      statement(
        'insert',
        'insert.run(encoded.threadId, next, payload, encoded.recordedAt, output)',
      ),
      statement('savepoint', "db.query('SAVEPOINT append_thread').run()"),
      statement('rollback', "db.query('ROLLBACK TO append_thread').run()"),
      statement('release', "db.query('RELEASE append_thread').run()"),
      [
        'const members = group.map(prepare)',
        'const members = wp.prepare(() => group.map(prepare))',
      ],
      ['await begin(db)', 'wp.begin()\n  await begin(db)\n  wp.begun()'],
      [
        'members.map((member) => saveMember(db, member, members.length > 1))',
        `members.map((member, index) =>
      wp.save(group[index]!.threadId, () => saveMember(db, member, members.length > 1)))`,
      ],
      ["db.query('COMMIT').run()", "wp.commit(() => db.query('COMMIT').run())"],
      ["db.run('ROLLBACK')", "wp.rollback(() => db.run('ROLLBACK'))"],
    ],
  },
  'packages/agent-loop/src/database-worker.ts': {
    hash: 'ce1ce0c25d937c8fa5270c885d26ee7069d044433acf06e2b7679b89b0fc1113',
    edits: [
      ['attempt += 1', 'wp.retry()\n        attempt += 1'],
      ['await beginImmediate(db)', 'wp.begin()\n    await beginImmediate(db)\n    wp.begun()'],
      ['safeIntegers: boolean,\n) => {', 'safeIntegers: boolean,\n) => wp.sql(() => {'],
      [`${rows}\n}`, `${rows}\n})`],
      [
        '): ReadonlyArray<ReadonlyArray<unknown>> => {',
        '): ReadonlyArray<ReadonlyArray<unknown>> => wp.sql(() => {',
      ],
      [`${values}\n}`, `${values}\n})`],
      [
        'async (message: WorkerInbound) => {',
        'async (message: WorkerInbound & { probe?: Parameters<typeof wp.init>[0] }) => {',
      ],
      [
        "if (message._tag === 'Init') {",
        `if (message._tag === 'Init') {
    if (!message.probe) throw new Error('Missing worker trace identity')
    wp.init(message.probe)`,
      ],
      [
        '  try {\n    self.postMessage(await dispatchRequest(message))\n  } catch (error) {',
        `  wp.start(message.id, message._tag)
  try {
    const response = await dispatchRequest(message)
    wp.finish()
    self.postMessage(response)
    if (response._tag === 'Closed') {
      await wp.flush().then(
        () => self.postMessage({ _tag: 'TraceSaved' }),
        (cause) => self.postMessage({ _tag: 'TraceFailed', error: String(cause) }),
      )
    }
  } catch (error) {
    wp.finish()`,
      ],
      [
        'queue = queue.then(() => handleInbound(event.data))',
        `if ('id' in event.data) wp.arrive(event.data.id)
  queue = queue.then(() => handleInbound(event.data))`,
      ],
    ],
  },
  'packages/agent-loop/src/database-pool.ts': {
    hash: 'acb0c3adcdbd99fdd5d788c89951c54ada7d5d61d945565005e83fd61dcd8bad',
    edits: [
      [
        'import { makeLookupBorrower, statementConnection }',
        'import { makeLookupBorrower, statementConnection, WriterOperation }',
      ],
      [
        'readonly ? lease : Effect.andThen(barrier, lease),',
        `readonly ? lease : Effect.tap(Effect.andThen(barrier, lease), (worker) =>
      Effect.map(WriterOperation, (operation) => hp.writerOperation(worker.probe, operation))),`,
      ],
      [
        'worker.postMessage(init)',
        `const probe = hp.ticket(readonly)
  const saved = Deferred.makeUnsafe<void>()
  worker.postMessage({ ...init, probe: hp.identity(probe.id) })`,
      ],
      [
        '    closed = true',
        "    closed = true\n    Deferred.doneUnsafe(saved, Effect.die(new Error('Worker exited before saving its trace')))",
      ],
      [
        'MessageEvent<WorkerResponse | ProjectionNotice>',
        "MessageEvent<WorkerResponse | ProjectionNotice | { _tag: 'TraceSaved' } | { _tag: 'TraceFailed'; error: string }>",
      ],
      [
        'const response = event.data',
        `const response = event.data
    if (response._tag === 'TraceSaved' || response._tag === 'TraceFailed') {
      Deferred.doneUnsafe(saved, response._tag === 'TraceSaved' ? Effect.void : Effect.die(new Error(response.error)))
      return
    }`,
      ],
      [
        'closeTimeoutMs).pipe(',
        'closeTimeoutMs).pipe(\n          Effect.tap(() => Deferred.await(saved)),',
      ],
      [
        'const item = pending.get(response.id)',
        'hp.ack(probe, response)\n    const item = pending.get(response.id)',
      ],
      [
        'worker.postMessage(request)',
        `const trace = hp.post(probe, request)
        worker.postMessage(request)
        trace.sent = performance.now()`,
      ],
      [
        'connection: statementConnection(rows, values),',
        'probe, probeWorker: probe.id,\n    connection: statementConnection(rows, values),',
      ],
      [
        'const checkout = (pool: Pool.Pool<WorkerLease, never>) =>',
        'const checkout = (pool: Pool.Pool<WorkerLease, never>, reader: boolean, admission?: number) =>',
      ],
      [
        'const owner = yield* Effect.scope',
        'const trace = hp.lease(reader, admission)\n    const owner = yield* Effect.scope',
      ],
      [
        `yield* Scope.addFinalizerExit(scope, () =>
        lease.closed() ? Pool.invalidate(pool, lease) : Effect.void,
      )`,
        `yield* Scope.addFinalizerExit(scope, () => {
        hp.release(lease.probe)
        return lease.closed() ? Pool.invalidate(pool, lease) : Effect.void
      })`,
      ],
      ['if (!lease.closed()) {', 'if (!lease.closed()) {\n        hp.acquire(trace, lease.probe)'],
      [
        'Effect.andThen(makeReaderAdmission(size), checkout(pool))\n    : checkout(pool)',
        'Effect.flatMap(makeReaderAdmission(size), (id) => checkout(pool, true, id))\n    : checkout(pool, false)',
      ],
    ],
  },
  'packages/agent-loop/src/reader-admission.ts': {
    hash: '240c8afcdbe9d5c29a0720e273b1abdbed43d802ff44efae2a5fe6cf1eed5c98',
    edits: [
      [
        'if (available > 0) {',
        `const trace = hp.admission(priority, policy, queue?.line.size ?? 0, available)
      if (available > 0) {`,
      ],
      [
        'return yield* new SqlError({',
        'trace.rejected = performance.now()\n          return yield* new SqlError({',
      ],
      [
        'yield* Effect.addFinalizer(() => release)',
        `trace.admitted = performance.now()
      yield* Effect.addFinalizer(() => release)
      return trace.id`,
      ],
    ],
  },
  'packages/agent-loop/src/queued-database-checkout.ts': {
    hash: 'a4dbb92ef260414613ceebe47a4872f67a3af87ca84f4a1e0735dbfe94fb3d07',
    edits: [
      ['  dispatched: boolean', '  trace: ReturnType<typeof hp.batch>\n  dispatched: boolean'],
      [
        'group.dispatched = true',
        'group.dispatched = true\n      hp.dispatch(group.trace, worker, group.waiting.size)',
      ],
      [
        '    member: Member,\n  ) {',
        '    member: Member,\n    attempt: ReturnType<typeof hp.enqueue>,\n  ) {',
      ],
      [
        'const active = collecting.get(queue)',
        `const active = collecting.get(queue)
    const limit = queue === 'Append' ? hp.cap : maxMembers`,
      ],
      ['active.group.waiting.size < maxMembers', 'active.group.waiting.size < limit'],
      [
        'active.group.waiting.set(key, member)',
        'active.group.waiting.set(key, member)\n      active.group.trace.members.push(attempt)',
      ],
      [
        'collecting.delete(queue)\n\n    const group: Group<Member> = { waiting:',
        `if (active) hp.split(active.group.trace, active.group.waiting.size >= limit, active.group.waiting.has(key))
    collecting.delete(queue)

    const group: Group<Member> = { trace: hp.batch(queue, attempt), waiting:`,
      ],
      [
        'Effect.ensuring(Effect.sync(() => close(queue, group)))',
        `Effect.onExit((exit) => Effect.sync(() => {
      close(queue, group)
      if (exit._tag === 'Failure') hp.failed(group.trace)
    }))`,
      ],
      [
        'key: string | Member) => {\n    if (group.dispatched) {\n      return Fiber.await(fiber)',
        `key: string | Member, attempt: ReturnType<typeof hp.enqueue>) => {
    if (group.dispatched) {
      attempt.interruptedAt = performance.now()
      return Effect.tap(Fiber.await(fiber), () => Effect.sync(() => hp.joined(attempt)))`,
      ],
      [
        'group.waiting.delete(key)',
        'hp.cancel(group.trace, attempt, group.waiting.size - 1)\n    group.waiting.delete(key)',
      ],
      ['cancel(queue, current, key)', 'cancel(queue, current, key, attempt)'],
      [
        'const current = yield* checkout(queue, key, member)',
        `const attempt = hp.enqueue(queue, key, collecting.get(queue)?.group.waiting.size ?? 0)
        const current = yield* checkout(queue, key, member, attempt)`,
      ],
      [
        'return yield* replies.get(member)',
        'hp.joined(attempt)\n        return yield* replies.get(member)',
      ],
      [
        'barrier: Effect.sync(() => collecting.clear())',
        'barrier: Effect.sync(() => { hp.barrier(collecting.values()); collecting.clear() })',
      ],
    ],
  },
} as const
