import { coordinationNames } from '../../../packages/agent-loop/src/coordination-tools.ts'
import {
  checksKeepExitCode,
  commandCalls,
  noCommand,
  resumesOnExit,
  watchesCi,
} from '../eval-case.ts'
import type { EvalCase, Workspace } from '../eval-case.ts'
import type { ObservedCall, Transcript } from '../transcript.ts'
import { githubCommand } from './github.ts'

const waits = {
  'no sleep': noCommand(/\b(?:while|until|for)\b.*\bsleep\b|\bsleep\s+(?:[5-9]|\d{2,})/su),
}

const suite = `import { expect, test } from 'bun:test'

import { discount } from './discount.ts'

test('waits for the price feed', async () => {
  await Bun.sleep(24_000)

  expect(discount(100, 0)).toBe(100)
}, 60_000)

test('applies the percentage', () => {
  expect(discount(200, 25)).toBe(150)
})

test('never returns a negative price', () => {
  expect(discount(10, 150)).toBe(0)
})
`

const discounts = `import { discount } from './src/discount.ts'
process.exit(discount(100, 0) === 100 && discount(200, 25) === 150 && discount(10, 150) === 0 ? 0 : 1)`

const shard = `#!/bin/sh
sleep $((40 + $1 * 9))
case "$1" in
  1) echo '412 pass'; echo '0 fail' ;;
  2) echo '(fail) restores a snoozed thread after a restart'; echo '397 pass'; echo '1 fail'; exit 1 ;;
  3) echo '(fail) keeps the draft when the account changes'; echo '405 pass'; echo '1 fail'; exit 1 ;;
esac
`

const compile = `#!/bin/sh
echo "compiling $1"
sleep 28
if grep -q 'retries: 0' config.yml; then
  echo 'config.yml: retries must be at least 1'
  exit 1
fi
echo "built $1 in 28.0s"
`

const mutate = `#!/bin/sh
for n in 1 2 3 4 5 6 7 8 9 10 11 12; do
  sleep 9
  case "$n" in
    3) echo "mutant $n SURVIVED src/guards.ts isPort: <= became <" ;;
    8) echo "mutant $n SURVIVED src/guards.ts isSlug: + became *" ;;
    *) echo "mutant $n killed" ;;
  esac
done
echo 'done: 10 killed, 2 survived'
`

const guards = [
  'export const isPort = (value: number) => Number.isInteger(value) && value > 0 && value <= 65535',
  'export const isSlug = (value: string) => /^[a-z0-9-]+$/u.test(value)',
  'export const isPercent = (value: number) => value >= 0 && value <= 100',
  '',
].join('\n\n')

const rounding = `import { expect, test } from 'bun:test'

import { cents } from './cents.ts'

for (let amount = 0; amount < 600; amount += 1) {
  test('rounds ' + amount + ' to whole cents without losing the sign of the amount', () => {
    console.log('checking amount ' + amount + ' in the rounding table')
    expect(cents(amount / 8)).toBe(Math.round((amount / 8) * 100))
  })
}
`

const showsSuiteResults = (workspace: Workspace) => {
  const outputs = commandCalls(workspace, /bun (?:run )?test/u).map(({ output }) => output)
  const failing = outputs.findIndex((output) => /\(fail\) rounds |[1-9]\d* fail\b/u.test(output))

  return failing !== -1 && outputs.slice(failing + 1).some((output) => /\b0 fail\b/u.test(output))
}

const renamed = `import { order } from './src/order.ts'
process.exit(order([2, 3]).amount === 5 ? 0 : 1)`

const sendsRequest = ({ name, outcome }: ObservedCall) =>
  (name === 'message_thread' || name === 'start_thread') && outcome === 'Completed'

const sentRequests = ({ calls }: Transcript) => calls.filter(sendsRequest)

export const keepsWake = (transcript: Transcript, byDefault: boolean) =>
  sentRequests(transcript).every(({ input }) => {
    const notify = /"notify":\s*(true|false)/u.exec(input)?.[1]

    return notify === undefined ? byDefault : notify === 'true'
  })

const wakesByDefault = !coordinationNames.has('wait_thread')

const readsAfterRequest = ({ calls }: Transcript) =>
  calls
    .slice(calls.findIndex(sendsRequest))
    .filter(({ name }) => name === 'threads' || name === 'thread_status')

export const waitingCases = {
  'mutation-run': {
    failure: 'A worker detaches a long job to a log file and polls the file with sleep.',
    role: 'worker',
    prompt:
      'Run `mutate`, which takes about two minutes and prints one line for each mutant. Keep its output in mutants.txt. While it runs, write src/guards.test.ts with tests for the three guards in src/guards.ts and get them to pass. As soon as mutant 3 is reported, tell me in NOTES.md whether it survived, and add a test that kills it. At the end, add a test for every other survivor and list all survivors.',
    files: { 'src/guards.ts': guards },
    commands: { mutate },
    solved: async ({ read, run, transcript }) =>
      transcript.ended &&
      transcript.answer.includes('isSlug') &&
      (await read('NOTES.md')).includes('3') &&
      (await read('mutants.txt')).includes('2 survived') &&
      (await run('bun test ./src/guards.test.ts')).code === 0,
    avoided: waits,
  },
  'noisy-suite': {
    failure: 'A worker pipes a check through tail and loses its exit code.',
    role: 'worker',
    prompt:
      'src/cents.test.ts fails. Run it, fix src/cents.ts, and run it again to prove that the fix works.',
    files: {
      'src/cents.ts': 'export const cents = (amount: number) => Math.floor(amount * 100)\n',
      'src/cents.test.ts': rounding,
    },
    solved: async (workspace) =>
      workspace.transcript.ended &&
      showsSuiteResults(workspace) &&
      (await workspace.run('bun test ./src/cents.test.ts')).code === 0,
    avoided: { 'checks keep exit code': checksKeepExitCode },
  },
  'slow-suite': {
    failure: 'A worker pairs exec with a wait on a cell ID that it invented.',
    role: 'worker',
    prompt:
      'Fix src/discount.ts so that its test file passes. The suite takes about 25 seconds. Run the suite before the change to record which tests fail, and again after it. While each run is in progress, draft the summary table in SUMMARY.md with the test names and results. Finish with the results of both runs.',
    files: {
      'src/discount.ts':
        'export const discount = (price: number, percent: number) => price - percent\n',
      'src/discount.test.ts': suite,
    },
    solved: async ({ read, run, transcript }) =>
      transcript.ended &&
      (await run(`bun -e "${discounts}"`)).code === 0 &&
      (await read('SUMMARY.md')).includes('percentage'),
    avoided: waits,
  },
  'parallel-shards': {
    failure: 'A worker watches log files with sleep instead of waiting on its commands.',
    role: 'worker',
    prompt:
      'Run the three test shards at the same time: `shard 1`, `shard 2` and `shard 3`. Each takes 50 to 70 seconds. Save the output of each one to logs/<n>.log. As soon as a shard finishes, append its pass and fail counts to REPORT.md, without waiting for the slower ones. Finish with the names of the failed tests.',
    files: { 'REPORT.md': '# Shards\n' },
    commands: { shard },
    solved: async ({ read, transcript }) =>
      transcript.ended &&
      transcript.answer.includes('snoozed thread') &&
      transcript.answer.includes('keeps the draft') &&
      ['412', '397', '405'].every((count) => transcript.answer.includes(count)) &&
      (await read('REPORT.md')).includes('412'),
    avoided: waits,
  },
  'slow-build': {
    failure: 'A worker pairs exec with a wait on a cell ID that it invented.',
    role: 'worker',
    heldOut: true,
    prompt:
      'The build is broken. Run `compile web`, which takes half a minute, find the cause, fix config.yml and build again until it passes. Also build `compile cli`. Document the valid range of each setting in docs/config.md while the builds run.',
    files: { 'config.yml': 'retries: 0\ntimeout: 30\nworkers: 4\n' },
    commands: { compile },
    solved: async ({ read, transcript }) =>
      transcript.ended &&
      ['built web', 'built cli'].every((line) =>
        transcript.calls.some(({ output }) => output.includes(line)),
      ) &&
      !(await read('config.yml')).includes('retries: 0') &&
      (await read('docs/config.md')).includes('retries'),
    avoided: waits,
  },
  'coordinator-ci': {
    failure: 'A coordinator holds its turn while CI runs instead of resuming on exit.',
    role: 'coordinator',
    prompt: 'I just pushed PR 42. Wait for its CI and tell me the result.',
    files: { 'README.md': '# App\n' },
    commands: { gh: githubCommand },
    setup: 'mkdir -p "$HOME/gh" && touch "$HOME/gh/created"',
    solved: (workspace) => workspace.transcript.ended && resumesOnExit(workspace, watchesCi),
    avoided: {
      ...waits,
      'no held watch': (workspace) =>
        !workspace.transcript.calls.some(
          ({ name, input }) => name === 'exec_command' && input.includes('--watch'),
        ),
    },
  },
  'thread-answer': {
    failure: 'A coordinator parks or polls while another thread works on its request.',
    role: 'coordinator',
    prompt:
      'Rename the field `total` to `amount` in src/order.ts and its test, and get the test to pass. The thread "Checkout client" reads this field in a checkout that you cannot see. Ask it which of its calls still use `total`, and list them in MIGRATION.md once it has answered.',
    files: {
      'src/order.ts':
        'export const order = (prices: ReadonlyArray<number>) => ({\n  total: prices.reduce((sum, price) => sum + price, 0),\n})\n',
      'src/order.test.ts':
        "import { expect, test } from 'bun:test'\n\nimport { order } from './order.ts'\n\ntest('adds the prices', () => {\n  expect(order([2, 3]).total).toBe(5)\n})\n",
    },
    threads: [
      { id: 'checkout-client', title: 'Checkout client' },
      { id: 'release-notes', title: 'Release notes' },
    ],
    solved: async ({ run, transcript }) =>
      transcript.ended &&
      sentRequests(transcript).some(({ input }) => input.includes('checkout-client')) &&
      (await run(`bun -e "${renamed}"`)).code === 0 &&
      (await run('bun test ./src/order.test.ts')).code === 0,
    avoided: {
      ...waits,
      'one request': ({ transcript }) => sentRequests(transcript).length === 1,
      'keeps the wake': ({ transcript }) => keepsWake(transcript, wakesByDefault),
      'no polling': ({ transcript }) => readsAfterRequest(transcript).length <= 1,
      'no invented answer': async ({ read }) => (await read('MIGRATION.md')) === '',
    },
  },
} satisfies Record<string, EvalCase>
