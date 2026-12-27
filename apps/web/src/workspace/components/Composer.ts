import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { ImageMediaType } from '@harness/contracts/input-attachment'
import {
  hasInputContent,
  SubmitThreadInput,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Command } from 'effect/ui'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import { attachmentIds, isFull, isUploading } from '../attachment-draft.ts'
import type { DraftImage, FileRejection, ImageKey } from '../attachment-draft.ts'
import { ComposerField } from '../composer-field.ts'
import type { Caret } from '../composer-trigger.ts'
import type { MentionScope } from '../mention-catalog.ts'
import { rejectsReference } from '../mention-support.ts'
import type { MessageDraft } from '../message-draft.ts'
import { modelLabel } from '../model-menu.ts'
import { quotaPaused } from '../quota-pause.ts'
import {
  requireServerSupport,
  workspaceCall,
  WorkspaceClient,
} from '../services/WorkspaceClient.ts'
import { isRunning } from '../thread-summary.ts'
import { checkoutRecovery } from './CheckoutRecovery.ts'
import { chipEditor, imageDropZone } from './ChipEditor.ts'
import type { FieldKeys } from './ChipEditor.ts'
import { composerDrawer, fieldDrawer } from './ComposerDrawer.ts'
import type { Drawer } from './ComposerDrawer.ts'
import { cancellationAction, pendingActions } from './PendingMessageActions.ts'
import { PreviewImage } from './PreviewImage.ts'
import { quotaResume } from './QuotaResume.ts'
import type { QuotaControls } from './QuotaResume.ts'
import { ThreadModelMenu } from './ThreadModelMenu.ts'
import type { SettingsFailure } from './ThreadModelMenu.ts'

export class SendThreadInput extends Command.Service<SendThreadInput>()(
  'workspace/SendThreadInput',
  {
    args: SubmitThreadInput.fields,
    success: InputId,
    error: WorkspaceError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (input) =>
        requireServerSupport(client.SubmitThreadInput(input), (defect) =>
          rejectsReference(defect, input.mentions),
        ),
    ),
  )
}

export class CancelThreadRun extends Command.Service<CancelThreadRun>()(
  'workspace/CancelThreadRun',
  { args: { id: ThreadId, runId: RunId }, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.CancelThreadRun))
}

export const contextLabel = <M>(h: Html.H<M>, name: IconName, label: string, detail?: string) => [
  icon(h, name),
  h.span.class('truncate').children(label),
  detail && h.span.class('muted context-detail').children(`· ${detail}`),
]

export type ImageControls<M> = {
  readonly images: ReadonlyArray<DraftImage>
  readonly uploadErrors: ReadonlyArray<WorkspaceError['reason'] | FileRejection>
  readonly sending: boolean
  readonly accepting: boolean
  readonly add: (files: ReadonlyArray<File>) => M
  readonly remove: (key: ImageKey) => M
  readonly draggedIn: M
  readonly draggedOut: M
}

export const acceptedImages = <M>(controls: ImageControls<M>) =>
  controls.accepting ? controls.images : undefined

const pickerKey = <M>(controls: ImageControls<M> | undefined) =>
  controls === undefined
    ? ''
    : [...controls.images.map(({ key }) => key), ...controls.uploadErrors].join(' ')

const attachmentPicker = <M>(h: Html.H<M>, controls?: ImageControls<M>) =>
  h.label
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }), 'add-attachment')
    .children(
      icon(h, 'plus'),
      h.input
        .key(pickerKey(controls))
        .class('attachment-input')
        .attrs({
          type: 'file',
          multiple: '',
          accept: ImageMediaType.literals.join(','),
          'aria-label': 'Add attachment',
          title: '',
        })
        .disabled(
          controls === undefined ||
            !controls.accepting ||
            isUploading(controls) ||
            isFull(controls),
        )
        .on('change', ({ files }) => (files.length === 0 ? undefined : controls?.add(files))),
    )

const imageThumbnail = <M>(h: Html.H<M>, image: DraftImage, controls: ImageControls<M>) =>
  h.li
    .key(image.key)
    .class('composer-image')
    .attr('aria-busy', `${image._tag === 'Uploading'}`)
    .children(
      h.img.attrs({ alt: image.file.name }).onMount(PreviewImage({ file: image.file })),
      image._tag === 'Uploading'
        ? h.span.class('composer-image-upload').children(threadStatus(h, 'Running'))
        : h.button
            .class('composer-image-remove')
            .attrs({ type: 'button', 'aria-label': `Remove ${image.file.name}` })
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

type ImageDrop<M> = {
  readonly images: ImageControls<M> | undefined
  readonly dragging: boolean
  readonly draggedIn: M
  readonly draggedOut: M
}

const imageDropOverlay = <M>(h: Html.H<M>) =>
  h.div
    .class('image-drop')
    .attr('aria-hidden', 'true')
    .children(h.div.class('image-drop-label').children(icon(h, 'plus'), 'Drop images to attach'))

export const imageDropArea = <M, R, Node extends HTMLElement, Tag extends 'main' | 'div'>(
  h: Html.H<M>,
  area: Html.Element<M, R, Html.Events, Node, Tag>,
  drop: ImageDrop<M>,
) => {
  const { images } = drop
  const listening = area.attr(imageDropZone, '').on('dragleave', () => drop.draggedOut)

  if (images === undefined || !images.accepting) {
    return { area: listening, overlay: null }
  }

  return {
    area: listening
      .dropTarget({ accepts: ['Files'], dropEffect: 'copy' })
      .on('drop', () => drop.draggedOut)
      .on('dragenter', () => drop.draggedIn),
    overlay: drop.dragging && imageDropOverlay(h),
  }
}

export const composerToolbar = <M, R = never>(
  h: Html.H<M>,
  model: View.Content<M, R>,
  images: ImageControls<M> | undefined,
  actions: View.Children<M, R>,
) =>
  h.div
    .class('composer-toolbar')
    .children(
      attachmentPicker(h, images),
      model,
      h.div.class('composer-actions').children(...actions),
    )

type Send = {
  readonly sending: boolean
  readonly disabled: boolean
}

type SubmitLook = {
  readonly look: string
  readonly label: string
  readonly busyLabel: string
  readonly name: IconName
}

const submitButton = <M>(
  h: Html.H<M>,
  { sending, disabled }: Send,
  { look, label, busyLabel, name }: SubmitLook,
) =>
  h.button
    .class(buttonClass({ iconOnly: true }), look)
    .attrs({
      type: 'submit',
      'aria-label': sending ? busyLabel : label,
      'aria-busy': `${sending}`,
    })
    .disabled(disabled)
    .children(icon(h, name))

export const sendButton = <M>(h: Html.H<M>, send: Send) =>
  submitButton(h, send, {
    look: 'send',
    label: 'Send message',
    busyLabel: 'Sending message',
    name: 'send',
  })

type Stop<M> = {
  readonly stopping: boolean
  readonly primary: boolean
  readonly stop: (() => M) | undefined
}

const stopButton = <M>(h: Html.H<M>, stop: Stop<M>) =>
  h.button
    .class(
      buttonClass({ variant: stop.primary ? 'primary' : 'secondary', iconOnly: true }),
      'send stop',
    )
    .attrs({
      type: 'button',
      'aria-label': stop.stopping ? 'Stopping run' : 'Stop run',
      'aria-busy': `${stop.stopping}`,
    })
    .disabled(stop.stopping || stop.stop === undefined)
    .on('click', () => stop.stop?.())
    .children(icon(h, 'stop'))

const continueButton = <M>(h: Html.H<M>, send: Send) =>
  submitButton(h, send, {
    look: 'send continue',
    label: 'Continue run',
    busyLabel: 'Continuing run',
    name: 'play',
  })

type Frame<M, R, S> = {
  readonly recovery?: View.Content<M, R> | undefined
  readonly resume?: View.Content<M, R> | undefined
  readonly label: string
  readonly drawer: Drawer<M> | undefined
  readonly live: boolean
  readonly notice: string | undefined
  readonly noticeAction?: View.Content<M> | undefined
  readonly submit: (() => M) | undefined
  readonly raised: View.Children<M, R>
  readonly context: View.Children<M, R> | undefined
} & ComposerSlots<M, S>

type ComposerSlots<M, R = never> = {
  readonly above?: View.Content<M, R> | undefined
  readonly tray?: View.Content<M, R> | undefined
}

export const composerFrame = <M, R = never, S = never>(h: Html.H<M>, frame: Frame<M, R, S>) =>
  h.section
    .class('composer-area')
    .attr('aria-label', frame.label)
    .children(
      frame.above,
      frame.recovery,
      frame.notice &&
        h.p
          .class('composer-notice')
          .attr('role', 'alert')
          .children(frame.notice, frame.noticeAction && ' ', frame.noticeAction),
      h.form
        .class('composer')
        .attr('data-mode', frame.live ? 'live' : 'preview')
        .on('submit', () => frame.submit?.())
        .children(
          frame.drawer === undefined
            ? (frame.tray ?? frame.resume)
            : composerDrawer(h, frame.drawer),
          h.div
            .key('composer-raised')
            .class('composer-raised')
            .children(...frame.raised),
          frame.context && h.div.class('composer-context').children(...frame.context),
        ),
    )

type Controls<M> = {
  readonly now: number | null
  readonly quota: Omit<QuotaControls<M>, 'retry'>
  readonly message: MessageDraft
  readonly blocked: boolean
  readonly recovery: WorkspaceError['reason'] | undefined
  readonly retry: M | undefined
  readonly cancelRetry: M | undefined
  readonly retryCancellation: M | undefined
  readonly continuation: { readonly blocked: boolean } | undefined
  readonly sending: boolean
  readonly running: boolean
  readonly stopping: boolean
  readonly picker: ReadonlyArray<string> | null
  readonly notice: string | undefined
  readonly edit: (message: MessageDraft, caret: Caret, rejected: ReadonlyArray<FileRejection>) => M
  readonly moved: (caret: Caret) => M
  readonly drawer: Drawer<M> | undefined
  readonly modelMenu: boolean
  readonly changedModelMenu: (open: boolean) => M
  readonly entered: () => M
  readonly submit: () => M
  readonly stop: (() => M) | undefined
  readonly keys: FieldKeys<M>
  readonly mentionScope: MentionScope | undefined
  readonly changedSettingsSave: (save: {
    readonly saving: boolean
    readonly failure: SettingsFailure | null
  }) => M
  readonly images: ImageControls<M>
}

export const modelEditable = (thread: ThreadDetail) =>
  thread.runId === undefined && !isRunning(thread)

const draftActions = <M>(h: Html.H<M>, controls: Controls<M>) => {
  if (
    controls.continuation !== undefined &&
    !hasInputContent(controls.message.text, controls.images.images.length)
  ) {
    return [
      continueButton(h, { sending: controls.sending, disabled: controls.continuation.blocked }),
    ]
  }

  const stoppable =
    controls.stop !== undefined &&
    !hasInputContent(controls.message.text, attachmentIds(controls.images).length) &&
    !controls.sending

  const stop = stoppable
    ? stopButton(h, { stopping: controls.stopping, primary: false, stop: controls.stop })
    : undefined

  return [stop ?? sendButton(h, { sending: controls.sending, disabled: controls.blocked })]
}

const composerActions = <M>(h: Html.H<M>, controls: Controls<M>, limited: boolean) => {
  if (controls.running) {
    return [stopButton(h, { stopping: controls.stopping, primary: true, stop: controls.stop })]
  }

  if (controls.retry !== undefined) {
    return pendingActions(h, controls.retry, controls.cancelRetry)
  }

  return limited
    ? [sendButton(h, { sending: controls.sending, disabled: controls.blocked })]
    : draftActions(h, controls)
}

const savedComposer = <M, R>(h: Html.H<M>, thread: ThreadDetail, slots: ComposerSlots<M, R>) =>
  composerFrame(h, {
    ...slots,
    label: 'Reply',
    drawer: undefined,
    live: false,
    notice: undefined,
    submit: undefined,
    raised: [
      chipEditor(h, {
        message: { text: '', mentions: [] },
        placeholder: '',
        readOnly: true,
        edit: undefined,
        moved: undefined,
        entered: undefined,
        images: undefined,
        drawer: undefined,
      }),
      composerToolbar(h, modelLabel(h, thread), undefined, [
        sendButton(h, { sending: false, disabled: true }),
      ]),
    ],
    context: undefined,
  })

const liveComposer = <M, R>(
  h: Html.H<M>,
  thread: ThreadDetail,
  controls: Controls<M>,
  slots: ComposerSlots<M, R>,
) =>
  composerFrame(h, {
    ...slots,
    drawer: controls.drawer,
    label: 'Reply',
    live: true,
    recovery: checkoutRecovery(h, thread.id, controls.recovery ?? null),
    notice: controls.notice,
    noticeAction: cancellationAction(h, controls.retryCancellation),
    resume: quotaResume(h, thread, controls.now, {
      ...controls.quota,
      retry: controls.continuation?.blocked === false,
    }),
    submit: controls.submit,
    raised: [
      composerImages(h, controls.images),
      chipEditor(h, {
        message: controls.message,
        placeholder: 'Reply · @ mentions · / commands · $ skills',
        readOnly: controls.sending,
        edit: controls.edit,
        moved: controls.moved,
        entered: controls.entered,
        images: acceptedImages(controls.images),
        drawer: fieldDrawer(h, controls.drawer),
        keys: controls.keys,
        mentionScope: controls.mentionScope,
        autofocusKey: thread.id,
        ref: ComposerField,
      }),
      composerToolbar(
        h,
        ThreadModelMenu(h, {
          key: thread.id,
          props: {
            id: thread.id,
            provider: thread.provider,
            model: thread.model,
            thinking: thread.thinking,
            speed: thread.speed,
            ...(thread.account && { account: thread.account }),
            editable: modelEditable(thread),
            open: controls.modelMenu,
            picker: controls.picker,
          },
          onEmit: {
            ChangedSave: controls.changedSettingsSave,
            RequestedOpen: ({ open }) => controls.changedModelMenu(open),
          },
        }),
        controls.images,
        composerActions(h, controls, quotaPaused(thread)),
      ),
    ],
    context: undefined,
  })

export const composer = <M, R = never>(
  h: Html.H<M>,
  thread: ThreadDetail,
  controls: Controls<M> | undefined,
  slots: ComposerSlots<M, R> = {},
) =>
  controls === undefined
    ? savedComposer(h, thread, slots)
    : liveComposer(h, thread, controls, slots)
