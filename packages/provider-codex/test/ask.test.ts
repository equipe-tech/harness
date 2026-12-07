import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Schema } from 'effect'

const worker = new URL('./ask-worker.fixture.ts', import.meta.url).pathname

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      outgoing: Schema.Array(Schema.Json),
      pending: Schema.NullOr(
        Schema.Struct({
          runId: Schema.String,
          questions: Schema.Array(Schema.Struct({ question: Schema.String })),
          toolCallId: Schema.String,
        }),
      ),
      ended: Schema.NullOr(Schema.Struct({ runId: Schema.String })),
    }),
  ),
)

const run = async (database: string, stage: 'ask' | 'answer') => {
  const child = Bun.spawn([process.execPath, worker, database, stage], {
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ])

  if (code !== 0) {
    throw new Error(`Codex fixture ${stage} exited with ${code}: ${stderr}`)
  }

  return decode(stdout)
}

let directory: string
let asked: Awaited<ReturnType<typeof run>>
let answered: Awaited<ReturnType<typeof run>>

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'harness-codex-ask-'))

  const database = join(directory, 'threads.sqlite')

  asked = await run(database, 'ask')

  answered = await run(database, 'answer')
})

afterAll(() => rm(directory, { recursive: true, force: true }))

test('sends the answer with the Codex call ID after a new process opens the thread', () => {
  expect(asked.pending).toMatchObject({
    questions: [{ question: 'Which city?' }],
    toolCallId: 'call_city',
  })

  expect(asked.ended).toBeNull()
  expect(asked.outgoing).toHaveLength(1)

  expect(answered.outgoing).toMatchObject([
    {
      input: [
        { role: 'developer', content: 'Test prompt' },
        { role: 'user', content: 'Help me choose a city.' },
        {
          type: 'function_call',
          name: 'ask',
          call_id: 'call_city',
          arguments: '{"questions":[{"question":"Which city?"}]}',
        },
        { type: 'function_call_output', call_id: 'call_city', output: 'Oslo' },
      ],
    },
  ])

  expect(answered.pending).toBeNull()
  expect(answered.ended?.runId).toBe(asked.pending?.runId)
})
