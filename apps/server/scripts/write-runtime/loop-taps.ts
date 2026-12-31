export const loopTaps = {
  'apps/server/scripts/benchmark-agent-loop.ts': {
    hash: 'e989d284f2479fd35ddaf5c2993d27f7adc51a1e24228791e0c86471e44b4074',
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
    hash: '789b91128590287f77e95b966d3c6f8b0911f79f5a69ef76e46e42aef31a6622',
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
    hash: 'aa0bd5e31025f43722643a8d3760e17baba4164a662d4527c6fa41c2e1948f67',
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
    hash: 'acac769f50c8ec2a68221f042fc4166ed5764080566bb207367a76ceff42b1bf',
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
    hash: '68375e9748dc27f699b51e83a7c2652d15e28e7006e50a6f6f533731a6c0aeb6',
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
        'return { request, refresh,',
        'trace.responseId = request.responseId\n    trace.end = performance.now()\n    return { request, refresh,',
      ],
    ],
  },
  'packages/agent-loop/src/history-compaction.ts': {
    hash: '72c3e6253c75a686694c00d60a6481ae19de51f0f3d3f024981c8a638e90a581',
    edits: [
      [
        'measuredContext(measuredEvents)',
        "hp.projection('measurementSpans', () => measuredContext(measuredEvents))",
      ],
      ['modelContext(events, cut)', "hp.projection('cutSpans', () => modelContext(events, cut))"],
    ],
  },
} as const
