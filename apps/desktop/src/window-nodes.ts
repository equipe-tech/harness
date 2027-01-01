import { DesktopNodeRequest } from '@harness/contracts/desktop-nodes'
import { Option, Schema } from 'effect'

import { nodeChannels } from './node-channels.ts'
import { nodeRequest, readNodeEvent } from './node-pipe.ts'

const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(DesktopNodeRequest), {
  onExcessProperty: 'error',
})

type Sender = {
  readonly sender: unknown
  readonly senderFrame: { readonly url: string } | null
}

type NodeWindow = {
  isDestroyed(): boolean
  once(event: 'closed', listener: () => void): void
  readonly webContents: {
    getURL(): string
    on(event: 'did-navigate', listener: (event: unknown, url: string) => void): void
    once(event: 'render-process-gone', listener: () => void): void
    readonly mainFrame: { readonly url: string; send(channel: string, event: unknown): void }
    readonly ipc: { on(channel: string, listener: (event: Sender, input: unknown) => void): void }
  }
}

export const windowNodes = (
  window: NodeWindow,
  trusted: (url: string) => boolean,
  write: (frame: string) => void,
) => {
  const contents = window.webContents
  let document: string | undefined

  const workspace = (url: string) => trusted(url) && URL.parse(url)?.pathname === '/'

  const dispose = () => {
    if (document) {
      write(nodeRequest(document, null))

      document = undefined
    }
  }

  contents.on('did-navigate', (_, url) => {
    dispose()

    if (workspace(url)) {
      document = crypto.randomUUID()
    }
  })

  contents.once('render-process-gone', dispose)

  window.once('closed', dispose)

  contents.ipc.on(nodeChannels.request, ({ sender, senderFrame }, input: unknown) => {
    if (
      !document ||
      window.isDestroyed() ||
      sender !== contents ||
      senderFrame !== contents.mainFrame ||
      !workspace(senderFrame.url)
    ) {
      return
    }

    const request = decodeRequest(input)

    if (Option.isSome(request)) {
      write(nodeRequest(document, request.value))
    }
  })

  return (line: string) => {
    if (!document || window.isDestroyed() || !workspace(contents.getURL())) {
      return
    }

    const event = readNodeEvent(line, document)

    if (event) {
      contents.mainFrame.send(nodeChannels.event, event)
    }
  }
}
