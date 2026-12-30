import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Html } from 'effect/ui/html'

import { GetBoardSetting } from '../../queries/GetBoardSetting.ts'

export const BoardAccess = Html.component({
  name: 'BoardAccess',
  props: Schema.Struct({ open: Schema.Boolean }),
  model: Schema.Struct({}),
  message: Schema.Never,
  restore: false,
  queries: {
    setting: {
      query: GetBoardSetting,
      args: ({ props }) => (props.open ? {} : undefined),
      restore: false,
    },
  },
}).make({
  init: () => ({}),
  update: {},
  parts: ({ queries }) => ({
    enabled: AsyncResult.isSuccess(queries.setting) && queries.setting.value,
  }),
})
