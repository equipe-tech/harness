import { Schema } from 'effect'

export const readReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ updating: Schema.Boolean }),
      Schema.Struct({ owned: Schema.Boolean }),
    ]),
  ),
)
