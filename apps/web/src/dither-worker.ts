import { Option, Schema } from 'effect'

import { DitherRequest, renderDither } from './settings/background-dither.ts'

const decodeRequest = Schema.decodeUnknownOption(DitherRequest)

globalThis.addEventListener('message', ({ data, ports: [reply] }: MessageEvent<unknown>) => {
  const request = decodeRequest(data)

  if (reply === undefined || Option.isNone(request)) {
    reply?.postMessage(null)

    return
  }

  renderDither(request.value).then(
    (blob) => reply.postMessage(blob),
    () => reply.postMessage(null),
  )
})
