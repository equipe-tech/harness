import { InputId, ThreadId } from '@harness/contracts/ids'
import {
  CreateThread as CreateThreadRequest,
  ProjectChoice,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { NewChat as NewChatData, ProjectCheckout } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { BrowseFolders } from '../../queries/BrowseFolders.ts'
import { GetNewChat } from '../../queries/GetNewChat.ts'
import { GetProjectCheckout } from '../../queries/GetProjectCheckout.ts'
import { fileSearchDebounce, SearchFiles } from '../../queries/SearchFiles.ts'
import { ModelPreferences, preferredNewChat } from '../../settings/model-preferences.ts'
import {
  addedImages,
  attachmentIds,
  emptyAttachments,
  failedImage,
  limitNotice,
  pickedImages,
  removedImage,
  uploadedImage,
  uploadFailureText,
} from '../attachment-draft.ts'
import type { PickedImage } from '../attachment-draft.ts'
import { commandMessage } from '../composer-commands.ts'
import {
  closedTrigger,
  dismissedTrigger,
  highlightedRow,
  nextTrigger,
  withoutTriggerText,
  withTriggerChip,
} from '../composer-trigger.ts'
import { fileChip } from '../file-mentions.ts'
import { editedChips, submittedMentions, withChipsOfImages } from '../image-chips.ts'
import { emptyMessage } from '../message-draft.ts'
import { branchMenu, machineMenu, modelChoiceMenu, projectMenu } from '../new-chat-menus.ts'
import {
  NewChatMessage,
  NewChatModel,
  checkoutChoice,
  chosenProject,
  closedMenu,
  failureCopy,
  isPath,
  modelSettings,
  newChatCommands,
  newChatDrawer,
  newChatFileSearch,
  newChatModel,
  retriedCreate,
  sendBlocked,
} from '../new-chat-state.ts'
import { ProjectsTag } from '../projects-tag.ts'
import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'
import { chipEditor } from './ChipEditor.ts'
import {
  composerFrame,
  composerImages,
  composerToolbar,
  fieldDrop,
  imageDropArea,
  sendButton,
  UploadImage,
} from './Composer.ts'
import type { ImageControls } from './Composer.ts'
import { fieldDrawer } from './ComposerDrawer.ts'
import { usageMeter } from './UsageMeter.ts'

export const NewChatEvents = UiSchema.TaggedEnum({ Created: { id: ThreadId } })

export class CreateThread extends Command.Service<CreateThread>()('workspace/CreateThread', {
  args: CreateThreadRequest.fields,
  success: ThreadId,
  error: WorkspaceError,
  invalidates: () => [ProjectsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.CreateThread(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

class AddProject extends Command.Service<AddProject>()('workspace/AddProject', {
  args: { path: Schema.NonEmptyString },
  success: ProjectChoice,
  error: WorkspaceError,
  invalidates: () => [ProjectsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ path }) => client.AddProject({ path }).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

const queries = {
  newChat: { query: GetNewChat, args: () => ({}) },
  folders: {
    query: BrowseFolders,
    args: ({ model }: { readonly model: NewChatModel }) =>
      model.open === 'Project' && isPath(model.search) ? { path: model.search } : undefined,
  },
  checkout: {
    query: GetProjectCheckout,
    args: ({
      model,
      props,
      queries: loaded,
    }: {
      readonly model: NewChatModel
      readonly props: { readonly project: string | null }
      readonly queries: {
        readonly newChat: AsyncResult.AsyncResult<NewChatData, WorkspaceError>
      }
    }) => {
      if (!AsyncResult.isSuccess(loaded.newChat)) {
        return undefined
      }

      const project = chosenProject(loaded.newChat.value, model, props.project)

      return project === undefined ? undefined : { project }
    },
  },
  files: {
    query: SearchFiles,
    debounce: fileSearchDebounce,
    args: ({
      model,
      props,
      queries: loaded,
    }: {
      readonly model: NewChatModel
      readonly props: { readonly project: string | null }
      readonly queries: {
        readonly newChat: AsyncResult.AsyncResult<NewChatData, WorkspaceError>
        readonly checkout: AsyncResult.AsyncResult<ProjectCheckout, WorkspaceError>
      }
    }) => newChatFileSearch(model, loaded, props.project),
  },
}

const NewChatDef = Html.component({
  name: 'NewChat',
  props: Schema.Struct({
    project: Schema.NullOr(Schema.String),
    live: Schema.Boolean,
    models: ModelPreferences,
  }),
  model: NewChatModel,
  message: NewChatMessage,
  events: NewChatEvents,
  queries,
})

const pickedProject = NewChatDef.update('PickedProject', ($, { value }) => {
  if (value === 'add') {
    return $.evolve({ open: 'Project', search: '~/' })
  }

  if (value?.startsWith('folder:')) {
    const path = value.slice('folder:'.length)
    const folders = $.queries.folders

    const folder = AsyncResult.isSuccess(folders)
      ? folders.value.find((entry) => entry.path === path)
      : undefined

    if (folder?.added) {
      return $.evolve({ ...closedMenu, project: path, base: null, worktree: null })
    }

    return $.evolve(closedMenu).run(
      AddProject.make({ path }).pipe(
        Command.match({
          onSuccess: (project) => NewChatMessage.AddedProject({ project }),
          onFailure: ({ reason }) => NewChatMessage.FailedAddProject({ reason }),
        }),
      ),
    )
  }

  if (value?.startsWith('project:')) {
    return $.evolve({
      ...closedMenu,
      project: value.slice('project:'.length),
      base: null,
      worktree: null,
    })
  }

  return $.evolve(closedMenu)
})

const pickedCheckout = NewChatDef.update('PickedCheckout', ($, { value }) => {
  if (value === 'worktree:new') {
    return $.evolve({
      ...closedMenu,
      newWorktree: (current) => !current || $.model.worktree !== null,
      worktree: null,
    })
  }

  if (value?.startsWith('existing:')) {
    return $.evolve({ ...closedMenu, worktree: value.slice('existing:'.length) })
  }

  if (value?.startsWith('branch:')) {
    return $.evolve({ ...closedMenu, base: value.slice('branch:'.length), worktree: null })
  }

  return $.evolve(closedMenu)
})

const submittedDraft = NewChatDef.update('SubmittedDraft', ($, { newInputId }) => {
  const data = $.queries.newChat
  const loaded = $.queries.checkout

  if (!AsyncResult.isSuccess(data) || sendBlocked($.model, $.props.live)) {
    return $.model
  }

  const project = chosenProject(data.value, $.model, $.props.project)
  const checkout = checkoutChoice(AsyncResult.isSuccess(loaded) ? loaded.value : undefined, $.model)

  if (project === undefined || checkout === undefined) {
    return $.model
  }

  const { model, thinking, speed, account } = newChatModel(
    preferredNewChat(data.value, $.props.models),
    $.model,
  )

  const mentions = submittedMentions($.model)

  const input = retriedCreate($.model.submitted, {
    inputId: newInputId,
    text: $.model.message.text,
    ...($.model.images.length > 0 && { attachmentIds: attachmentIds($.model) }),
    ...(mentions.length > 0 && { mentions }),
    project,
    checkout,
    model,
    thinking,
    speed,
    ...(account !== null && { account }),
  })

  const { inputId } = input

  return $.evolve({ submitted: input, sending: true, error: null, uploadErrors: [] }).run(
    CreateThread.make(input).pipe(
      Command.match({
        onSuccess: (id) => NewChatMessage.SucceededCreate({ id, inputId }),
        onFailure: ({ reason }) => NewChatMessage.FailedCreate({ inputId, reason }),
      }),
    ),
  )
})

const requestedOpenMenu = NewChatDef.update('RequestedOpenMenu', ($, { menu }) =>
  $.evolve({ open: menu, search: '' }),
)

const ranCommand = NewChatDef.update('RanCommand', ($, { name }) => {
  const { trigger } = $.model
  const message = commandMessage(newChatCommands, $.model, name)

  return trigger._tag !== 'Open' || message === undefined
    ? $.model
    : $.combine(
        ($) =>
          $.evolve({
            message: withoutTriggerText($.model.message, trigger),
            trigger: closedTrigger,
          }),
        ($) => requestedOpenMenu($, message),
      )
})

const pickedFile = NewChatDef.update('PickedFile', ($, { path }) => {
  const { trigger } = $.model

  return trigger._tag !== 'Open' || $.model.sending
    ? $.model
    : $.evolve({
        message: withTriggerChip($.model.message, trigger, fileChip(path)),
        trigger: closedTrigger,
      })
})

const uploadImages = (uploads: ReadonlyArray<PickedImage>) =>
  uploads.map(({ key, file }) =>
    UploadImage.make({ file }).pipe(
      Command.match({
        onSuccess: (attachment) => NewChatMessage.UploadedImage({ key, attachment }),
        onFailure: ({ reason }) => NewChatMessage.FailedImage({ key, reason }),
      }),
    ),
  )

const submit = () =>
  NewChatMessage.SubmittedDraft({ newInputId: InputId.make(crypto.randomUUID()) })

const composerNotice = (model: NewChatModel) =>
  uploadFailureText(model.uploadErrors) ??
  (model.error === null ? undefined : failureCopy[model.error]) ??
  limitNotice(model)

const newChatView = NewChatDef.fragment((h, model: NewChatModel, data: NewChatData) => {
  const project = chosenProject(data, model, h.props.project)
  const loaded = AsyncResult.isSuccess(h.queries.checkout) ? h.queries.checkout.value : undefined
  const ready = project !== undefined && checkoutChoice(loaded, model) !== undefined
  const chosen = newChatModel(data, model)
  const settings = modelSettings(data, chosen)

  const images: ImageControls<typeof NewChatMessage.Type> = {
    images: model.images,
    uploadErrors: model.uploadErrors,
    sending: model.sending,
    accepting: h.props.live && settings.imageInput && !model.sending,
    add: (files) => NewChatMessage.AddedImages({ images: pickedImages(files) }),
    remove: (key) => NewChatMessage.RemovedImage({ key }),
    draggedIn: NewChatMessage.DraggedFilesIn(),
    draggedOut: NewChatMessage.DraggedFilesOut(),
  }

  const drawer = newChatDrawer(model, h.queries.files)

  const { area, overlay } = imageDropArea(h, h.div.class('new-chat'), {
    images,
    dragging: model.draggingFiles,
    draggedIn: NewChatMessage.DraggedFilesIn(),
    draggedOut: NewChatMessage.DraggedFilesOut(),
  })

  return area.children(
    composerFrame(h, {
      drawer,
      label: 'New chat',
      live: h.props.live,
      notice: composerNotice(model),
      submit,
      raised: [
        composerImages(h, images),
        chipEditor(h, {
          message: model.message,
          placeholder: 'Ask anything, @ to mention, / for actions',
          readOnly: model.sending,
          edit: (message, caret) => NewChatMessage.EditedDraft({ message, caret }),
          moved: (caret) => NewChatMessage.MovedCaret({ caret }),
          submit,
          drop: fieldDrop(images),
          drawer: fieldDrawer(h, drawer),
        }),
        composerToolbar(h, modelChoiceMenu(h, data, model, chosen), images, [
          settings.meters && usageMeter(h, 'Quota', settings.meters.quota.usedPercent),
        ]),
      ],
      context: [
        projectMenu(
          h,
          data,
          model,
          project,
          AsyncResult.isSuccess(h.queries.folders) ? h.queries.folders.value : [],
        ),
        loaded && loaded.branches.length > 0 && branchMenu(h, loaded, model),
        machineMenu(h, data, model),
        sendButton(h, {
          sending: model.sending,
          disabled: sendBlocked(model, h.props.live && ready),
        }),
      ],
    }),
    overlay,
  )
})

export const NewChatNoDeps = NewChatDef.make({
  init: () => ({
    message: emptyMessage,
    trigger: closedTrigger,
    submitted: null,
    sending: false,
    ...emptyAttachments,
    error: null,
    draggingFiles: false,
    open: null,
    search: '',
    project: null,
    added: [],
    base: null,
    newWorktree: true,
    worktree: null,
    settings: null,
  }),
  update: {
    EditedDraft: ($, { message, caret }) => {
      const { draft, uploads } = editedChips($.model, message)

      return $.evolve({ ...draft, trigger: nextTrigger($.model.trigger, message, caret) }).run(
        ...uploadImages(uploads),
      )
    },
    MovedCaret: ($, { caret }) =>
      $.evolve({ trigger: nextTrigger($.model.trigger, $.model.message, caret) }),
    HighlightedDrawerRow: ($, { row }) =>
      $.evolve({ trigger: highlightedRow($.model.trigger, row) }),
    ClosedDrawer: ($) => $.evolve({ trigger: dismissedTrigger($.model.trigger) }),
    RanCommand: ranCommand,
    PickedFile: pickedFile,
    AddedImages: ($, { images }) => {
      const { draft, uploads } = addedImages($.model, images)

      return $.evolve({ ...draft, draggingFiles: false }).run(...uploadImages(uploads))
    },
    UploadedImage: ($, { key, attachment }) => $.evolve(uploadedImage($.model, key, attachment)),
    FailedImage: ($, { key, reason }) =>
      $.evolve(withChipsOfImages(failedImage($.model, key, reason))),
    RemovedImage: ($, { key }) => $.evolve(withChipsOfImages(removedImage($.model, key))),
    DraggedFilesIn: ($) => $.evolve({ draggingFiles: true }),
    DraggedFilesOut: ($) => $.evolve({ draggingFiles: false }),
    SubmittedDraft: submittedDraft,
    SucceededCreate: ($, { id, inputId }) =>
      $.model.submitted?.inputId === inputId
        ? $.evolve({
            message: emptyMessage,
            trigger: closedTrigger,
            submitted: null,
            sending: false,
            ...emptyAttachments,
          }).emit(NewChatEvents.Created({ id }))
        : $.model,
    FailedCreate: ($, { inputId, reason }) =>
      $.model.submitted?.inputId === inputId
        ? $.evolve({ sending: false, error: reason })
        : $.model,
    RequestedOpenMenu: requestedOpenMenu,
    RequestedCloseMenu: ($, { menu }) => ($.model.open === menu ? $.evolve(closedMenu) : $.model),
    EditedMenuSearch: ($, { menu, text }) =>
      $.model.open === menu ? $.evolve({ search: text }) : $.model,
    PickedProject: pickedProject,
    AddedProject: ($, { project }) =>
      $.evolve({
        project: project.path,
        added: (added) => [...added.filter(({ path }) => path !== project.path), project],
        base: null,
        worktree: null,
        error: null,
      }),
    FailedAddProject: ($, { reason }) => $.evolve({ error: reason }),
    PickedCheckout: pickedCheckout,
    PickedModelSettings: ($, { settings }) =>
      $.model.sending ? $.model : $.evolve({ settings, error: null }),
  },
  view: (h, model) => {
    const { newChat } = h.queries

    if (!AsyncResult.isSuccess(newChat)) {
      return h.div
        .class('workspace-notice')
        .attr('role', AsyncResult.isFailure(newChat) ? 'alert' : 'status')
        .children(
          AsyncResult.isFailure(newChat)
            ? 'Could not load projects and models. Refresh to try again.'
            : 'Loading projects…',
        )
    }

    return newChatView(h, model, preferredNewChat(newChat.value, h.props.models))
  },
})

export const NewChat = NewChatNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetNewChat.layer,
      BrowseFolders.layer,
      GetProjectCheckout.layer,
      SearchFiles.layer,
      CreateThread.layer,
      AddProject.layer,
      UploadImage.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
