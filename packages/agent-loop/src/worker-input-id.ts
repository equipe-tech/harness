import { InputId } from '@harness/contracts/ids'
import type { ToolCallId } from '@harness/contracts/ids'

const taskPrefix = 'task:'
const messagePrefix = 'message:'

export const taskInputId = (toolCallId: ToolCallId) => InputId.make(taskPrefix + toolCallId)

export const messageInputId = (toolCallId: ToolCallId) => InputId.make(messagePrefix + toolCallId)

export const workerInputPrefixes = [taskPrefix, messagePrefix] as const

export const isWorkerInputId = (id: InputId) =>
  workerInputPrefixes.some((prefix) => id.startsWith(prefix))
