import { expect, test } from 'bun:test'

import { Effect, Layer } from 'effect'

import { imageAttachment } from '../../../../../packages/agent-loop/src/attachment.fixture.ts'
import { workspaceHttp, workspaceRequests } from '../../workspace-rpc.test-utils.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { UploadImage } from './UploadImage.ts'

const requests = workspaceRequests('UploadAttachment')

const upload = (parts: ReadonlyArray<string>, name: string) =>
  Effect.exit(UploadImage.make({ file: new File([...parts], name, { type: 'image/png' }) }).effect)

test('an empty file never reaches the server', async () => {
  const received: Array<string> = []

  const server = requests.toLayer({
    UploadAttachment: ({ name }) => {
      received.push(name)

      return Effect.succeed(imageAttachment)
    },
  })

  const [empty, full] = await Effect.all([
    upload([], 'empty.png'),
    upload(['image'], 'full.png'),
  ]).pipe(
    Effect.provide(
      UploadImage.layer.pipe(
        Layer.provide(WorkspaceClient.layer),
        Layer.provide(workspaceHttp(requests)),
        Layer.provide(server),
      ),
    ),
    Effect.scoped,
    Effect.runPromise,
  )

  expect(empty).toMatchObject({ _tag: 'Failure' })
  expect(full).toMatchObject({ _tag: 'Success' })
  expect(received).toEqual(['full.png'])
})
