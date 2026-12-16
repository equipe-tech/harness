import { attachmentCountLimit, detectImageMediaType } from '@harness/contracts/input-attachment'
import { cellImageByteLimit } from '@harness/contracts/thread-event'
import { Result } from 'effect'
import { Base64 } from 'effect/encoding'
import type { JSValueHandle, QuickJS } from 'quickjs-wasi'

import type { WorkerMessage } from './cell-protocol.ts'

type ImageOutput = Extract<WorkerMessage, { _tag: 'Image' }>

export const cellImageBudget = () => {
  let count = 0
  let remaining = cellImageByteLimit

  return (size: number) => {
    if (count >= attachmentCountLimit || size > remaining) {
      return undefined
    }

    remaining -= size

    return ++count
  }
}

const imageBytes = (value: JSValueHandle) => {
  if (!value.isString) {
    return { bytes: value.toUint8Array(), declared: undefined }
  }

  const data = value.toString().trim()
  const prefix = /^data:(image\/[a-z]+);base64,/.exec(data)
  const bytes = Result.getOrUndefined(Base64.decode(prefix ? data.slice(prefix[0].length) : data))

  return { bytes, declared: prefix?.[1] }
}

export const imageBridge = (vm: QuickJS, send: (message: ImageOutput) => void) => {
  const reserve = cellImageBudget()

  return (value: JSValueHandle) => {
    const { bytes, declared } = imageBytes(value)
    const mediaType = bytes && detectImageMediaType(bytes)

    if (!bytes || !mediaType || (declared && declared !== mediaType)) {
      return vm.false
    }

    if (!reserve(bytes.length)) {
      return vm.undefined
    }

    send({ _tag: 'Image', mediaType, bytes })

    return vm.true
  }
}
