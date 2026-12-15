import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { Effect, Redacted, Stream } from 'effect'

import { access, selection, setup } from './attachments.fixture.ts'
import { run } from './scenario.test-utils.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'

test('permits observation but rejects resume and rename while startup owns the placed thread', async () => {
  await run(
    Effect.gen(function* () {
      const { directory, threads, rpc, url } = yield* setup()
      const inputId = InputId.make('reserved')

      const reserved = yield* threads.starts.reserve({
        ...selection,
        project: directory,
        checkout: { _tag: 'Current' },
        inputId,
        background: true,
        text: 'First prompt',
      })

      if (reserved._tag !== 'Start') {
        return yield* Effect.die('Expected a new reservation')
      }

      const { id } = reserved

      yield* threads.create({
        ...selection,
        startId: id,
        origin: inputId,
        cwd: directory,
        systemPrompt: 'Fixture',
      })

      const headers = { authorization: `Bearer ${Redacted.value(access)}` }

      const follow = (resume: boolean) =>
        workspaceStream(url, (live) =>
          live.FollowThread({ id, after: 0, resume }, { headers }),
        ).pipe(Stream.runCollect, Effect.result)

      expect(yield* follow(false)).toMatchObject({ _tag: 'Success', success: [] })

      expect(yield* follow(true)).toMatchObject({
        _tag: 'Failure',
        failure: { reason: 'Busy' },
      })

      const rename = rpc.RenameThread({ id, title: 'Replacement' })

      expect(yield* rename.pipe(Effect.result)).toMatchObject({
        _tag: 'Failure',
        failure: { reason: 'Busy' },
      })

      expect((yield* rpc.GetThread({ id })).title).toBe('First prompt')

      yield* threads.starts.settle(id, null)

      yield* rename

      expect((yield* rpc.GetThread({ id })).title).toBe('Replacement')
    }),
  )
})
