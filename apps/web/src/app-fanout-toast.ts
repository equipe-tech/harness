import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'
import { Toaster } from 'effect/ui/kit'

export class AnnounceFanout extends Command.Service<AnnounceFanout>()('app/AnnounceFanout', {
  args: {
    key: Schema.String,
    title: Schema.String,
    description: Schema.optionalKey(Schema.String),
    type: Schema.Literals(['started', 'unsent']),
  },
  mode: 'switch',
  group: ['key'],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Toaster,
      (toaster) =>
        ({ key, ...toast }) =>
          toaster
            .add({ id: key, ...toast })
            .pipe(Effect.andThen(Effect.never), Effect.ensuring(toaster.close(key))),
    ),
  )
}
