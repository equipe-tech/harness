import type { Schema } from 'effect'

export const probeModel = 'claude-haiku-4-5-20251001'

type StreamEvent = { readonly type: string; readonly [field: string]: Schema.Json }

const messageStart = {
  type: 'message_start',
  message: {
    id: 'msg_probe',
    type: 'message',
    role: 'assistant',
    model: probeModel,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 0 },
  },
} satisfies StreamEvent

export const streamReply = (events: ReadonlyArray<StreamEvent>) =>
  new Response(
    [messageStart, ...events]
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
