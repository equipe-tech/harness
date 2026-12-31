import type { Schema } from 'effect'

export const probeModel = 'claude-haiku-4-5-20251001'

type StreamEvent = { readonly type: string; readonly [field: string]: Schema.Json }

const messageStart = (model: string, id: string) =>
  ({
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 0 },
    },
  }) satisfies StreamEvent

export const streamReply = (
  events: ReadonlyArray<StreamEvent>,
  model = probeModel,
  id = 'msg_probe',
) =>
  new Response(
    [messageStart(model, id), ...events]
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )

export const textReply = (text: string, model?: string, id?: string) =>
  streamReply(
    [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ],
    model,
    id,
  )
