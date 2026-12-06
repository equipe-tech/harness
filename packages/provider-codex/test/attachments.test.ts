import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Schema } from 'effect'

import { imageBase64 } from '../../agent-loop/src/attachment.fixture.ts'

const Report = Schema.fromJsonString(
  Schema.Struct({
    outgoing: Schema.Array(Schema.Json),
    reason: Schema.NullOr(Schema.String),
    summary: Schema.NullOr(Schema.String),
    recall: Schema.NullOr(Schema.String),
  }),
)

const directory = await mkdtemp(join(tmpdir(), 'codex-attachments-'))

const database = join(directory, 'threads.sqlite')
const worker = new URL('./attachment-worker.fixture.ts', import.meta.url).pathname

const stage = async (name: string) => {
  const child = Bun.spawn([process.execPath, worker, database, name], {
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [code, out, err] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ])

  if (code !== 0) {
    throw new Error(`Attachment fixture exited with ${code}: ${err}`)
  }

  return Schema.decodeUnknownSync(Report)(out)
}

let first: typeof Report.Type
let resumed: typeof Report.Type
let missing: typeof Report.Type
let compact: typeof Report.Type

beforeAll(async () => {
  first = await stage('first')

  resumed = await stage('resume')

  missing = await stage('missing')

  compact = await stage('compact')
})

afterAll(() => rm(directory, { recursive: true, force: true }))

const imageMessage = {
  role: 'user',
  content: [
    { type: 'input_text', text: 'Read the calibration image.' },
    { type: 'input_image', detail: 'auto', image_url: `data:image/png;base64,${imageBase64}` },
  ],
}

test('sends the same Codex image after a new process opens the thread', () => {
  expect(first.outgoing).toMatchObject([{ input: expect.arrayContaining([imageMessage]) }])
  expect(resumed.outgoing).toMatchObject([{ input: expect.arrayContaining([imageMessage]) }])
})

test('fails before sending a request when the saved image is missing', () => {
  expect(missing.reason).toBe('AttachmentMissing')
  expect(missing.outgoing).toEqual([])
})

test('names the image in the compacted request and recall without sending its bytes', () => {
  expect(compact.reason).toBeNull()
  expect(compact.summary).toContain('Attachments: "calibration.png"')
  expect(compact.recall).toContain('Attachments: "calibration.png"')

  expect(compact.outgoing).toMatchObject([
    {
      input: expect.arrayContaining([
        { role: 'user', content: expect.stringContaining('calibration.png') },
      ]),
    },
  ])

  expect(JSON.stringify(compact.outgoing)).not.toContain(imageBase64)
  expect(compact.recall).not.toContain(imageBase64)
})
