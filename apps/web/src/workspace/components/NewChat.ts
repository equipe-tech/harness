import { InputId, ThreadId } from '@harness/contracts/ids'
import {
  CreateThread as CreateThreadRequest,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { NewChat as NewChatData } from '@harness/contracts/workspace-rpc'
import { Effect, Fiber, Layer, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'

import { AddProject } from '../../projects/project-commands.ts'
import { BrowseFolders } from '../../queries/BrowseFolders.ts'
import { GetCaptainWork } from '../../queries/GetCaptainWork.ts'
import { GetNewChat } from '../../queries/GetNewChat.ts'
import { GetProjectCheckout } from '../../queries/GetProjectCheckout.ts'
import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { ListSkills } from '../../queries/ListSkills.ts'
import { SearchFiles } from '../../queries/SearchFiles.ts'
import {
  addedImages,
  DraftImage,
  emptyAttachments,
  failedImage,
  removedImage,
} from '../attachment-draft.ts'
import {
  appointCaptain,
  captainMarker,
  captainReplacement,
  chatTarget,
  endedRefusal,
  preparedChat,
  withoutRefused,
} from '../captain-chat.ts'
import { closedTrigger, nextTrigger } from '../composer-trigger.ts'
import { editedChips, uploadedChipImage, withChipsOfImages } from '../image-chips.ts'
import { rejectsReference } from '../mention-support.ts'
import { emptyMessage } from '../message-draft.ts'
import {
  canNameWorktree,
  checkoutChoice,
  checkoutPick,
  currentCheckout,
  editScope,
  requestedCheckout,
} from '../new-chat-checkout.ts'
import {
  closedDrawer,
  enteredChoice,
  highlightedDrawerRow,
  pickedMention,
  ranCommand,
  requestedOpenMenu,
} from '../new-chat-composer.ts'
import { NewChatDef, NewChatEvents, shownProject } from '../new-chat-definition.ts'
import { captainMode, changedNewChatDraft, newChatDraft, startedDraft } from '../new-chat-draft.ts'
import { chatImages, uploadImages } from '../new-chat-images.ts'
import {
  branchMenu,
  modelChoiceMenu,
  offersBranches,
  projectMenu,
  projectSources,
} from '../new-chat-menus.ts'
import { availableFolders, movedProject, pickedProject } from '../new-chat-projects.ts'
import {
  NewChatMessage,
  chatChoices,
  chosenProject,
  closedMenu,
  composerNotice,
  initialNewChat,
  listsMentions,
  modelSettings,
  newChatDrawer,
  newChatMentionScope,
  newChatModel,
  pickedChatSettings,
  projectsOf,
  sendBlocked,
} from '../new-chat-state.ts'
import type { NewChatModel } from '../new-chat-state.ts'
import { newChatSubmission } from '../new-chat-submission.ts'
import { ProjectsTag } from '../projects-tag.ts'
import { requireServerSupport, WorkspaceClient } from '../services/WorkspaceClient.ts'
import { startingChat } from '../starting-chat.ts'
import { submittedMessage } from '../thread-draft.ts'
import { chipEditor } from './ChipEditor.ts'
import {
  composerFrame,
  composerImages,
  composerRow,
  acceptedImages,
  sendButton,
} from './Composer.ts'
import { composerContext, contextFact } from './ComposerContext.ts'
import { fieldDrawer, shownRow } from './ComposerDrawer.ts'
import { startingChatView } from './DisabledComposer.ts'
import { sidebarTime } from './Sidebar.ts'
import { UploadImage } from './UploadImage.ts'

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
          (defect) => rejectsReference(defect, input.mentions),
        ).pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.flatMap(Fiber.join))
      }
    }),
  )
}

const submittedDraft = NewChatDef.update('SubmittedDraft', ($, { newInputId }) => {
  const data = $.queries.newChat
  const loaded = $.queries.checkout

  if (!AsyncResult.isSuccess(data) || sendBlocked($.model)) {
    return $.model
  }

  const project = chosenProject(data.value, $.model, $.props.project)

  const available = currentCheckout(loaded, project)
  const checkout = requestedCheckout(available, $.model)

  const target = chatTarget($.model, project, $.queries)

  if (project === undefined || checkout === undefined || target.issue) {
    return $.model
  }

  const request = newChatSubmission(
    newInputId,
    $.model,
    chatChoices(data.value, $.props.models, $.queries.usage),
    project,
    checkout,
  )

  const captain = target.captain?.id
  const { input, held } = preparedChat($.model, request, captain, $.queries.captainWork)

  if (held) {
    return $.evolve(held)
  }

  const { inputId } = input
  const starting = startingChat(data.value, projectsOf(data.value, $.model), input, available)

  const pending = $.evolve({
    submitted: input,
    starting,
    sending: true,
    error: null,
    uploadErrors: [],
  })

  if (input.group !== undefined) {
    return pending.emit(NewChatEvents.Submitted({ inputId, request: input, starting }))
  }

  const settled = {
    onSuccess: (id: ThreadId) => NewChatMessage.SucceededCreate({ id, inputId }),
    onFailure: ({ reason }: WorkspaceError) => NewChatMessage.FailedCreate({ inputId, reason }),
  }

  return $.model.captain === null
    ? pending
        .emit(NewChatEvents.Submitted({ inputId, starting }))
        .run(CreateThread.make(input).pipe(Command.match(settled)))
    : pending
        .emit(NewChatEvents.Submitted({ inputId, request: input, starting }))
        .run(appointCaptain(input).pipe(Command.match(settled)))
})

const inputId = () => InputId.make(crypto.randomUUID())
const submit = () => NewChatMessage.SubmittedDraft({ newInputId: inputId() })

const checkoutPlace = (
  h: Parameters<typeof captainMarker>[0],
  model: NewChatModel,
  loaded: ReturnType<typeof currentCheckout>,
  checkout: ReturnType<typeof checkoutChoice>,
) => {
  if (model.captain !== null) {
    return captainMarker(h)
  }

  return loaded && offersBranches(loaded, checkout) && branchMenu(h, loaded, model, checkout)
}

const newChatView = NewChatDef.fragment((h, model: NewChatModel, data: NewChatData) => {
  const project = chosenProject(data, model, h.props.project)
  const loaded = currentCheckout(h.queries.checkout, project)
  const checkout = checkoutChoice(loaded, model)

  const { files, skills, workspace, captainWork } = h.queries
  const { group, captain, issue } = chatTarget(model, project, h.queries)

  const ready = project !== undefined && checkout !== undefined && !issue
  const chosen = newChatModel(data, model)
  const settings = modelSettings(data, chosen)

  const { images, area, overlay } = chatImages(h, model, settings.imageInput)
  const mentionScope = newChatMentionScope(workspace, project, h.props)
  const drawer = newChatDrawer(model, files, skills, h.props.skillsInSlashMenu, mentionScope)

  const composer = h.div.class('new-chat').children(
    h.p.class('new-chat-greeting').children('What’s next?'),
    composerFrame(h, {
      drawer,
      label: model.captain === null ? 'New chat' : 'New captain',
      live: true,
      notice: composerNotice(
        endedRefusal(model, captain, captainWork),
        h.props.saveFailed,
        h.queries.checkout,
        issue,
      ),
      submit,
      raised: [
        composerImages(h, images),
        composerRow(
          h,
          images,
          chipEditor(h, {
            message: model.message,
            placeholder: 'Ask anything · @ mentions · / commands · $ skills',
            readOnly: model.sending,
            edit: (message, caret, rejected) =>
              NewChatMessage.EditedDraft({ message, caret, rejected }),
            moved: (caret) => NewChatMessage.MovedCaret({ caret }),
            entered: () =>
              NewChatMessage.EnteredDraft({ newInputId: inputId(), shown: shownRow(drawer) }),
            images: acceptedImages(images),
            drawer: fieldDrawer(h, drawer),
            mentionScope,
            historyScope: editScope(project, model),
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
          projectMenu(h, data, model, project, availableFolders(h.queries.folders), group),
          checkoutPlace(h, model, loaded, checkout),
        ],
        run: [
          modelChoiceMenu(h, data, model, chosen),
          contextFact(h, 'screen', data.host).class('host-context'),
        ],
      }),
    }),
    captain && captainReplacement(h, captain),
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
  HighlightedDrawerRow: highlightedDrawerRow,
  ClosedDrawer: closedDrawer,
  UpdatedMentionTime: ($, { now }) => $.evolve({ now }),
  EnteredDraft: ($, { newInputId, shown }) =>
    enteredChoice($, shown) ?? submittedDraft($, NewChatMessage.SubmittedDraft({ newInputId })),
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
          branchName: null,
          existingBranch: null,
          captain: null,
          message: emptyMessage,
          trigger: closedTrigger,
          submitted: null,
          sending: false,
          ...emptyAttachments,
        }).emit(
          NewChatEvents.Created({
            id,
            pending: submittedMessage($.model.submitted, $.model.images),
            ...($.model.captain !== null && { stored: true }),
          }),
        )
      : $.model,
  FailedCreate: ($, { inputId, reason }) =>
    $.model.submitted?.inputId === inputId
      ? $.evolve({ sending: false, error: reason, ...withoutRefused($.model, reason) }).emit(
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
          ...movedProject($, project.path),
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

    return picked === undefined
      ? $.model
      : $.evolve({
          settings: picked,
          error: null,
          ...($.model.captain !== null && { submitted: null }),
        })
  },
  RemovedCaptain: ($) =>
    $.model.captain !== null && !$.model.sending
      ? $.evolve({ ...captainMode($.model, null), error: null })
      : $.model,
  PickedThread: ($, { id }) => $.emit(NewChatEvents.OpenedThread({ id })),
})

const newChatSubscriptions = NewChatDef.subscriptions(({ model }) => [
  listsMentions(model) &&
    Subscription.make(
      'mention-clock',
      Stream.map(sidebarTime, (now) => NewChatMessage.UpdatedMentionTime({ now })),
    ),
])

export const NewChatNoDeps = NewChatDef.make({
  subscriptions: newChatSubscriptions,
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
    const { newChat } = h.queries

    if (model.sending && model.starting !== null) {
      const { starting, images } = model
      const { text } = submittedMessage(starting.request, images)

      return h.div
        .class('new-chat-sheet')
        .children(h.slots.header, startingChatView(h, text, starting))
    }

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
      GetCaptainWork.layer,
      AddProject.layer,
      UploadImage.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
