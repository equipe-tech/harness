import type { JSValueHandle } from 'quickjs-wasi'

import { BoundedOutput, outputCapacity, outputPreview } from './bounded-output.ts'

const gap = '\n[Cell output omitted at the retention limit.]\n'

export type RetainedText = { readonly text: string; readonly truncated?: true }

export const retainCellText = (text: string, marker = gap): RetainedText =>
  Buffer.byteLength(text) <= outputCapacity
    ? { text }
    : {
        text: outputPreview(Buffer.from(text), outputCapacity - Buffer.byteLength(marker), marker),
        truncated: true,
      }

const outputPart = (value: JSValueHandle) => {
  const text = value.toString()

  if (text !== '<null>') {
    return text
  }

  using length = value.getProp('length')

  return length.toNumber() === text.length ? text : undefined
}

export const guestOutput = (head: JSValueHandle, tail?: JSValueHandle): RetainedText => {
  const prefix = outputPart(head)
  const suffix = tail ? outputPart(tail) : ''

  return prefix === undefined || suffix === undefined
    ? { text: '[Cell output incomplete: conversion failed.]', truncated: true }
    : retainCellText(prefix + suffix, tail ? '' : undefined)
}

export class CellOutput {
  private readonly buffer = new BoundedOutput()
  private truncated = false
  private pending = false

  get hasContent(): boolean {
    return this.truncated || this.buffer.size > 0
  }

  append({ text, truncated }: RetainedText): void {
    if (this.pending) {
      this.buffer.append('\n')
    }

    this.pending = true
    this.truncated ||= truncated === true

    this.buffer.append(text)
  }

  drain(marker = gap): RetainedText | undefined {
    if (!this.pending) {
      return undefined
    }

    const truncated = this.truncated || this.buffer.size > outputCapacity
    const limit = truncated ? outputCapacity - Buffer.byteLength(marker) : outputCapacity
    const text = this.buffer.take(limit, marker)

    this.pending = false
    this.truncated = false

    return truncated ? { text, truncated } : { text }
  }
}
