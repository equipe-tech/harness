import type { Html } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import { changedDraft } from './app-saved-drafts.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { DraftImageViewer } from './workspace/components/DraftImageViewer.ts'
import { openableImage, replacedImage } from './workspace/replaced-images.ts'
import { blankDraft, updateDraft } from './workspace/thread-draft.ts'

export const draftImageUpdates = {
  OpenedImage: AppDef.update('OpenedImage', ($, { id, key }) =>
    $.evolve({ openedImage: { id, key } }),
  ),
  ClosedImage: AppDef.update('ClosedImage', ($) => $.evolve({ openedImage: null })),
  ReplacedImage: AppDef.update('ReplacedImage', ($, { id, key, file, attachment }) =>
    $.combine(
      ($) =>
        $.evolve({
          drafts: (drafts) =>
            updateDraft(drafts, id, (draft) => ({
              ...replacedImage(draft, key, file, attachment),
              recall: null,
            })),
        }),
      changedDraft($.model, id),
    ),
  ),
}

export const draftImageViewer = (
  h: Html.H<typeof AppMessage.Type>,
  { openedImage, drafts }: AppModel,
) =>
  DraftImageViewer(h, {
    key: 'draft-image',
    props: openableImage(
      (openedImage && drafts[openedImage.id]) ?? blankDraft,
      openedImage?.key ?? null,
    ),
    onEmit: {
      Closed: () => AppMessage.ClosedImage(),
      Replaced: (replaced) =>
        openedImage === null
          ? undefined
          : AppMessage.ReplacedImage({ id: openedImage.id, ...replaced }),
    },
  })
