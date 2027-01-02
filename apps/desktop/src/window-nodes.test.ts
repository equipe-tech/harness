import { afterAll, beforeAll, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { EnvironmentId } from '@harness/contracts/ids'
import { workspaceEnvironment } from '@harness/contracts/workspace-environment'
import { Clock, Effect, Exit, FileSystem, Redacted, Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { mintSession, sessionCrypto, sessionKey } from '../../server/src/browser-session.ts'
import { node } from '../../server/src/environment-node.fixture.ts'
import { nodeChannels } from './node-channels.ts'
import { nodeEvent, readNodeRequest } from './node-pipe.ts'
import { windowNodes } from './window-nodes.ts'

const scope = Scope.makeUnsafe()

const server = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'local-' })
  const socket = join(directory, 'workspace.sock')
  const bytes = crypto.getRandomValues(new Uint8Array(32))

  const { target, scope: workspace } = yield* node('local', bytes, {
    socket,
    token: Redacted.make(crypto.randomUUID()),
  })

  const secret = yield* sessionKey(bytes)
  const now = yield* Clock.currentTimeMillis
  const renewed = yield* mintSession(secret, now + 1, target.expected)
  const remote = yield* mintSession(secret, now, target.expected, 'Node')
  const session = Redacted.value(target.token)
  const expires = Number(session.split('.', 1)[0])

  const stored = (token = session, environment = target.expected) =>
    JSON.stringify({ session: token, workspace, environment: workspaceEnvironment(environment) })

  return { socket, origin: target.origin, stored, expires, renewed, remote, session }
})

let local: Effect.Success<typeof server>

beforeAll(async () => {
  local = await Effect.runPromise(
    server.pipe(
      Effect.provide([BunServices.layer, sessionCrypto]),
      Scope.provide(scope),
      Effect.timeout('30 seconds'),
    ),
  )
})

afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)))

const key = crypto.randomUUID()
const id = EnvironmentId.make(crypto.randomUUID())
const list = { _tag: 'List', key } as const
const listed = { _tag: 'Listed', key, ids: [id] } as const

type Listener = (
  event: { sender: unknown; senderFrame: { url: string } | null },
  input: unknown,
) => void | Promise<void>

const workspace = (clock?: Clock.Clock) => {
  const listeners = new Map<string, Listener>()
  const messages: Array<unknown> = []
  const frames: Array<string> = []
  const url = local.origin + '/?thread=first'
  let active = { origin: local.origin }
  let saved: string | null = local.stored()
  let read = () => Promise.resolve(saved)

  const mainFrame = {
    url,
    send: (channel: string, event: unknown) => messages.push([channel, event]),
  }

  const sender = Object.assign(new EventEmitter(), {
    ipc: { on: (channel: string, listener: Listener) => listeners.set(channel, listener) },
    mainFrame,
    getURL: () => mainFrame.url,
    executeJavaScriptInIsolatedWorld: () => read(),
    session: {
      fetch: (href: string | Request, init?: RequestInit) =>
        fetch(href, { ...init, unix: local.socket, proxy: false }),
    },
  })

  const power = new EventEmitter()

  const window = Object.assign(new EventEmitter(), {
    webContents: sender,
    isDestroyed: () => false,
  })

  const { retire, receive } = windowNodes(
    window,
    () => active,
    (frame) => frames.push(frame),
    power,
    clock,
  )

  const navigate = (href = url) => {
    mainFrame.url = href

    sender.emit('did-navigate', {}, href)
  }

  const send = (
    request: unknown,
    from: unknown = sender,
    frame: { url: string } | null = mainFrame,
  ) =>
    listeners.get(nodeChannels.request)?.(
      { sender: from, senderFrame: frame },
      JSON.stringify(request),
    )

  const revoke = () =>
    listeners.get(nodeChannels.revoke)?.({ sender, senderFrame: mainFrame }, undefined)

  const hold = () => {
    const held = Promise.withResolvers<void>()
    const resumed = Promise.withResolvers<void>()

    read = () => {
      const before = saved

      held.resolve()

      read = () => Promise.resolve(saved)

      return resumed.promise.then(() => before)
    }

    return { reading: held.promise, release: resumed.resolve }
  }

  return {
    [Symbol.dispose]: retire,
    navigate,
    send,
    frames,
    messages,
    emit: receive,
    sender,
    window,
    power,
    revoke,
    hold,
    url,
    store: (value: string | null) => {
      saved = value
    },
    replace: () => {
      active = { origin: local.origin }
    },
  }
}

test('a root document without a local pairing cannot list nodes', async () => {
  using desktop = workspace()

  for (const saved of [
    null,
    local.stored('4700000000000.v1.' + 'a'.repeat(43)),
    local.stored(local.remote),
    local.stored(local.session, id),
  ]) {
    desktop.store(saved)

    desktop.navigate()

    await desktop.send(list)
  }

  expect(desktop.frames).toEqual([])
})

test('only the paired top level document can issue fixed node operations without headers or routes', async () => {
  using desktop = workspace()
  const { navigate, send, frames, sender, url } = desktop

  await send(list)

  navigate(local.origin + '/visual-page')

  await send(list)

  navigate('http://127.0.0.1:1/')

  await send(list)

  navigate()

  await send(list, {})

  await send(list, sender, null)

  await send(list, sender, { url })

  await send({ ...list, host: 'other' })

  const rpc = { _tag: 'Request', tag: 'ListProjects', id: 1, payload: null }
  const operation = { _tag: 'Command', id, generation: crypto.randomUUID(), key }

  await send({ ...operation, rpc: { ...rpc, headers: [['authorization', 'Bearer arbitrary']] } })

  await send({ ...operation, rpc: { ...rpc, tag: 'OpenTerminal' } })

  await send({ ...operation, _tag: 'Watch', rpc: { ...rpc, tag: 'AddAccount' } })

  await send({ ...operation, _tag: 'Watch', rpc: { ...rpc, tag: 'CloneRepository' } })

  expect(frames).toEqual([])

  await send({ ...operation, rpc })

  expect(frames.map(readNodeRequest)).toMatchObject([{ request: { ...operation, rpc } }])
})

test('reload and close retire each document once and never forward late results', async () => {
  const { navigate, send, frames, messages, emit, window, sender } = workspace()

  navigate()

  await send(list)

  navigate()

  await send(list)

  const [first, reset, second] = frames.map(readNodeRequest)

  if (!first || !reset || !second) {
    throw new Error('Missing document')
  }

  expect(reset).toEqual({ document: first.document, request: null })
  expect(second.document).not.toEqual(first.document)

  await emit(nodeEvent(first.document, listed))

  expect(messages).toEqual([])

  await emit(nodeEvent(second.document, listed))

  expect(messages).toEqual([[nodeChannels.event, listed]])

  window.emit('closed')

  sender.emit('render-process-gone')

  await send(list)

  await emit(nodeEvent(second.document, listed))

  expect(messages).toHaveLength(1)

  expect(frames.slice(3).map(readNodeRequest)).toEqual([
    { document: second.document, request: null },
  ])
})

const begin = async (desktop: ReturnType<typeof workspace>) => {
  desktop.navigate()

  await desktop.send(list)

  const frame = desktop.frames.map(readNodeRequest).at(-1)

  if (!frame?.request) {
    throw new Error('Missing paired request')
  }

  return frame.document
}

test('a resume, an unlock or a focus wakes only the current paired document that used its nodes', async () => {
  using desktop = workspace()

  const { power, window } = desktop

  desktop.navigate()

  power.emit('resume')

  await desktop.send(list)

  const [first] = desktop.frames.map(readNodeRequest)

  if (!first) {
    throw new Error('Missing paired request')
  }

  const { document } = first

  power.emit('resume')

  power.emit('unlock-screen')

  window.emit('focus')

  await desktop.send(list)

  await desktop.revoke()

  power.emit('resume')

  window.emit('closed')

  expect(desktop.frames.map(readNodeRequest)).toEqual([
    { document, request: list },
    { document, request: { _tag: 'Wake', verify: true } },
    { document, request: { _tag: 'Wake', verify: true } },
    { document, request: { _tag: 'Wake', verify: false } },
    { document, request: list },
    { document, request: null },
  ])

  expect(power.eventNames()).toEqual([])
})

test('clearing the session closes the scope instead of delivering a reply, even before a redirect', async () => {
  using desktop = workspace()

  const document = await begin(desktop)

  desktop.store(null)

  await desktop.emit(nodeEvent(document, listed))

  desktop.store(local.stored())

  await desktop.send(list)

  expect(desktop.messages).toEqual([])
  expect(desktop.frames.slice(1).map(readNodeRequest)).toEqual([{ document, request: null }])
})

test('a renewed pairing cannot use a previous document to send even at the same origin', async () => {
  using desktop = workspace()

  const document = await begin(desktop)

  desktop.store(local.stored(local.renewed))

  await desktop.send(list)

  expect(desktop.frames.slice(1).map(readNodeRequest)).toEqual([{ document, request: null }])

  const next = await begin(desktop)

  expect(next).not.toEqual(document)
})

test('changing the pairing before the first request cannot rebind the current document', async () => {
  using desktop = workspace()

  desktop.navigate()

  desktop.store(local.stored(local.renewed))

  await desktop.send(list)

  expect(desktop.frames).toEqual([])
})

test('lock retires in order, fences an outstanding read and cannot cancel a fresh document', async () => {
  using desktop = workspace()

  const first = await begin(desktop)

  const { reading, release } = desktop.hold()
  const delivery = desktop.emit(nodeEvent(first, listed))

  await reading

  const request = desktop.send(list)

  await desktop.revoke()

  const second = await begin(desktop)

  release()

  await Promise.all([delivery, request])

  await desktop.emit(nodeEvent(second, listed))

  expect(desktop.frames.map(readNodeRequest)).toEqual([
    { document: first, request: list },
    { document: first, request: null },
    { document: second, request: list },
  ])

  expect(desktop.messages).toEqual([[nodeChannels.event, listed]])
})

test('work arriving during a storage check does not inherit that check', async () => {
  using desktop = workspace()

  const first = await begin(desktop)

  const { reading, release } = desktop.hold()
  const earlier = desktop.emit(nodeEvent(first, listed))

  await reading

  desktop.store(null)

  const requests = [desktop.send(list), desktop.send(list)]

  release()

  await Promise.all([earlier, ...requests])

  expect(desktop.frames.slice(1).map(readNodeRequest)).toEqual([{ document: first, request: null }])
})

test('service replacement at the same origin retires the old sender and its results', async () => {
  using desktop = workspace()

  const first = await begin(desktop)

  desktop.replace()

  await desktop.emit(nodeEvent(first, listed))

  await desktop.send(list)

  expect(desktop.messages).toEqual([])
  expect(desktop.frames.slice(1).map(readNodeRequest)).toEqual([{ document: first, request: null }])
})

test('only same-document thread navigation retains a verified scope', async () => {
  using desktop = workspace()

  const first = await begin(desktop)

  const navigation = { isMainFrame: true, url: local.origin + '/?thread=second' }

  desktop.sender.emit('did-start-navigation', { ...navigation, isSameDocument: true })

  await desktop.send(list)

  desktop.sender.emit('did-start-navigation', { ...navigation, isSameDocument: false })

  await desktop.emit(nodeEvent(first, listed))

  await desktop.send(list)

  expect(desktop.messages).toEqual([])

  expect(desktop.frames.slice(1).map(readNodeRequest)).toEqual([
    { document: first, request: list },
    { document: first, request: null },
  ])
})

test('local authorization expires while idle and blocks subsequent requests and replies', async () => {
  const clock = await Effect.runPromise(TestClock.make().pipe(Scope.provide(scope)))

  await Effect.runPromise(clock.setTime(local.expires - 1))

  using desktop = workspace(clock)

  const first = await begin(desktop)

  await Effect.runPromise(clock.setTime(local.expires))

  expect(desktop.frames.slice(1).map(readNodeRequest)).toEqual([{ document: first, request: null }])

  await desktop.emit(nodeEvent(first, listed))

  await desktop.send(list)

  expect(desktop.messages).toEqual([])
  expect(desktop.frames).toHaveLength(2)
})
