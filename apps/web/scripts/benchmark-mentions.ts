import { ThreadId } from '@harness/contracts/ids'
import { groupReference, threadReference } from '@harness/contracts/mention'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Console, Effect } from 'effect'

import { foundMentions } from '../src/workspace/mention-catalog.ts'
import { pastedMessage } from '../src/workspace/reference-text.ts'

const project = '/work/harness'
const other = '/work/other'
const words = ['Release', 'Invoice', 'Orçamento', 'Search', 'Sidebar', 'Quota', 'Review', 'Draft']

const word = (index: number) => words[index % words.length] ?? 'Thread'

const threadsOf = (count: number, groups: number): ReadonlyArray<ThreadSummary> =>
  Array.from({ length: count }, (_, index) => ({
    id: ThreadId.make(`thread-${index}`),
    project,
    projectName: 'harness',
    title: `${word(index)} ${word(index >> 3)} ${index}`,
    provider: 'Codex' as const,
    status: 'Idle' as const,
    lastActivityAt: (index * 7919) % 1_000_003,
    group: { id: `group-${index % groups}`, name: `${word(index % groups)} ${index % groups}` },
  }))

const scopeOf = (threads: ReadonlyArray<ThreadSummary>) => ({ threads, project, from: null })

const outside: ThreadSummary = {
  id: ThreadId.make('outside'),
  project: other,
  projectName: 'other',
  title: 'Outside',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const running = (thread: ThreadSummary): ThreadSummary => ({ ...thread, status: 'Running' })

const changedAt = (threads: ReadonlyArray<ThreadSummary>, at: number) =>
  threads.map((thread, index) => (index === at ? running(thread) : thread))

const rank = (sorted: ReadonlyArray<number>, share: number) =>
  Number((sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)] ?? Number.NaN).toFixed(2))

const measured = <A>(
  samples: number,
  prepare: (sample: number) => A,
  run: (input: A) => object,
) => {
  const times: Array<number> = []

  for (let sample = -20; sample < samples; sample += 1) {
    const input = prepare(sample)
    const start = performance.now()

    run(input)

    if (sample >= 0) {
      times.push((performance.now() - start) * 1000)
    }
  }

  const sorted = times.toSorted((left, right) => left - right)

  return {
    samples,
    medianUs: rank(sorted, 0.5),
    p95Us: rank(sorted, 0.95),
    p99Us: rank(sorted, 0.99),
  }
}

const queries = ['r', 're', 'rel', 'orca', 'side', '42', 'zzz', '']

const markers = (count: number, threads: number, groups: number) =>
  Array.from({ length: count }, (_, index) =>
    index % 4 === 0
      ? groupReference(`group-${index % groups}`)
      : threadReference(ThreadId.make(`thread-${(index * 31) % threads}`)),
  ).join(' ')

const plainPaste = 'A plain line of a pasted note.\n'.repeat(400).slice(0, 10_000)

const typed = (threads: ReadonlyArray<ThreadSummary>) => foundMentions(scopeOf(threads), 're')

const cases = (count: number, groups: number) => {
  const base = [...threadsOf(count, groups), outside]
  const samples = count >= 10_000 ? 300 : 1000
  const warm = () => foundMentions(scopeOf(base), 'warm')

  const paste = (size: number) => {
    const text = markers(size, count, groups)

    return measured(samples, warm, () => pastedMessage(text, scopeOf(base)))
  }

  return {
    'index build and first query': measured(
      samples,
      () => {
        foundMentions({ threads: [], project: other, from: null }, '')

        return base
      },
      typed,
    ),
    'query on a built index': measured(
      samples,
      (sample) => {
        warm()

        return queries[(sample + 24) % queries.length] ?? ''
      },
      (query) => foundMentions(scopeOf(base), query),
    ),
    'same query again': measured(
      samples,
      () => typed(base),
      () => typed(base),
    ),
    'update of another project': measured(
      samples,
      () => {
        typed(base)

        return [...base.slice(0, -1), running(outside)]
      },
      typed,
    ),
    'update of one listed thread': measured(
      samples,
      (sample) => {
        typed(base)

        return changedAt(base, (sample + 20) % count)
      },
      typed,
    ),
    'update that replaces every thread': measured(
      samples,
      () => {
        typed(base)

        return base.map((thread) => ({ ...thread }))
      },
      typed,
    ),
    'paste of 1 marker': paste(1),
    'paste of 100 markers': paste(100),
    'paste of 400 markers': paste(400),
    'paste of 10,000 plain characters': measured(samples, warm, () =>
      pastedMessage(plainPaste, scopeOf(base)),
    ),
  }
}

const sizes = [
  { threads: 100, groups: 10 },
  { threads: 1000, groups: 100 },
  { threads: 10_000, groups: 1000 },
]

Effect.forEach(
  sizes,
  ({ threads, groups }) =>
    Console.log(`${threads} threads, ${groups} groups`).pipe(
      Effect.andThen(Effect.suspend(() => Console.table(cases(threads, groups)))),
    ),
  { discard: true },
).pipe(Effect.runSync)
