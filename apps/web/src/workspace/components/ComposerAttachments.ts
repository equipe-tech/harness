import type { Html } from 'effect/ui/html'

import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import type { DraftImage } from '../attachment-draft.ts'
import { isImageFile } from '../attachment-files.ts'
import { attachedFile } from './AttachedFile.ts'
import type { ImageControls } from './Composer.ts'
import { PreviewImage } from './PreviewImage.ts'

const imageThumbnail = <M>(h: Html.H<M>, image: DraftImage, controls: ImageControls<M>) =>
  h.li
    .key(image.key)
    .class(isImageFile(image.file) ? 'composer-image' : 'composer-file')
    .attr('aria-busy', `${image._tag === 'Uploading'}`)
    .children(
      isImageFile(image.file)
        ? h.img.attrs({ alt: image.file.name }).onMount(PreviewImage({ file: image.file }))
        : attachedFile(h, image.file),
      image._tag === 'Uploading'
        ? h.span.class('composer-image-upload').children(threadStatus(h, 'Running'))
        : h.button
            .class('composer-image-remove')
            .attrs({ type: 'button', ...namedHint(`Remove ${image.file.name}`) })
            .disabled(controls.sending)
            .on('click', () => controls.remove(image.key))
            .children(icon(h, 'close')),
    )

export const composerImages = <M>(h: Html.H<M>, controls: ImageControls<M>) =>
  controls.images.length > 0 &&
  h.ul
    .class('composer-images')
    .attr('aria-label', 'Attachments')
    .children(controls.images.map((image) => imageThumbnail(h, image, controls)))
