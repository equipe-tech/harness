import { DesktopNodeRequest } from '@harness/contracts/desktop-nodes'
import { Clock, Duration, Effect, Option, Redacted, Schema } from 'effect'
import type { Session, WebContents } from 'electron'

import { verifyLocalPairing } from './local-pairing.ts'
import { destination } from './navigation.ts'
import { nodeChannels, pairingKey } from './node-channels.ts'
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
  on(event: 'focus', listener: () => void): void
  once(event: 'closed', listener: () => void): void
  readonly webContents: Pick<WebContents, 'executeJavaScriptInIsolatedWorld'> & {
    getURL(): string
    on(event: 'did-navigate', listener: (event: unknown, url: string) => void): void
    on(
      event: 'did-navigate-in-page',
      listener: (event: unknown, url: string, main: boolean) => void,
    ): void
    on(
      event: 'did-start-navigation',
      listener: (event: {
        readonly isMainFrame: boolean
        readonly isSameDocument: boolean
        readonly url: string
      }) => void,
    ): void
    once(event: 'render-process-gone', listener: () => void): void
    readonly mainFrame: { readonly url: string; send(channel: string, event: unknown): void }
    readonly session: Pick<Session, 'fetch'>
    readonly ipc: {
      on(channel: string, listener: (event: Sender, input: unknown) => void | Promise<void>): void
    }
  }
}

type Workspace = { readonly origin: string }

type Power = {
  on(event: 'resume', listener: () => void): void
  on(event: 'unlock-screen', listener: () => void): void
  off(event: 'resume', listener: () => void): void
  off(event: 'unlock-screen', listener: () => void): void
}

const root = (workspace: Workspace, url: string) =>
  destination(workspace.origin, url) === 'Workspace' && URL.parse(url)?.pathname === '/'

const documentBridge = (
  contents: NodeWindow['webContents'],
  workspace: Workspace,
  current: () => boolean,
  write: (frame: string) => void,
  clock: Clock.Clock,
) => {
  const lifetime = new AbortController()
  const { signal } = lifetime
  const frame = contents.mainFrame
  let document: string | undefined
  let pairing: Effect.Success<ReturnType<typeof verifyLocalPairing>> | undefined
  let pending: Array<() => void> = []

  const close = () => {
    lifetime.abort()

    pending = []

    pairing = undefined

    if (document) {
      const previous = document

      document = undefined

      write(nodeRequest(previous, null))
    }
  }

  const read = async () => {
    const saved: unknown = await contents.executeJavaScriptInIsolatedWorld(1001, [
      { code: `localStorage.getItem(${JSON.stringify(pairingKey)})` },
    ])

    return typeof saved === 'string' ? saved : null
  }

  const authorize = async () => {
    const saved = await read()

    if (signal.aborted) {
      return
    }

    pairing = await Effect.runPromise(
      verifyLocalPairing(workspace.origin, contents.session, saved),
      { signal },
    )

    const remaining = pairing.expires - clock.currentTimeMillisUnsafe()

    if (remaining <= 0) {
      return close()
    }

    Effect.runFork(
      clock.sleep(Duration.millis(remaining)).pipe(Effect.andThen(Effect.sync(close))),
      { signal },
    )
  }

  let queue = authorize().catch(close)

  const valid = () =>
    !signal.aborted &&
    current() &&
    frame === contents.mainFrame &&
    root(workspace, frame.url) &&
    root(workspace, contents.getURL())

  const flush = async () => {
    const batch = pending

    pending = []

    if (!valid()) {
      return close()
    }

    const saved = await read()

    if (
      !pairing ||
      !valid() ||
      saved !== Redacted.value(pairing.saved) ||
      clock.currentTimeMillisUnsafe() >= pairing.expires
    ) {
      return close()
    }

    for (const send of batch) {
      send()
    }
  }

  const dispatch = (send: () => void) => {
    pending.push(send)

    if (pending.length === 1) {
      queue = queue.then(flush).catch(close)
    }

    return queue
  }

  const request = (request: DesktopNodeRequest) =>
    dispatch(() => {
      document ??= crypto.randomUUID()

      write(nodeRequest(document, request))
    })

  return {
    close,
    request,
    wake: (verify: boolean) => (document ? request({ _tag: 'Wake', verify }) : undefined),
    receive: (line: string) => {
      if (!document) {
        return
      }

      const event = readNodeEvent(line, document)

      if (event) {
        return dispatch(() => frame.send(nodeChannels.event, event))
      }
    },
  }
}

export const windowNodes = (
  window: NodeWindow,
  active: () => Workspace | undefined,
  write: (frame: string) => void,
  power: Power,
  clock = Effect.runSync(Clock.Clock),
) => {
  const contents = window.webContents
  let bridge: ReturnType<typeof documentBridge> | undefined

  const retire = () => {
    bridge?.close()

    bridge = undefined
  }

  contents.on('did-start-navigation', ({ isMainFrame, isSameDocument, url }) => {
    const workspace = active()

    if (
      workspace &&
      isMainFrame &&
      !isSameDocument &&
      destination(workspace.origin, url) === 'Workspace'
    ) {
      retire()
    }
  })

  contents.on('did-navigate-in-page', (_, url, main) => {
    const workspace = active()

    if (main && (!workspace || !root(workspace, url))) {
      retire()
    }
  })

  contents.on('did-navigate', (_, url) => {
    retire()

    const workspace = active()

    if (workspace && root(workspace, url)) {
      bridge = documentBridge(
        contents,
        workspace,
        () => !window.isDestroyed() && active() === workspace,
        write,
        clock,
      )
    }
  })

  contents.once('render-process-gone', retire)

  const returned = () => void bridge?.wake(true)

  window.on('focus', () => void bridge?.wake(false))

  power.on('resume', returned)

  power.on('unlock-screen', returned)

  window.once('closed', () => {
    power.off('resume', returned)

    power.off('unlock-screen', returned)

    retire()
  })

  const trusted = ({ sender, senderFrame }: Sender) =>
    !window.isDestroyed() && sender === contents && senderFrame === contents.mainFrame

  contents.ipc.on(nodeChannels.revoke, (event) => {
    if (trusted(event)) {
      retire()
    }
  })

  contents.ipc.on(nodeChannels.request, (event, input: unknown) => {
    if (!bridge || !trusted(event)) {
      return
    }

    const request = decodeRequest(input)

    if (Option.isSome(request)) {
      return bridge.request(request.value)
    }
  })

  return { retire, receive: (line: string) => bridge?.receive(line) }
}
