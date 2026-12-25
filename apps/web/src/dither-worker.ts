import type { DitherRequest } from './settings/background-dither.ts'
import { renderDither } from './settings/dither-pixels.ts'

globalThis.addEventListener(
  'message',
  ({ data, ports: [reply] }: MessageEvent<typeof DitherRequest.Type>) => {
    renderDither(data).then(
      (blob) => reply?.postMessage(blob),
      () => reply?.postMessage(null),
    )
  },
)
