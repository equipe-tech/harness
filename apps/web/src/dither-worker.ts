import { renderDither } from './settings/dither-pixels.ts'
import type { DitherInput } from './settings/dither-pixels.ts'

const isValidRequest = (data: DitherInput | null | undefined): data is DitherInput =>
  data !== null &&
  data !== undefined &&
  typeof data === 'object' &&
  typeof data.image === 'object' &&
  typeof data.settings === 'object' &&
  typeof data.settings.size === 'number' &&
  typeof data.settings.strength === 'number' &&
  typeof data.settings.contrast === 'number'

globalThis.addEventListener(
  'message',
  ({ data, ports: [reply] }: MessageEvent<DitherInput | null | undefined>) => {
    if (reply === undefined || !isValidRequest(data)) {
      reply?.postMessage(null)

      return
    }

    renderDither(data).then(
      (blob) => reply.postMessage(blob),
      () => reply.postMessage(null),
    )
  },
)
