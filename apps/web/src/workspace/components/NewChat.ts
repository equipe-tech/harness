import type {
  CreateThread as CreateThreadRequest,
  NewChat as NewChatData,
} from '@harness/contracts/workspace-rpc'
import { Layer, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'

import { AddProject } from '../../projects/project-commands.ts'
import { BrowseFolders } from '../../queries/BrowseFolders.ts'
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
import { closedTrigger, nextTrigger } from '../composer-trigger.ts'
import { CreateThread } from '../create-thread.ts'
import { editedChips, uploadedChipImage, withChipsOfImages } from '../image-chips.ts'
import { emptyMessage } from '../message-draft.ts'
import {
  canNameWorktree,
  checkoutPick,
  currentCheckout,
  editScope,
  projectPick,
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
import type { NewChatUpdate } from '../new-chat-definition.ts'
import {
  acceptsAttachments,
  destinationChoices,
  destinationDraft,
  destinationIssue,
  loadingText,
  shownCheckout,
  submittedCheckout,
  submittedProject,
  cannotSend,
} from '../new-chat-destination.ts'
import {
  changedNewChatDraft,
  editedStart,
  newChatDraft,
  startedDraft,
  submittedStart,
} from '../new-chat-draft.ts'
import { chatImages, uploadImages } from '../new-chat-images.ts'
import {
  checkoutPlace,
  modelChoiceMenu,
  projectMenu,
  projectSources,
  repositoryPreparation,
} from '../new-chat-menus.ts'
import {
  NewChatMessage,
  chatChoices,
  chosenProject,
  closedMenu,
  composerNotice,
  groupTarget,
  initialNewChat,
  listsMentions,
  modelSettings,
  newChatDrawer,
  newChatMentionScope,
  newChatModel,
  pickedChatSettings,
  projectsOf,
} from '../new-chat-state.ts'
import type { NewChatModel } from '../new-chat-state.ts'
import { newChatSubmission } from '../new-chat-submission.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { startingChat } from '../starting-chat.ts'
import { submittedMessage } from '../thread-draft.ts'
import { composerContext, contextFact } from './ComposerContext.ts'
import { startingChatView } from './DisabledComposer.ts'
import { newChatComposer } from './NewChatEditor.ts'
import { sidebarTime } from './Sidebar.ts'
import { UploadImage } from './UploadImage.ts'

export { CreateThread } from '../create-thread.ts'

const availableFolders = (folders: NewChatUpdate['queries']['folders']) =>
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
      }).emit(NewChatEvents.ChangedDestination())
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
    }).emit(NewChatEvents.ChangedDestination())
  }

  return $.evolve(closedMenu)
})

const pendingStart = (submitted: NewChatModel['submitted'], input: CreateThreadRequest) =>
  input.remoteProject && submitted === input
    ? { start: {}, recovery: { recover: true as const } }
    : { start: submittedStart(input), recovery: {} }

const submittedDraft = NewChatDef.update('SubmittedDraft', ($, { newInputId }) => {
  const data = $.queries.newChat
  const loaded = $.queries.checkout

  if (!AsyncResult.isSuccess(data) || cannotSend($.props, $.model)) {
    return $.model
  }

  const project = chosenProject(data.value, $.model, $.props.project)

  const available = currentCheckout(loaded, project)
  const checkout = submittedCheckout($.props, available, $.model)

  const target = groupTarget($.model, project, $.queries.workspace, data.waiting)

  if (project === undefined || checkout === undefined || target?.issue) {
    return $.model
  }

  const input = newChatSubmission(
    newInputId,
    destinationDraft($.props, $.model),
    destinationChoices($.props, chatChoices(data.value, $.props.models, $.queries.usage)),
    project,
    checkout,
    submittedProject($.props, available),
  )

  const { inputId } = input
  const starting = startingChat(data.value, projectsOf(data.value, $.model), input, available)

  const { start, recovery } = pendingStart($.model.submitted, input)

  const pending = $.evolve({
    ...start,
    starting,
    sending: true,
    error: null,
    uploadErrors: [],
  })

  if (input.group !== undefined) {
    return pending.emit(NewChatEvents.Submitted({ inputId, request: input, starting, ...recovery }))
  }

  return pending.emit(NewChatEvents.Submitted({ inputId, starting })).run(
    CreateThread.make({ ...input, ...recovery }).pipe(
      Command.match({
        onSuccess: (id) => NewChatMessage.SucceededCreate({ id, inputId }),
        onFailure: ({ reason }) => NewChatMessage.FailedCreate({ inputId, reason }),
      }),
    ),
  )
})

const newChatGreeting = NewChatDef.fragment((h) =>
  h.p.class('new-chat-greeting').children('What’s next?'),
)

const newChatView = NewChatDef.fragment((h, model: NewChatModel, data: NewChatData) => {
  const project = chosenProject(data, model, h.props.project)
  const loaded = currentCheckout(h.queries.checkout, project)
  const checkout = shownCheckout(h.props, loaded, model)
  const remote = h.props.remote === true

  const { target, issue } =
    groupTarget(model, project, h.queries.workspace, h.queries.newChat.waiting) ?? {}

  const ready = project !== undefined && checkout !== undefined && !issue
  const chosen = newChatModel(data, model)
  const settings = modelSettings(data, chosen)

  const { images, area, overlay } = chatImages(
    h,
    model,
    acceptsAttachments(h.props, settings.imageInput),
  )

  const { files, skills, workspace } = h.queries
  const mentionScope = newChatMentionScope(workspace, project, h.props)
  const drawer = newChatDrawer(model, files, skills, h.props.skillsInSlashMenu, mentionScope)

  const composer = h.div.class('new-chat').children(
    newChatGreeting(h),
    newChatComposer(h, model, {
      images,
      drawer,
      mentionScope,
      historyScope: editScope(project, model),
      notice: composerNotice(
        model,
        h.props.saveFailed,
        h.queries.checkout,
        issue ?? destinationIssue(h.props, loaded, model),
      ),
      submits: true,
      disabled: !ready || cannotSend(h.props, model),
      context: composerContext(h, {
        place: [
          h.slots.environment,
          projectMenu(h, data, model, project, availableFolders(h.queries.folders), target, remote),
          checkoutPlace(h, remote, loaded, model, checkout),
        ],
        run: [
          modelChoiceMenu(h, data, model, chosen),
          !remote && contextFact(h, 'screen', data.host).class('host-context'),
        ],
      }),
    }),
    h.slots.recovery,
    remote ? repositoryPreparation(h, model, data.host) : projectSources(h, model),
  )

  return area.children(h.slots.header, composer, overlay)
})

const unloadedView = NewChatDef.fragment((h, model: NewChatModel) => {
  const { newChat, checkout } = h.queries
  const { offline, project, saveFailed } = h.props
  const { images, area, overlay } = chatImages(h, model, false)
  const text = offline ? undefined : loadingText(h.props, AsyncResult.isFailure(newChat))
  const failure = AsyncResult.isFailure(newChat) ? text : undefined

  const composer = newChatComposer(h, model, {
    images,
    historyScope: editScope(model.project ?? project ?? undefined, model),
    notice: composerNotice(
      model,
      saveFailed,
      checkout,
      destinationIssue(h.props, undefined, model) ?? failure,
    ),
    submits: false,
    disabled: true,
    context: composerContext(h, {
      place: [
        h.slots.environment,
        text !== undefined &&
          failure === undefined &&
          contextFact(h, 'folder', text).attr('role', 'status'),
      ],
      run: [],
    }),
  })

  return area.children(
    h.slots.header,
    h.div.class('new-chat').children(newChatGreeting(h), composer, h.slots.recovery),
    overlay,
  )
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
          NewChatEvents.FailedSubmission({ inputId, reason }),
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
  PreparedRepository: ($, { repository }) =>
    $.evolve({ sourceMenu: false }).emit(NewChatEvents.PreparedRepository({ repository })),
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
      : $.evolve({ settings: picked, error: null }).emit(NewChatEvents.ChangedDestination())
  },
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
    $.combine(
      updateChat,
      (next) => editedStart($.model, next.model),
      (next) => {
        if ($.props.draft === undefined || !changedNewChatDraft($.model, next.model)) {
          return next.model
        }

        const draft = newChatDraft(
          next.model,
          shownProject(next) ?? next.model.project ?? $.props.project,
        )

        return next.emit(NewChatEvents.ChangedDraft({ draft }))
      },
    ),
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
      if (h.props.remote) {
        return unloadedView(h, model)
      }

      return h.div.class('new-chat-sheet').children(
        h.slots.header,
        h.div.class('new-chat-pending').children(
          h.div
            .class('workspace-notice')
            .attr('role', AsyncResult.isFailure(newChat) ? 'alert' : 'status')
            .children(loadingText(h.props, AsyncResult.isFailure(newChat))),
          h.slots.recovery,
          h.div.class('new-chat-destination').children(h.slots.environment),
        ),
      )
    }

    return newChatView(
      h,
      destinationDraft(h.props, model),
      destinationChoices(h.props, chatChoices(newChat.value, h.props.models, h.queries.usage)),
    )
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
