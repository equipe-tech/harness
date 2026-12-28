import { FollowedPullRequest } from '@harness/contracts/pull-request'
import { Effect, Schema, Stream } from 'effect'
import { Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { followedRecords } from '../followed-records.ts'
import { PullRequestWatch } from '../services/PullRequestWatch.ts'

export const FollowedRecords = Schema.NullOr(
  Schema.Struct({ byKey: Schema.Record(Schema.String, FollowedPullRequest) }),
)

const FollowedPullRequestsMessage = UiSchema.TaggedEnum({
  ReceivedRecords: { records: Schema.Array(FollowedPullRequest) },
})

export const FollowedPullRequests = Html.component({
  name: 'FollowedPullRequests',
  props: Schema.Struct({ generation: Schema.NullOr(Schema.Natural) }),
  model: Schema.Struct({ records: FollowedRecords }),
  message: FollowedPullRequestsMessage,
  shares: { schema: FollowedRecords, value: ({ model }) => model.records },
}).make({
  init: () => ({ records: null }),
  update: {
    ReceivedRecords: ($, { records }) => $.evolve({ records: () => followedRecords(records) }),
  },
  subscriptions: ({ props: { generation } }) => [
    generation !== null &&
      Subscription.make('followed-pull-requests', [generation], () =>
        Stream.unwrap(Effect.map(PullRequestWatch, (watch) => watch.followed)).pipe(
          Stream.map((records) => FollowedPullRequestsMessage.ReceivedRecords({ records })),
          Stream.catch(() => Stream.empty),
        ),
      ),
  ],
  parts: () => ({}),
})

const nothingFollowed = followedRecords([])

export const FollowedReader = Html.component({
  name: 'FollowedReader',
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { followed: { provider: FollowedPullRequests, optional: true } },
}).make({
  init: () => ({}),
  update: {},
  parts: ({ reads: { followed } }) => ({
    followed: followed === undefined ? nothingFollowed : followed,
  }),
})
