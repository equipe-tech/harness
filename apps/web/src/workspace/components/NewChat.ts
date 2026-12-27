import { InputId, ThreadId } from '@harness/contracts/ids'
import {
  CreateThread as CreateThreadRequest,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { NewChat as NewChatData } from '@harness/contracts/workspace-rpc'
import { Effect, Equal, Fiber, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { AddProject } from '../../projects/project-commands.ts'
import { BrowseFolders } from '../../queries/BrowseFolders.ts'
import { GetNewChat } from '../../queries/GetNewChat.ts'
import { GetProjectCheckout } from '../../queries/GetProjectCheckout.ts'
import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { ListSkills } from '../../queries/ListSkills.ts'
import { SearchFiles } from '../../queries/SearchFiles.ts'
import { CheckoutDefaults } from '../../settings/checkout-defaults.ts'
import { ModelPreferences } from '../../settings/model-preferences.ts'
import {
  addedImages,
  DraftImage,
  emptyAttachments,
  failedImage,
  removedImage,
} from '../attachment-draft.ts'
import { commandMessage } from '../composer-commands.ts'
import {
  closedTrigger,
  dismissedTrigger,
  highlightedRow,
  nextTrigger,
  withoutTriggerText,
  withTriggerChip,
} from '../composer-trigger.ts'
import { editedChips, uploadedChipImage, withChipsOfImages } from '../image-chips.ts'
import { emptyMessage } from '../message-draft.ts'
import {
  canNameWorktree,
  checkoutChoice,
  checkoutPick,
  currentCheckout,
  projectPick,
  requestedCheckout,
} from '../new-chat-checkout.ts'
import { changedNewChatDraft, NewChatDraft, newChatDraft, startedDraft } from '../new-chat-draft.ts'
import { chatImages, uploadImages } from '../new-chat-images.ts'
import {
  branchMenu,
  machineMenu,
  modelChoiceMenu,
  offersBranches,
  projectMenu,
  projectSources,
} from '../new-chat-menus.ts'
import { newChatQueries } from '../new-chat-queries.ts'
import {
  NewChatMessage,
  NewChatModel,
  chatChoices,
  chosenProject,
  closedMenu,
  composerNotice,
  groupTarget,
  initialNewChat,
  modelSettings,
  newChatCommands,
  newChatDrawer,
  newChatModel,
  pickedChatSettings,
  sendBlocked,
} from '../new-chat-state.ts'
import { newChatSubmission } from '../new-chat-submission.ts'
import { ProjectsTag } from '../projects-tag.ts'
import { requireServerSupport, WorkspaceClient } from '../services/WorkspaceClient.ts'
import { PendingMessage, submittedMessage } from '../thread-draft.ts'
import { preparation, startingConversation } from '../workspace-notice.ts'
import { chipEditor } from './ChipEditor.ts'
import {
  composerFrame,
  composerImages,
  composerRow,
  acceptedImages,
  sendButton,
} from './Composer.ts'
import { composerContext } from './ComposerContext.ts'
import { fieldDrawer, hasDrawerChoice } from './ComposerDrawer.ts'
import { UploadImage } from './UploadImage.ts'

export const NewChatEvents = UiSchema.TaggedEnum({
  Submitted: { inputId: InputId, request: Schema.optionalKey(CreateThreadRequest) },
  FailedSubmission: { inputId: InputId },
  ChangedDraft: { draft: Schema.NullOr(NewChatDraft) },
  Created: { id: ThreadId, pending: PendingMessage },
})

export class CreateThread extends Command.Service<CreateThread>()('workspace/CreateThread', {
  args: CreateThreadRequest.fields,
  success: ThreadId,
  error: WorkspaceError,
  invalidates: () => [ProjectsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient
      const scope = yield* Effect.scope

      return ({ group, ...input }) => {
        const request = { ...input, background: true } as const

        return requireServerSupport(
          group === undefined
            ? client.CreateThread(request)
            : client.CreateThreadInGroup({ ...request, group }),
        ).pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.flatMap(Fiber.join))
      }
    }),
  )
}

const NewChatDef = Html.component({
  name: 'NewChat',
  slots: ['header', 'recovery'],
  props: Schema.Struct({
    project: Schema.NullOr(Schema.String),
    draft: Schema.optionalKey(Schema.NullOr(NewChatDraft)),
    saveFailed: Schema.optionalKey(Schema.Boolean),
    error: Schema.optionalKey(Schema.NullOr(WorkspaceError.fields.reason)),
    models: ModelPreferences,
    skillsInSlashMenu: Schema.Boolean,
    checkoutDefaults: CheckoutDefaults,
  }),
  model: NewChatModel,
  message: NewChatMessage,
  events: NewChatEvents,
  queries: newChatQueries,
})

type Update = Parameters<typeof submittedDraft>[0]

const shownProject = ($: Update) =>
  AsyncResult.isSuccess($.queries.newChat)
    ? chosenProject($.queries.newChat.value, $.model, $.props.project)
    : $.model.project

const availableFolders = (folders: Update['queries']['folders']) =>
  AsyncResult.isSuccess(folders) && !folders.waiting ? folders.value : []

const pickedProject = NewChatDef.update('PickedProject', ($, { value }) => {
  if ($.model.group !== undefined) {
    return $.model
  }

  if (value === 'add') {
    return $.evolve({ ...closedMenu, sourceMenu: true })
  }

  if (value?.startsWith('folder:')) {
    const path = value.slice('folder:'.length)
    const folder = availableFolders($.queries.folders).find((entry) => entry.path === path)

    if (!folder) {
      return $.model
    }

    if (folder.added) {
      return $.evolve({
        ...closedMenu,
        ...projectPick($.model, shownProject($), folder.project ?? path, $.props.project),
      })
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
    const project = value.slice('project:'.length)

    return $.evolve({
      ...closedMenu,
      ...projectPick($.model, shownProject($), project, $.props.project),
    })
  }

  return $.evolve(closedMenu)
})

const submittedDraft = NewChatDef.update('SubmittedDraft', ($, { newInputId }) => {
  const data = $.queries.newChat
  const loaded = $.queries.checkout

  if (!AsyncResult.isSuccess(data) || sendBlocked($.model)) {
    return $.model
  }

  const project = chosenProject(data.value, $.model, $.props.project)

  const checkout = requestedCheckout(currentCheckout(loaded, project), $.model)

  const target = groupTarget($.model, project, $.queries.workspace, data.waiting)

  if (project === undefined || checkout === undefined || target?.issue) {
    return $.model
  }

  const input = newChatSubmission(
    newInputId,
    $.model,
    chatChoices(data.value, $.props.models, $.queries.usage),
    project,
    checkout,
  )

  const { inputId } = input

  const pending = $.evolve({ submitted: input, sending: true, error: null, uploadErrors: [] })

  if (input.group !== undefined) {
    return pending.emit(NewChatEvents.Submitted({ inputId, request: input }))
  }

  return pending.emit(NewChatEvents.Submitted({ inputId })).run(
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

const currentDrawer = ($: Update) =>
  newChatDrawer($.model, $.queries.files, $.queries.skills, $.props.skillsInSlashMenu)

const ranCommand = NewChatDef.update('RanCommand', ($, choice) => {
  if (!hasDrawerChoice(currentDrawer($), choice)) {
    return $.model
  }

  const { trigger } = $.model
  const message = commandMessage(newChatCommands, $.model, choice.name)
  const kept = trigger._tag === 'Open' ? withoutTriggerText($.model.message, trigger) : undefined

  return kept === undefined || message === undefined
    ? $.model
    : $.combine(
        ($) => $.evolve({ message: kept, trigger: closedTrigger }),
        ($) => requestedOpenMenu($, message),
      )
})

const pickedMention = NewChatDef.update('PickedMention', ($, choice) => {
  const { trigger } = $.model
  const { label, target } = choice

  return trigger._tag !== 'Open' || !hasDrawerChoice(currentDrawer($), choice)
    ? $.model
    : $.evolve({
        message: withTriggerChip($.model.message, trigger, { label, target }),
        trigger: closedTrigger,
      })
})

const submit = () =>
  NewChatMessage.SubmittedDraft({ newInputId: InputId.make(crypto.randomUUID()) })

const newChatView = NewChatDef.fragment((h, model: NewChatModel, data: NewChatData) => {
  const project = chosenProject(data, model, h.props.project)
  const loaded = currentCheckout(h.queries.checkout, project)
  const checkout = checkoutChoice(loaded, model)

  const { target, issue } =
    groupTarget(model, project, h.queries.workspace, h.queries.newChat.waiting) ?? {}

  const ready = project !== undefined && checkout !== undefined && !issue
  const chosen = newChatModel(data, model)
  const settings = modelSettings(data, chosen)

  const { images, area, overlay } = chatImages(h, model, settings.imageInput)
  const drawer = newChatDrawer(model, h.queries.files, h.queries.skills, h.props.skillsInSlashMenu)

  const composer = h.div.class('new-chat').children(
    h.p.class('new-chat-greeting').children('What’s next?'),
    composerFrame(h, {
      drawer,
      label: 'New chat',
      live: true,
      notice: composerNotice(model, h.props.saveFailed, h.queries.checkout, issue),
      submit,
      raised: [
        composerImages(h, images),
        composerRow(
          h,
          images,
          chipEditor(h, {
            message: model.message,
            placeholder: 'Ask anything · @ files · / commands · $ skills',
            readOnly: model.sending,
            edit: (message, caret, rejected) =>
              NewChatMessage.EditedDraft({ message, caret, rejected }),
            moved: (caret) => NewChatMessage.MovedCaret({ caret }),
            submit,
            images: acceptedImages(images),
            drawer: fieldDrawer(h, drawer),
            autofocusKey: 'new-chat',
          }),
          [
            sendButton(h, {
              sending: model.sending,
              disabled: !ready || sendBlocked(model),
            }),
          ],
        ),
      ],
      context: composerContext(h, {
        place: [
          projectMenu(h, data, model, project, availableFolders(h.queries.folders), target),
          loaded && offersBranches(loaded, checkout) && branchMenu(h, loaded, model, checkout),
        ],
        run: [modelChoiceMenu(h, data, model, chosen), machineMenu(h, data, model)],
      }),
    }),
    h.slots.recovery,
    ...projectSources(h, model),
  )

  return area.children(h.slots.header, composer, overlay)
})

const updateChat = NewChatDef.update({
  EditedDraft: ($, { message, caret, rejected }) => {
    const { draft, uploads } = editedChips($.model, message, rejected)

    const trigger = nextTrigger($.model.trigger, message, caret, $.model.message)

    return $.evolve({ ...draft, trigger }).run(...uploadImages(uploads))
  },
  MovedCaret: ($, { caret }) =>
    $.evolve({ trigger: nextTrigger($.model.trigger, $.model.message, caret, 'Move') }),
  HighlightedDrawerRow: ($, { row, trigger }) =>
    Equal.equals($.model.trigger, trigger) && currentDrawer($)?.rows.some(({ key }) => key === row)
      ? $.evolve({ trigger: highlightedRow(trigger, row) })
      : $.model,
  ClosedDrawer: ($, { trigger }) =>
    Equal.equals($.model.trigger, trigger)
      ? $.evolve({ trigger: dismissedTrigger(trigger) })
      : $.model,
  RanCommand: ranCommand,
  PickedMention: pickedMention,
  AddedImages: ($, { images }) => {
    const { draft, uploads } = addedImages($.model, images)

    return $.evolve(draft).run(...uploadImages(uploads))
  },
  UploadedImage: ($, { key, attachment }) => $.evolve(uploadedChipImage($.model, key, attachment)),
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
          branchName: null,
          existingBranch: null,
          trigger: closedTrigger,
          submitted: null,
          sending: false,
          ...emptyAttachments,
        }).emit(
          NewChatEvents.Created({
            id,
            pending: submittedMessage($.model.submitted, $.model.images),
          }),
        )
      : $.model,
  FailedCreate: ($, { inputId, reason }) =>
    $.model.submitted?.inputId === inputId
      ? $.evolve({ sending: false, error: reason }).emit(
          NewChatEvents.FailedSubmission({ inputId }),
        )
      : $.model,
  RequestedOpenMenu: requestedOpenMenu,
  RequestedCloseMenu: ($, { menu }) => ($.model.open === menu ? $.evolve(closedMenu) : $.model),
  EditedMenuSearch: ($, { menu, text }) =>
    $.model.open === menu ? $.evolve({ search: text }) : $.model,
  PickedProject: pickedProject,
  AddedProject: ($, { project }) =>
    $.model.group !== undefined
      ? $.model
      : $.evolve({
          ...projectPick($.model, shownProject($), project.path, $.props.project),
          added: (added) => [...added.filter(({ path }) => path !== project.path), project],
          source: null,
          error: null,
        }),
  FailedAddProject: ($, { reason }) => $.evolve({ error: reason }),
  ChangedSourceMenu: ($, { open }) => $.evolve({ sourceMenu: open }),
  PickedSource: ($, { source }) => $.evolve({ sourceMenu: false, source }),
  ClosedSource: ($) => $.evolve({ source: null }),
  PickedBranchName: ($, { name }) =>
    canNameWorktree($.model) ? $.evolve({ ...closedMenu, branchName: name, error: null }) : $.model,
  PickedCheckout: ($, { value }) =>
    $.evolve({
      ...closedMenu,
      ...checkoutPick($.model, value, $.props.checkoutDefaults),
      error: null,
    }),
  PickedModelSettings: ($, { settings }) => {
    const picked = pickedChatSettings($, settings)

    return picked === undefined ? $.model : $.evolve({ settings: picked, error: null })
  },
})

export const NewChatNoDeps = NewChatDef.make({
  init: ($) => {
    const draft = $.props.draft ?? startedDraft($.props.checkoutDefaults)

    return $.set({ ...initialNewChat(draft, $.props.project), error: $.props.error ?? null }).run(
      ...uploadImages(draft.images.filter(DraftImage.is('Uploading'))),
    )
  },
  update: ($) =>
    $.combine(updateChat, (next) => {
      if ($.props.draft === undefined || !changedNewChatDraft($.model, next.model)) {
        return next.model
      }

      const draft = newChatDraft(
        next.model,
        shownProject(next) ?? next.model.project ?? $.props.project,
      )

      return next.emit(NewChatEvents.ChangedDraft({ draft }))
    }),
  view: (h, model) => {
    if (model.sending && model.submitted) {
      const { text } = submittedMessage(model.submitted, model.images)

      return h.div
        .class('new-chat-sheet')
        .children(h.slots.header, startingConversation(h, text, preparation(model.submitted)))
    }

    const { newChat } = h.queries

    if (!AsyncResult.isSuccess(newChat)) {
      return h.div.class('new-chat-sheet').children(
        h.slots.header,
        h.div
          .class('workspace-notice')
          .attr('role', AsyncResult.isFailure(newChat) ? 'alert' : 'status')
          .children(
            AsyncResult.isFailure(newChat)
              ? 'Could not load projects and models. Refresh to try again.'
              : 'Loading projects…',
          ),
      )
    }

    return newChatView(h, model, chatChoices(newChat.value, h.props.models, h.queries.usage))
  },
})

export const NewChat = NewChatNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetNewChat.layer,
      GetProviderUsage.layer,
      BrowseFolders.layer,
      GetProjectCheckout.layer,
      SearchFiles.layer,
      ListSkills.layer,
      AddProject.layer,
      UploadImage.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
