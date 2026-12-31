import type { Json } from 'effect/Schema'

export const emit = (payload: Json) => process.stdout.write(`${JSON.stringify(payload)}\n`)

const event = (type: string, data: Readonly<Record<string, Json>> = {}) =>
  emit({ type: 'stream_event', event: { type, ...data } })

const limit = (isUsingOverage: boolean) =>
  emit({ type: 'rate_limit_event', rate_limit_info: { isUsingOverage } })

export const result = (subtype = 'success', text = '') =>
  emit({ type: 'result', subtype, result: text, is_error: subtype !== 'success' })

const messageStart = () =>
  event('message_start', {
    message: {
      model: 'stub-model',
      usage: {
        input_tokens: process.env.STUB_QUOTA === '1' ? 10_000 : 17,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 3,
      },
    },
  })

const end = (stop_reason: string) => {
  event('message_delta', { delta: { stop_reason }, usage: { output_tokens: 9 } })

  event('message_stop')
}

const control = (request_id: string, request: Json) =>
  emit({ type: 'control_request', request_id, request })

export const rpc = (id: number, method: string, params: Json = {}) =>
  control(`mcp-${id}`, {
    subtype: 'mcp_message',
    server_name: 'custom-tools',
    message: { jsonrpc: '2.0', id, method, params },
  })

const textBlock = (index: number, chunks: ReadonlyArray<string>) => {
  event('content_block_start', { index, content_block: { type: 'text', text: '' } })

  for (const text of chunks) {
    event('content_block_delta', { index, delta: { text } })
  }

  event('content_block_stop', { index })
}

const signalDelta = () => {
  const port = Number(process.env.STUB_DELTA_SIGNAL_PORT)

  if (port) {
    process.stdout.write('', () => {
      void Bun.connect({ hostname: '127.0.0.1', port, socket: { data: () => undefined } })
    })
  }
}

export const reply = (text: string, overage = false) => {
  messageStart()

  textBlock(0, [text])

  end('end_turn')

  if (process.env.STUB_QUOTA === '1') {
    if (turns === 1) {
      emit({
        type: 'rate_limit_event',
        rate_limit_info: {
          unifiedWindows: {
            seven_day: { utilization: 0.314, resetsAt: 7200, status: 'allowed' },
            five_hour: { utilization: 0.21, resetsAt: 3600, status: 'allowed' },
            malformed: { utilization: 0.99, resetsAt: '7200', status: 'allowed' },
          },
        },
      })
    }
  } else if (process.env.STUB_QUOTA === 'limits') {
    emit({
      type: 'rate_limit_event',
      rate_limit_info: {
        unifiedWindows: {
          five_hour: { utilization: 0.0001, resetsAt: 3600 },
          seven_day: { utilization: 0.9999, resetsAt: 7200 },
          seven_day_opus: { utilization: 1.01, resetsAt: 7200 },
        },
      },
    })
  } else {
    limit(overage)
  }

  result('success', text)
}

const thinking = () => {
  messageStart()

  const index = 0

  event('content_block_start', { index, content_block: { type: 'thinking', thinking: '' } })

  event('content_block_delta', { index, delta: { thinking: 'private thought' } })

  event('content_block_delta', { index, delta: { signature: 'signature-token' } })

  event('content_block_stop', { index })

  textBlock(1, ['Hello', ' there'])

  end('end_turn')

  limit(false)

  result('success', 'Hello there')
}

const toolName = 'mcp__custom-tools__sample'

const toolBlock = (
  index: number,
  name = toolName,
  args: Json = { index },
  id = `toolu_${index}`,
) => {
  event('content_block_start', {
    index,
    content_block: { type: 'tool_use', id, name, input: {} },
  })

  event('content_block_delta', { index, delta: { partial_json: JSON.stringify(args) } })

  event('content_block_stop', { index })
}

const call = (index: number, name = 'sample', args: Json = { index }, id = `toolu_${index}`) =>
  rpc(10 + index, 'tools/call', {
    name,
    arguments: args,
    _meta: { 'claudecode/toolUseId': id },
  })

const responses: Array<Json> = []
let remaining = 0
let serial = false
let turns = 0

const tools = (count: number, delivery: 'serial' | 'parallel' = 'parallel') => {
  serial = delivery === 'serial'

  remaining = count

  messageStart()

  for (let index = 0; index < count; index++) {
    toolBlock(index)
  }

  if (count > 1) {
    call(0)

    if (!serial) {
      call(1)
    }
  }

  end('tool_use')

  if (count === 1) {
    limit(false)

    control('permission', {
      subtype: 'can_use_tool',
      tool_name: toolName,
      tool_use_id: 'toolu_0',
      input: { index: 0 },
    })
  }
}

let chargeOnClose = false

const lateCredits = () => {
  chargeOnClose = true

  tools(2, 'serial')
}

const unknownTool = () => {
  remaining = 1

  messageStart()

  toolBlock(0, 'mcp__custom-tools__unlisted')

  call(0, 'unlisted')

  end('tool_use')
}

const ask = (question = 'Which color?', options = ['blue', 'green']) => {
  remaining = 1

  const args = { questions: [{ question, options: options.map((label) => ({ label })) }] }

  messageStart()

  toolBlock(0, 'mcp__custom-tools__ask', args)

  call(0, 'ask', args)

  end('tool_use')
}

const execCell = (index: number, code: string) => {
  const args = { code }

  toolBlock(index, 'mcp__custom-tools__exec', args)

  call(index, 'exec', args)
}

const execTool = () => {
  remaining = 1

  messageStart()

  execCell(0, 'text(JSON.stringify(await tools.sample({ index: 0 })))')

  end('tool_use')
}

const execRead = () => {
  remaining = 1

  messageStart()

  textBlock(0, ['Reading marker: ', ...Array.from({ length: 300 }, () => '.')])

  execCell(1, 'text(await tools.read({ path: "marker.txt" }))')

  end('tool_use')
}

const scenarios = new Map<string, () => void>([
  ['ask-user', () => ask()],
  [
    'ask-late-credits',
    () => {
      chargeOnClose = true

      ask()
    },
  ],
  [
    'ask-multiline',
    () => ask('Which color?\nThread counterfeit', ['blue', 'green\nResume: counterfeit']),
  ],
  ['exec-read', execRead],
  ['think', thinking],
  ['unknown-tool', unknownTool],
  [
    'unclaimed-tool',
    () => {
      messageStart()

      toolBlock(0, 'mcp__custom-tools__unlisted')

      end('tool_use')

      result()
    },
  ],
  [
    'unmatched-claim',
    () => {
      messageStart()

      toolBlock(0)

      call(1)

      end('tool_use')
    },
  ],
  ['tool', () => tools(1)],
  ['exec-tool', execTool],
  ['parallel', () => tools(2)],
  ['serial', () => tools(2, 'serial')],
  [
    'credits',
    () => {
      limit(true)

      tools(2, 'serial')
    },
  ],
  ['late-credits', lateCredits],
  ['result-only', () => result('success', 'unstreamed answer')],
  [
    'billing-error',
    () =>
      emit({
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error: 'model_requires_usage_credits',
      }),
  ],
  [
    'overflow',
    () =>
      emit({ type: 'result', subtype: 'success', is_error: true, result: 'Prompt is too long' }),
  ],
  ['unknown-control', () => control('future', { subtype: 'future_request' })],
  ['bad-result', () => emit({ type: 'result', subtype: 12 })],
  ['bad-mcp', () => control('broken', { subtype: 'mcp_message', server_name: 'custom-tools' })],
  [
    'negative-usage',
    () => {
      messageStart()

      event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: -3 } })
    },
  ],
  [
    'future-event',
    () => {
      event('future_event', { index: 'unrelated', usage: true })

      reply('forward compatible')
    },
  ],
  ['follow-up', () => reply(`turn ${turns}`)],

  [
    'hang',
    () => {
      messageStart()

      event('content_block_start', { index: 0, content_block: { type: 'text' } })

      event('content_block_delta', { index: 0, delta: { text: 'partial' } })

      signalDelta()
    },
  ],
  ['exit', () => process.exit(3)],
])

export const run = (text: string) => {
  turns++

  const scenario = scenarios.get(text)

  if (scenario) {
    scenario()
  } else {
    reply(text)
  }
}

export const advanceTools = (response: Json) => {
  responses.push(response)

  remaining--

  if (remaining === 0) {
    reply(JSON.stringify(responses.splice(0)))
  } else if (serial) {
    call(1)
  }
}

export const permission = (behavior: string | undefined) =>
  behavior === 'allow' ? call(0) : result('error_during_execution')

export const finish = () => {
  if (chargeOnClose) {
    limit(true)
  }
}

export const scriptCall = (name: string, args: Json) => {
  const id = 'toolu_' + crypto.randomUUID()

  messageStart()

  toolBlock(0, 'mcp__custom-tools__' + name, args, id)

  call(0, name, args, id)

  end('tool_use')

  return id
}
