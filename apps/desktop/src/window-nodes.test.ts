import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'

import { EnvironmentId } from '@harness/contracts/ids'

import { nodeChannels } from './node-channels.ts'
import { nodeEvent, readNodeRequest } from './node-pipe.ts'
import { windowNodes } from './window-nodes.ts'

const url = 'http://127.0.0.1:4567/?thread=first'
const key = crypto.randomUUID()
const id = EnvironmentId.make(crypto.randomUUID())
const list = { _tag: 'List', key }

const workspace = () => {
  const ipc = new EventEmitter()
  const messages: Array<unknown> = []
  const frames: Array<string> = []

  const mainFrame = {
    url,
    send: (channel: string, event: unknown) => messages.push([channel, event]),
  }

  const sender = Object.assign(new EventEmitter(), { ipc, mainFrame, getURL: () => mainFrame.url })

  const window = Object.assign(new EventEmitter(), {
    webContents: sender,
    isDestroyed: () => false,
  })

  const emit = windowNodes(
    window,
    (href) => new URL(href).origin === 'http://127.0.0.1:4567',
    (frame) => frames.push(frame),
  )

  const navigate = (href = url) => {
    mainFrame.url = href

    sender.emit('did-navigate', {}, href)
  }

  const send = (request: unknown, from: unknown = sender, frame: unknown = mainFrame) => {
    ipc.emit(nodeChannels.request, { sender: from, senderFrame: frame }, JSON.stringify(request))
  }

  return { navigate, send, frames, messages, emit, sender, window }
}

test('only the paired top level document can issue fixed node operations without headers or routes', () => {
  const { navigate, send, frames, sender } = workspace()

  send(list)

  navigate('http://127.0.0.1:4567/visual-page')

  send(list)

  navigate('http://127.0.0.1:6543/')

  send(list)

  navigate()

  send(list, {})

  send(list, sender, null)

  send(list, sender, { url })

  send({ ...list, host: 'other' })

  const rpc = { _tag: 'Request', tag: 'ListProjects', id: 1, payload: null }
  const operation = { _tag: 'Command', id, generation: crypto.randomUUID(), key }

  send({ ...operation, rpc: { ...rpc, headers: [['authorization', 'Bearer arbitrary']] } })

  send({ ...operation, rpc: { ...rpc, tag: 'OpenTerminal' } })

  send({ ...operation, _tag: 'Watch', rpc: { ...rpc, tag: 'AddAccount' } })

  send({ ...operation, _tag: 'Watch', rpc: { ...rpc, tag: 'CloneRepository' } })

  expect(frames).toEqual([])

  send({ ...operation, rpc })

  expect(frames.map(readNodeRequest)).toMatchObject([{ request: { ...operation, rpc } }])
})

test('reload and close retire each document once and never forward late results', () => {
  const { navigate, send, frames, messages, emit, window, sender } = workspace()

  navigate()

  send(list)

  navigate()

  send(list)

  const [first, reset, second] = frames.map(readNodeRequest)

  if (!first || !reset || !second) {
    throw new Error('Missing document')
  }

  expect(reset).toEqual({ document: first.document, request: null })
  expect(second.document).not.toEqual(first.document)

  const listed = { _tag: 'Listed', key, ids: [id] } as const

  emit(nodeEvent(first.document, listed))

  expect(messages).toEqual([])

  emit(nodeEvent(second.document, listed))

  expect(messages).toEqual([[nodeChannels.event, listed]])

  window.emit('closed')

  sender.emit('render-process-gone')

  send(list)

  emit(nodeEvent(second.document, listed))

  expect(messages).toHaveLength(1)

  expect(frames.slice(3).map(readNodeRequest)).toEqual([
    { document: second.document, request: null },
  ])
})
