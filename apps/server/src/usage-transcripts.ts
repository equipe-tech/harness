import { DateTime, Option, Schema } from 'effect'

export type UsageRecord = {
  readonly id: string
  readonly session: string
  readonly project: string
  readonly model: string
  readonly speed: string
  readonly at: number
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly cacheWriteHour: number
  readonly replaces?: string
}

export const TranscriptState = Schema.Struct({
  session: Schema.String,
  project: Schema.String,
  model: Schema.String,
  speed: Schema.String,
  total: Schema.String,
  identified: Schema.Boolean,
  copiedAt: Schema.NullOr(Schema.Natural),
  snapshot: Schema.NullOr(Schema.Struct({ id: Schema.String, amounts: Schema.String })),
})

export type TranscriptState = typeof TranscriptState.Type

export const newTranscript: TranscriptState = {
  session: '',
  project: '',
  model: '',
  speed: 'standard',
  total: '',
  identified: false,
  copiedAt: null,
  snapshot: null,
}

type Reading = {
  readonly state: TranscriptState
  readonly records: ReadonlyArray<UsageRecord>
}

export type TranscriptFormat = {
  readonly markers: ReadonlyArray<string>
  readonly read: (line: string, state: TranscriptState) => Reading
}

const Count = Schema.optional(Schema.NullOr(Schema.Natural))

const optionalText = Schema.optional(Schema.NullOr(Schema.String))

const instant = (timestamp: string) =>
  Option.getOrUndefined(Option.map(DateTime.make(timestamp), DateTime.toEpochMillis))

const spent = ({ input, output, cacheRead, cacheWrite }: UsageRecord) =>
  input + output + cacheRead + cacheWrite > 0

const claudeTokens = {
  input_tokens: Count,
  output_tokens: Count,
  cache_read_input_tokens: Count,
  cache_creation_input_tokens: Count,
  cache_creation: Schema.optional(
    Schema.NullOr(Schema.Struct({ ephemeral_1h_input_tokens: Count })),
  ),
}

const ClaudeTokens = Schema.Struct(claudeTokens)

const ClaudeLine = Schema.Struct({
  type: Schema.Literal('assistant'),
  timestamp: Schema.String,
  sessionId: Schema.String,
  requestId: optionalText,
  cwd: optionalText,
  message: Schema.Struct({
    id: Schema.NonEmptyString,
    model: Schema.NonEmptyString,
    usage: Schema.Struct({
      ...claudeTokens,
      speed: optionalText,
      iterations: Schema.optional(
        Schema.NullOr(
          Schema.Array(Schema.Struct({ ...claudeTokens, type: optionalText, model: optionalText })),
        ),
      ),
    }),
  }),
})

const decodeClaude = Schema.decodeUnknownOption(Schema.fromJsonString(ClaudeLine))

const claudeAmounts = (usage: typeof ClaudeTokens.Type) => ({
  input: usage.input_tokens ?? 0,
  output: usage.output_tokens ?? 0,
  cacheRead: usage.cache_read_input_tokens ?? 0,
  cacheWrite: usage.cache_creation_input_tokens ?? 0,
  cacheWriteHour: usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
})

const claudeRecords = ({
  timestamp,
  sessionId,
  requestId,
  cwd,
  message: { id: message, model, usage },
}: typeof ClaudeLine.Type): ReadonlyArray<UsageRecord> => {
  const at = instant(timestamp)

  if (at === undefined || model === '<synthetic>') {
    return []
  }

  const id = `claude:${message}:${requestId ?? ''}`

  const shared = {
    session: sessionId,
    project: cwd ?? '',
    speed: usage.speed ?? 'standard',
    at,
  }

  const advice = (usage.iterations ?? []).flatMap((iteration, index) =>
    iteration.type === 'advisor_message' && iteration.model
      ? [
          {
            ...shared,
            id: `${id}:${index}`,
            model: iteration.model,
            ...claudeAmounts(iteration),
          },
        ]
      : [],
  )

  return [{ ...shared, id, model, ...claudeAmounts(usage) }, ...advice].filter(spent)
}

export const claudeTranscript: TranscriptFormat = {
  markers: ['"usage"'],
  read: (line, state) => ({
    state,
    records: Option.match(decodeClaude(line), { onNone: () => [], onSome: claudeRecords }),
  }),
}

const CodexTokens = Schema.Struct({
  input_tokens: Schema.Natural,
  output_tokens: Schema.Natural,
  cached_input_tokens: Count,
  cache_write_input_tokens: Count,
})

const codexAmounts = (usage: typeof CodexTokens.Type) => {
  const cacheRead = usage.cached_input_tokens ?? 0
  const cacheWrite = usage.cache_write_input_tokens ?? 0

  return {
    input: Math.max(0, usage.input_tokens - cacheRead - cacheWrite),
    output: usage.output_tokens,
    cacheRead,
    cacheWrite,
    cacheWriteHour: 0,
  }
}

const Spawned = Schema.Struct({
  subagent: Schema.Struct({
    thread_spawn: Schema.Struct({ parent_thread_id: Schema.String }),
  }),
})

const isSpawned = Schema.is(Spawned)

const CodexLine = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('session_meta'),
    timestamp: Schema.String,
    payload: Schema.Struct({
      id: Schema.String,
      cwd: optionalText,
      forked_from_id: optionalText,
      source: Schema.optional(Schema.Unknown),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal('turn_context'),
    payload: Schema.Struct({ model: optionalText, cwd: optionalText }),
  }),
  Schema.Struct({
    type: Schema.Literal('token_usage_record'),
    timestamp: Schema.String,
    payload: Schema.Struct({
      response_id: Schema.NonEmptyString,
      model: optionalText,
      usage: CodexTokens,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal('event_msg'),
    payload: Schema.Struct({
      type: Schema.Literal('thread_settings_applied'),
      thread_settings: Schema.Struct({ service_tier: optionalText }),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal('event_msg'),
    timestamp: Schema.String,
    payload: Schema.Struct({
      type: Schema.Literal('token_count'),
      info: Schema.Struct({ last_token_usage: CodexTokens, total_token_usage: CodexTokens }),
    }),
  }),
])

type CodexLine = typeof CodexLine.Type

type Tagged<Type extends CodexLine['type']> = Extract<CodexLine, { type: Type }>

const decodeCodex = Schema.decodeUnknownOption(Schema.fromJsonString(CodexLine))

const speeds = new Map([
  ['fast', 'fast'],
  ['priority', 'fast'],
  ['ultrafast', 'ultrafast'],
])

const started = (
  { timestamp, payload }: Tagged<'session_meta'>,
  state: TranscriptState,
): TranscriptState => {
  if (state.session !== '') {
    return state
  }

  const copied = Boolean(payload.forked_from_id) || isSpawned(payload.source)

  return {
    ...state,
    session: payload.id,
    project: payload.cwd ?? '',
    copiedAt: copied ? (instant(timestamp) ?? null) : null,
  }
}

const recorded = (
  { timestamp, payload }: Tagged<'token_usage_record'>,
  state: TranscriptState,
): Reading => {
  const at = instant(timestamp)
  const model = payload.model ?? state.model

  if (at === undefined || model === '') {
    return { state, records: [] }
  }

  const { session, project, speed, snapshot } = state
  const amounts = codexAmounts(payload.usage)
  const replaces = snapshot?.amounts === JSON.stringify(amounts) ? snapshot.id : undefined

  const record = {
    id: `codex:${payload.response_id}`,
    session,
    project,
    model,
    speed,
    at,
    ...amounts,
    ...(replaces !== undefined && { replaces }),
  }

  return {
    state: { ...state, identified: true, snapshot: null },
    records: [record].filter(spent),
  }
}

const copyGap = 1000

const counted = (
  timestamp: string,
  info: { readonly last_token_usage: typeof CodexTokens.Type; readonly total_token_usage: unknown },
  state: TranscriptState,
): Reading => {
  const at = instant(timestamp)
  const total = JSON.stringify(info.total_token_usage)

  if (at === undefined || state.model === '' || total === state.total) {
    return { state, records: [] }
  }

  if (state.copiedAt !== null && at - state.copiedAt < copyGap) {
    return { state: { ...state, total, copiedAt: at }, records: [] }
  }

  const next = { ...state, total, copiedAt: null }

  if (state.identified) {
    return { state: next, records: [] }
  }

  const { session, project, model, speed } = state
  const id = `codex:${session}:${at}:${total}`
  const amounts = codexAmounts(info.last_token_usage)

  const record = {
    id,
    session,
    project,
    model,
    speed,
    at,
    ...amounts,
  }

  return {
    state: { ...next, snapshot: { id, amounts: JSON.stringify(amounts) } },
    records: [record].filter(spent),
  }
}

const codexReading = (line: CodexLine, state: TranscriptState): Reading => {
  switch (line.type) {
    case 'session_meta':
      return { state: started(line, state), records: [] }
    case 'turn_context': {
      const { model, cwd } = line.payload

      return {
        state: {
          ...state,
          model: model ?? state.model,
          project: cwd ?? state.project,
          identified: false,
          snapshot: null,
        },
        records: [],
      }
    }
    case 'token_usage_record':
      return recorded(line, state)
    case 'event_msg':
      return line.payload.type === 'token_count' && 'timestamp' in line
        ? counted(line.timestamp, line.payload.info, state)
        : { state: appliedSpeed(line.payload, state), records: [] }
  }
}

const appliedSpeed = (
  payload: Tagged<'event_msg'>['payload'],
  state: TranscriptState,
): TranscriptState =>
  payload.type === 'thread_settings_applied'
    ? { ...state, speed: speeds.get(payload.thread_settings.service_tier ?? '') ?? 'standard' }
    : state

export const codexTranscript: TranscriptFormat = {
  markers: [
    '"session_meta"',
    '"turn_context"',
    '"token_usage_record"',
    '"thread_settings_applied"',
    '"token_count"',
  ],
  read: (line, state) =>
    Option.match(decodeCodex(line), {
      onNone: () => ({ state, records: [] }),
      onSome: (decoded) => codexReading(decoded, state),
    }),
}
