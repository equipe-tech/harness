import { InputId, ThreadId } from '@harness/contracts/ids'
import { InputAttachment } from '@harness/contracts/input-attachment'
import {
  CreateThread,
  hasInputContent,
  ProjectChoice,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { NewChat as NewChatData, ProjectCheckout } from '@harness/contracts/workspace-rpc'
import { Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { UiSchema } from 'effect/ui'

import { ProjectSource } from '../projects/project-sources.ts'
import { preferredNewChat } from '../settings/model-preferences.ts'
import type { ModelPreferences } from '../settings/model-preferences.ts'
import {
  attachmentDraftFields,
  attachmentFailureCopy,
  FileRejections,
  ImageKey,
  isUploading,
  limitNotice,
  uploadFailureText,
  PickedImages,
} from './attachment-draft.ts'
import { accountGuidance, projectFailureCopy, checkoutCopy } from './checkout-failure.ts'
import { openDrawer, ShownRow } from './components/ComposerDrawer.ts'
import { CommandName, commandRows } from './composer-commands.ts'
import type { ComposerCommand } from './composer-commands.ts'
import { Caret, closedTrigger, Trigger } from './composer-trigger.ts'
import { counted } from './count-label.ts'
import { fileQuery } from './file-mentions.ts'
import type { FileSearch } from './file-mentions.ts'
import { inputRetry } from './input-retry.ts'
import type { MentionScope } from './mention-catalog.ts'
import { ChipTarget, MessageDraft, withLengthNotice } from './message-draft.ts'
import { accountSettings, draftQuota, pickerAccounts } from './model-accounts.ts'
import { chosenModel, ModelSettings, modelSummary, pickedModel } from './model-settings.ts'
import type { ChosenModel } from './model-settings.ts'
import { checkoutChoice, currentCheckout, remoteCheckout } from './new-chat-checkout.ts'
import { NewChatDraft, WorktreeName } from './new-chat-draft.ts'
import { currentGroup } from './sidebar-groups.ts'
import { listsSkills, skillDrawer, slashDrawer } from './skill-mentions.ts'
import type { SkillList } from './skill-mentions.ts'
import { StartingChat } from './starting-chat.ts'
import { mentionDrawer } from './worker-mentions.ts'
import { currentWorkspace } from './workspace-connection.ts'
import type { WorkspaceResult } from './workspace-connection.ts'

const Menu = Schema.Literals(['Project', 'Branch', 'Model'])

type Menu = typeof Menu.Type

const Reason = WorkspaceError.fields.reason

export const NewChatMessage = UiSchema.TaggedEnum({
  EditedDraft: { message: MessageDraft, caret: Caret, rejected: FileRejections },
  MovedCaret: { caret: Caret },
  HighlightedDrawerRow: { row: Schema.NullOr(Schema.String), trigger: Trigger.cases.Open },
  ClosedDrawer: { trigger: Trigger.cases.Open },
  UpdatedMentionTime: { now: Schema.Number },
  RanCommand: { name: CommandName, clicked: Schema.optionalKey(Schema.Literal(true)) },
  PickedMention: {
    label: Schema.NonEmptyString,
    target: ChipTarget,
    clicked: Schema.optionalKey(Schema.Literal(true)),
  },
  AddedImages: { images: PickedImages },
  UploadedImage: { key: ImageKey, attachment: InputAttachment },
  FailedImage: { key: ImageKey, reason: Reason },
  RemovedImage: { key: ImageKey },
  DraggedFilesIn: {},
  DraggedFilesOut: {},
  EnteredDraft: { newInputId: InputId, shown: Schema.NullOr(ShownRow) },
  SubmittedDraft: { newInputId: InputId },
  SucceededCreate: { id: ThreadId, inputId: InputId },
  FailedCreate: { inputId: InputId, reason: Reason },
  RequestedOpenMenu: { menu: Menu },
  RequestedCloseMenu: { menu: Menu },
  EditedMenuSearch: { menu: Menu, text: Schema.String },
  PickedProject: { value: Schema.NullOr(Schema.String) },
  AddedProject: { project: ProjectChoice },
  PreparedRepository: { repository: Schema.String },
  FailedAddProject: { reason: Reason },
  ChangedSourceMenu: { open: Schema.Boolean },
  PickedSource: { source: ProjectSource },
  ClosedSource: {},
  PickedBranchName: { name: Schema.NullOr(WorktreeName) },
  PickedCheckout: { value: Schema.NullOr(Schema.String) },
  PickedModelSettings: { settings: ModelSettings },
})

export type NewChatMessage = typeof NewChatMessage.Type

export const NewChatModel = Schema.Struct({
  ...NewChatDraft.fields,
  trigger: Trigger,
  sending: Schema.Boolean,
  starting: Schema.NullOr(StartingChat),
  uploadErrors: attachmentDraftFields.uploadErrors,
  error: Schema.NullOr(Reason),
  draggingFiles: Schema.Boolean,
  open: Schema.NullOr(Menu),
  search: Schema.String,
  pickedFor: Schema.NullOr(Schema.String),
  added: Schema.Array(ProjectChoice),
  sourceMenu: Schema.Boolean,
  source: Schema.NullOr(ProjectSource),
  now: Schema.NullOr(Schema.Number),
})

export type NewChatModel = typeof NewChatModel.Type

export const listsMentions = ({ trigger }: Pick<NewChatModel, 'trigger'>) =>
  trigger._tag === 'Open' && trigger.character === '@'

export const initialNewChat = (draft: NewChatDraft, project: string | null): NewChatModel => ({
  ...draft,
  trigger: closedTrigger,
  sending: false,
  starting: null,
  uploadErrors: [],
  error: null,
  draggingFiles: false,
  ...closedMenu,
  pickedFor: project,
  added: [],
  sourceMenu: false,
  source: null,
  now: null,
})

export const failureCopy = {
  ...attachmentFailureCopy,
  ...checkoutCopy,
  ...projectFailureCopy,
  WorkingDirectoryMissing: 'The working folder is missing. Choose an existing project.',
  WorktreeMissing: 'That worktree is missing. Choose another checkout.',
  BranchMissing: 'That branch is missing. Choose an available branch.',
  Unavailable: 'Could not start the chat. Try again to send the same message.',
  NotFound: 'This project or worktree is no longer available.',
  EnvironmentMismatch: 'Reopen the original workspace to continue.',
  Unauthorized: 'Unlock Harness again to start a chat.',
  Busy: 'This thread is already running.',
  InvalidSettings: 'The model, branch, project folder, or an AGENTS.md file is unavailable.',
  InvalidAccount: accountGuidance,
  InvalidInput: 'This message or folder could not be accepted.',
  ReadOnly: 'This workspace is read-only.',
  BranchNameConflict: 'That branch name conflicts with an existing branch. Choose another name.',
  RemoteMissing:
    'No Git remote of this project points to the repository of this branch. Add it, then try again.',
  UncommittedChanges: 'Commit or stash the changes in this checkout before switching branches.',
  WorkerThread: 'A worker takes messages only from its coordinator.',
  Archived: 'This thread is archived.',
  OpenRun: 'Another run or command is using this checkout. Choose a new worktree or stop it first.',
  InheritorOpenRun: 'Could not start the thread. Try again.',
  DeletionChanged: 'Could not start the thread. Try again.',
  ServerOutdated:
    'The Harness server is older than this page and cannot start this chat. Update the server, then send again.',
}

const chatFailure = (model: NewChatModel, checkout: NewChatLoaded['checkout']) => {
  const reason = Option.getOrUndefined(AsyncResult.error(checkout))?.reason
  const failure = model.error ?? reason

  if (
    model.group !== undefined &&
    (model.error === 'InvalidSettings' || model.error === 'NotFound')
  ) {
    return 'Could not start a thread in this group. Check the group, project and model settings.'
  }

  if (model.error === null && reason === 'Unavailable') {
    return 'Could not inspect this project. Check folder access or choose another project.'
  }

  return failure === undefined ? undefined : failureCopy[failure]
}

const unshownImages = (count: number) => {
  const dropped = count === 1 ? 'that image' : 'those images'

  return `This message includes ${counted(count, 'image')} not shown here. If you change it, Send starts a new chat without ${dropped}.`
}

const restoredNotice = (
  { restored, submitted }: Pick<NewChatModel, 'restored' | 'submitted'>,
  failure: string | undefined,
) => {
  if (!restored || submitted?.remoteProject === undefined) {
    return failure
  }

  const images = submitted.attachmentIds?.length ?? 0

  if (failure !== undefined) {
    return images === 0 ? failure : `${failure} ${unshownImages(images)}`
  }

  const change = images === 0 ? 'If you change it, Send starts a new chat.' : unshownImages(images)

  return `This chat may have already started. Send checks first and repeats it only if it did not. ${change}`
}

export const composerNotice = (
  model: NewChatModel,
  saveFailed: boolean | undefined,
  checkout: NewChatLoaded['checkout'],
  targetIssue?: string,
) => {
  const failure =
    targetIssue ?? uploadFailureText(model.uploadErrors) ?? chatFailure(model, checkout)

  const notice = withLengthNotice(
    restoredNotice(model, failure) ?? limitNotice(model),
    model.message,
  )

  return saveFailed
    ? [notice, 'Draft not saved. Reloading may lose your latest changes.'].filter(Boolean).join(' ')
    : notice
}

export const isPath = (text: string) => text.startsWith('~') || text.startsWith('/')

type ProjectPick = Pick<NewChatModel, 'project' | 'pickedFor' | 'added' | 'group'>

export const projectsOf = (data: NewChatData, model: Pick<NewChatModel, 'added'>) => [
  ...data.projects,
  ...model.added.filter(({ path }) => !data.projects.some((project) => project.path === path)),
]

export const chosenProject = (
  data: NewChatData,
  model: ProjectPick,
  initial: string | null,
): string | undefined => {
  const paths = projectsOf(data, model).map(({ path }) => path)

  if (model.group !== undefined) {
    return paths.find((path) => path === model.project && path === initial)
  }

  const target = model.pickedFor === initial ? (model.project ?? initial) : initial

  return target === null ? paths[0] : paths.find((path) => path === target)
}

export const confirmedThreads = (workspace: WorkspaceResult) =>
  currentWorkspace(workspace)?.value.threads

export const newChatMentionScope = (
  workspace: WorkspaceResult,
  project: string | null | undefined,
  { threads: named, leaving }: Partial<Pick<MentionScope, 'threads' | 'leaving'>>,
): MentionScope | undefined => {
  const threads = AsyncResult.isSuccess(workspace) ? workspace.value.threads : named

  return threads && project
    ? { threads, project, from: null, ...(leaving && { leaving }) }
    : undefined
}

export const groupTarget = (
  model: NewChatModel,
  project: string | undefined,
  workspace: WorkspaceResult,
  refreshing: boolean,
) => {
  if (model.group === undefined) {
    return undefined
  }

  const threads = confirmedThreads(workspace)
  const group = currentGroup(threads ?? [], model.project, model.group)
  const target = group ?? { id: model.group, name: model.group }

  if (!threads || refreshing) {
    return { target, issue: 'Waiting for the workspace to confirm this group.' }
  }

  return {
    target,
    issue:
      group && project === model.project
        ? undefined
        : 'This group or project is no longer available. Copy your message to start a different chat.',
  }
}

export type NewChatLoaded = {
  readonly newChat: AsyncResult.AsyncResult<NewChatData, WorkspaceError>
  readonly checkout: AsyncResult.AsyncResult<ProjectCheckout, WorkspaceError>
}

const newChatScope = (model: NewChatModel, loaded: NewChatLoaded, initial: string | null) => {
  const project = AsyncResult.isSuccess(loaded.newChat)
    ? chosenProject(loaded.newChat.value, model, initial)
    : undefined

  const available = currentCheckout(loaded.checkout, project)
  const checkout = remoteCheckout(available) ?? checkoutChoice(available, model)

  return project === undefined || checkout === undefined
    ? undefined
    : { _tag: 'NewChat' as const, project, checkout }
}

export const newChatFileSearch = (
  model: NewChatModel,
  loaded: NewChatLoaded,
  initial: string | null,
) => {
  const query = fileQuery(model)
  const scope = query === undefined ? undefined : newChatScope(model, loaded, initial)

  return query === undefined || scope === undefined ? undefined : { scope, query }
}

export const newChatSkillList = (
  model: NewChatModel,
  loaded: NewChatLoaded,
  {
    project,
    skillsInSlashMenu,
  }: { readonly project: string | null; readonly skillsInSlashMenu: boolean },
) => {
  const scope = listsSkills(model, skillsInSlashMenu)
    ? newChatScope(model, loaded, project)
    : undefined

  return scope === undefined ? undefined : { scope }
}

export const closedMenu = { open: null, search: '' }

export const menuState = (model: NewChatModel, menu: Menu) => ({
  open: model.open === menu,
  search: model.open === menu ? model.search : '',
})

export const menuEvents = (
  menu: Menu,
  picked: (value: string | null) => typeof NewChatMessage.Type,
) => ({
  RequestedOpen: () => NewChatMessage.RequestedOpenMenu({ menu }),
  RequestedClose: () => NewChatMessage.RequestedCloseMenu({ menu }),
  Picked: ({ value }: { readonly value: unknown }) =>
    picked(typeof value === 'string' ? value : null),
  RequestedInputValue: ({ inputValue }: { readonly inputValue: string }) =>
    NewChatMessage.EditedMenuSearch({ menu, text: inputValue }),
  Highlighted: () => undefined,
  Settled: () => undefined,
})

export const chatChoices = (
  data: NewChatData,
  preferences: ModelPreferences,
  usage: Parameters<typeof pickerAccounts>[1],
) => ({
  ...preferredNewChat(data, preferences),
  accounts: pickerAccounts(data.accounts, usage),
})

export const newChatModel = (data: NewChatData, { settings }: NewChatModel): ChosenModel => {
  if (settings === null) {
    return chosenModel(data.models, data, null, data.accounts)
  }

  const model = data.models.find(({ id }) => id === settings.model)
  const account = settings.account ?? null

  const choice = model && {
    ...model,
    thinkingLevels: accountSettings(data.accounts, model, account).thinkingLevels,
  }

  return { ...settings, account, choice }
}

export const pickedChatSettings = (
  {
    model,
    props,
    queries,
  }: {
    readonly model: NewChatModel
    readonly props: { readonly models: ModelPreferences }
    readonly queries: {
      readonly newChat: NewChatLoaded['newChat']
      readonly usage: Parameters<typeof pickerAccounts>[1]
    }
  },
  settings: ModelSettings,
) => {
  if (model.sending || !AsyncResult.isSuccess(queries.newChat)) {
    return undefined
  }

  const data = chatChoices(queries.newChat.value, props.models, queries.usage)
  const current = newChatModel(data, model)
  const next = pickedModel(data.models, data, current, settings, data.accounts)

  if (next === undefined) {
    return undefined
  }

  const { choice: _choice, ...picked } = next

  if (
    picked.model === current.model &&
    picked.account === current.account &&
    picked.thinking !== settings.thinking
  ) {
    return settings.thinking === current.thinking
      ? { ...picked, thinking: current.thinking }
      : undefined
  }

  return picked
}

export const modelSettings = (data: NewChatData, chosen: ChosenModel) => {
  const quota = chosen.choice && draftQuota(data, chosen.choice, chosen.account)

  return {
    summary: modelSummary(chosen, 'Codex'),
    imageInput: chosen.choice?.imageInput === true,
    ...(quota && { meters: { quota } }),
  }
}

export const retriedCreate = inputRetry(CreateThread)

export const sendBlocked = (model: NewChatModel) =>
  model.sending ||
  isUploading(model) ||
  (!model.restored && !hasInputContent(model.message.text, model.images.length))

export const projectHint = (projects: ReadonlyArray<ProjectChoice>, project: ProjectChoice) =>
  projects.filter(({ name }) => name === project.name).length > 1
    ? project.path.split('/').at(-2)
    : undefined

export const newChatCommands: ReadonlyArray<
  ComposerCommand<NewChatModel, Extract<NewChatMessage, { readonly _tag: 'RequestedOpenMenu' }>>
> = [
  {
    name: 'model',
    description: 'Switch the model of this chat',
    run: (model) =>
      model.sending ? undefined : NewChatMessage.RequestedOpenMenu({ menu: 'Model' }),
  },
]

export const newChatDrawer = (
  model: NewChatModel,
  files: FileSearch,
  skills: SkillList,
  skillsInSlashMenu: boolean,
  scope: MentionScope | undefined,
) =>
  openDrawer<NewChatMessage>(
    model.sending ? closedTrigger : model.trigger,
    {
      '/': (query) =>
        slashDrawer<NewChatMessage>(
          commandRows(newChatCommands, model, query, (name) => NewChatMessage.RanCommand({ name })),
          skills,
          skillsInSlashMenu,
          query,
          NewChatMessage.PickedMention,
        ),
      '@': (query) =>
        mentionDrawer(
          files,
          { workers: [], scope, now: model.now },
          query,
          NewChatMessage.PickedMention,
        ),
      $: (query) => skillDrawer(skills, query, NewChatMessage.PickedMention),
    },
    (trigger) => ({
      clicked: (choice) => ({ ...choice, clicked: true }),
      highlighted: (row) => NewChatMessage.HighlightedDrawerRow({ row, trigger }),
      closed: NewChatMessage.ClosedDrawer({ trigger }),
    }),
  )
