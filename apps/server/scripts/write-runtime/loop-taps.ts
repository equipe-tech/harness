export const loopTaps = {
  'apps/server/scripts/benchmark-agent-loop.ts': {
    hash: 'ec642861ddef37a7b81a5bbd926129e2dc3212f8e574f4c0fec00ad24a919c3b',
    edits: [
      [
        "timeline.mark('submit')",
        "hp.startTurn(instruments.id, turn)\n    timeline.mark('submit')",
      ],
      [
        '    return record\n',
        `    hp.endTurn({
      thread: instruments.id, turn, marks: timeline.probeMarks(), wallMs, events: record.events,
      provider: modelTurn.providerTimes, inputTokens: modelTurn.inputTokens,
    })
    return record
`,
      ],
      [
        'const fs = yield* FileSystem.FileSystem',
        'const fs = yield* FileSystem.FileSystem\n  yield* hp.open',
      ],
      [
        "withCellWorker(cellWorker, join(root, 'bundle')),\n    Effect.scoped,\n  )",
        `withCellWorker(cellWorker, join(root, 'bundle')),
    Effect.scoped,
  )
  yield* hp.finish(database, saved.events, group?.actors.map(({ id }) => id) ?? [threadId])`,
      ],
    ],
  },
  'apps/server/scripts/agent-loop-turn-metrics.ts': {
    hash: 'a8673db307b9895a8e289463ab4cfd4569538fb656d85f43cdb2ba825e580e42',
    edits: [
      [
        'const { event } = output',
        'const { event } = output\n    hp.observe(output.threadId, event)',
      ],
      [
        'compactions: () => compactions,',
        'probeMarks: () => Object.fromEntries(marks),\n    compactions: () => compactions,',
      ],
    ],
  },
  'apps/server/scripts/agent-loop-concurrency.ts': {
    hash: '0c8f70af7cce088eb3c8ac8b3411f7510b72c15af5bf64ed8e0e1227f7c0407b',
    edits: [
      [
        'const used = process.cpuUsage(cpu)',
        'const used = process.cpuUsage(cpu)\n    hp.period(started, started + wall, first, count)',
      ],
    ],
  },
  'apps/server/scripts/agent-loop-workload.ts': {
    hash: '2cbde25ca4679bf5ff50b179d4c41cb163b6ae0827d40242d88244dda33ba4f7',
    edits: [
      [
        'const spent = performance.now() - started',
        `const spent = performance.now() - started
    hp.provider({
      thread: request.threadId, turn: turn.turn, request: turn.requests,
      runId: request.runId, responseId: request.responseId, start: started, end: started + spent,
    })`,
      ],
    ],
  },
  'packages/agent-loop/src/cell-runtime.ts': {
    hash: 'dd956e365cc4172a4eb8937f10269c6dfbcb93b111302f7d038e759e104cbe40',
    edits: [
      [
        'const connect = (lease: Lease,',
        'const connect = (trace: ReturnType<typeof hp.cell>, lease: Lease,',
      ],
      [
        "post({\n      _tag: 'Start',",
        "trace.begin = performance.now()\n    post({\n      _tag: 'Start',",
      ],
      [
        "accepted = message._tag === 'Done'",
        "accepted = message._tag === 'Done'\n    if (accepted) trace.done = performance.now()",
      ],
      ['const detach = () => {', 'const detach = () => {\n    trace.detached = performance.now()'],
      [
        'const open = restore(checkoutCellWorker',
        'const trace = hp.cell(threadId)\n      const open = restore(checkoutCellWorker',
      ],
      [
        'Effect.map((lease) => connect(lease, output, inbox)),',
        `Effect.map((lease) => {
          trace.end = performance.now()
          trace.pooled = lease.pooled
          return connect(trace, lease, output, inbox)
        }),`,
      ],
    ],
  },
  'packages/agent-loop/src/run-request.ts': {
    hash: '9e16157a4744c2aa2b343cc8b364312730f881847d98229e5369be2f5e684483',
    edits: [
      [
        'const opening = withAcceptedInput(history, input, runId)',
        'const trace = hp.plan(threadId, runId, history.length)\n    const opening = withAcceptedInput(history, input, runId)',
      ],
      [
        'const current = modelContext(planned)',
        "const current = hp.project(trace, 'current', () => modelContext(planned))",
      ],
      [
        'const compactions = planCompactions(',
        'const compactions = hp.compaction(trace, () => planCompactions(',
      ],
      [
        '    )\n\n    if (overflow && !overflow.hadMemory',
        '    ))\n\n    if (overflow && !overflow.hadMemory',
      ],
      [
        ': modelContext(appendHistory(compacted, loaded))',
        ": ((source) => hp.project(trace, 'refresh', () => modelContext(source)))(appendHistory(compacted, loaded))",
      ],
      [
        'const { messages, guided } = requestMessages(model, compacted, context, inheritance, parent)',
        "const { messages, guided } = hp.project(trace, 'messages', () => requestMessages(model, compacted, context, inheritance, parent))",
      ],
      [
        `    return {
      initial: prepare(yield* memory.include(messages, compactions.length > 0)),
      refresh: Effect.map(memory.refresh(messages), prepare),
    }`,
        `    const initial = prepare(yield* memory.include(messages, compactions.length > 0))
    const refresh = Effect.map(memory.refresh(messages), prepare)

    trace.responseId = initial.request.responseId
    trace.end = performance.now()
    return { initial, refresh }`,
      ],
    ],
  },
  'packages/agent-loop/src/history-compaction.ts': {
    hash: '98302a1652f201ec35ed5c7d30fcf8a159617440da3b6249b0aa360ba81272aa',
    edits: [
      [
        'measuredContext(measuredEvents)',
        "hp.projection('measurementSpans', () => measuredContext(measuredEvents))",
      ],
      ['modelContext(events, cut)', "hp.projection('cutSpans', () => modelContext(events, cut))"],
    ],
  },
} as const
