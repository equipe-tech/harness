import { Schema } from 'effect'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

import type { WallpaperOperation } from '../background-image.ts'
import { rowText } from './RowText.ts'

const isFile = Schema.is(Schema.instanceOf(File))
const action = buttonClass({ variant: 'secondary', size: 'xs' })

const chooserText = (image: Blob | null) => {
  const label = image === null ? 'Choose background' : 'Change background'
  const filename = isFile(image) && image.name ? image.name : undefined
  const description = filename ? 'background-filename' : undefined
  const caption = image === null ? 'Choose…' : (filename ?? 'Change…')

  return { label, description, caption, title: filename ?? label }
}

type BackgroundImage<M> = {
  readonly image: Blob | null
  readonly operation: typeof WallpaperOperation.Type
  readonly chosen: (files: ReadonlyArray<File>) => M
  readonly removed: M
}

export const backgroundImageRow = <M>(
  h: Html.H<M>,
  { image, operation, chosen, removed }: BackgroundImage<M>,
) => {
  const { label, description, caption, title } = chooserText(image)

  return h.div.class('settings-row background-image').children(
    rowText(h, {
      id: 'background-image',
      title: 'Background image',
      detail: 'Shown behind New chat',
    }),
    h.div.class('settings-row-control background-actions').children(
      operation !== 'Idle' &&
        h.span
          .class('settings-row-detail')
          .attr('role', 'status')
          .children(operation + '…'),
      h.label
        .class(action)
        .attr('title', title)
        .children(
          h.span.class('truncate').attr('id', description).children(caption),
          h.input
            .class('visually-hidden')
            .attrs({
              type: 'file',
              accept: 'image/png,image/jpeg,image/webp,image/gif',
              'aria-label': label,
              'aria-describedby': description,
            })
            .disabled(operation === 'Removing')
            .value('')
            .on('change', ({ files }) => chosen(files)),
        ),
      image !== null &&
        h.button
          .class(action)
          .attrs({ type: 'button', 'aria-label': 'Remove background' })
          .disabled(operation !== 'Idle')
          .on('click', removed)
          .children('Remove'),
    ),
  )
}
