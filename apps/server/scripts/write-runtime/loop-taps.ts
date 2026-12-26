export const loopTaps = {
  'apps/server/scripts/benchmark-agent-loop.ts': {
    hash: '938cc62f6c28aa37c9beb8d1ee282ad73b148be80ea27098a73775d8423083f1',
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
        'const program = Effect.gen(function* () {',
        'const program = Effect.gen(function* () {\n  yield* hp.open',
      ],
      [
        "withCellWorker(cellWorker, join(root, 'bundle')),\n    Effect.scoped,\n  )",
        `withCellWorker(cellWorker, join(root, 'bundle')),
    Effect.scoped,
  )
  yield* hp.finish(database, saved.events)`,
      ],
    ],
  },
  'apps/server/scripts/agent-loop-turn-metrics.ts': {
    hash: '25a132c5620a86a0eb476f21abcbfa3ae7d0a0c18da5398dc1d0caa4ec628b62',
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
    hash: '0acd08242dc1ad18574be4d6d34db95c8fc1c5571427e3f91471d49e86686924',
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
    hash: '6aafbbc4758a3b3c4735ae2075aea67806c73120ab9354f24923c66a4c64ed8e',
    edits: [
      [
        'const planned = withAcceptedInput(history, input, runId)',
        'const trace = hp.plan(threadId, runId, history.length)\n    const planned = withAcceptedInput(history, input, runId)',
      ],
      [
        'const current = modelContext(planned)',
        "const current = hp.project(trace, 'current', () => modelContext(planned))",
      ],
      [
        'const compaction = Option.flatMap(model,',
        'const compaction = hp.compaction(trace, () => Option.flatMap(model,',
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
        'const messages = contextMessages(',
        "const messages = hp.project(trace, 'messages', () => contextMessages(",
      ],
      ['    )\n\n    const { preferredAccount:', '    ))\n\n    const { preferredAccount:'],
      [
        'return { request, refresh,',
        'trace.responseId = request.responseId\n    trace.end = performance.now()\n    return { request, refresh,',
      ],
    ],
  },
  'packages/agent-loop/src/history-compaction.ts': {
    hash: '44f06480f2f43bdab6e1e8fadaf3dfb709554c3ffb53618d109219cd7b268696',
    edits: [
      [
        'measuredContext(measuredEvents)',
        "hp.projection('measurementSpans', () => measuredContext(measuredEvents))",
      ],
      ['modelContext(events, cut)', "hp.projection('cutSpans', () => modelContext(events, cut))"],
    ],
  },
} as const
