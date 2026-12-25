import { ThreadEventData } from '@harness/contracts/thread-event'
import { Option, Schema } from 'effect'

const { status, answer } = ThreadEventData.cases.ThreadRequestClosed.fields

const decodeOutcome = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ status, answer, reason: Schema.optionalKey(Schema.String) }),
  ),
)

export const requestOutcome = (text: string) => Option.getOrUndefined(decodeOutcome(text))
