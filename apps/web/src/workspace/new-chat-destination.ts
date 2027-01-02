import type { ProjectCheckout, WorkspaceError } from '@harness/contracts/workspace-rpc'

import { checkoutChoice, remoteCheckout, requestedCheckout } from './new-chat-checkout.ts'
import { sendBlocked } from './new-chat-state.ts'
import type { NewChatModel } from './new-chat-state.ts'

type Destination = { readonly remote?: boolean; readonly offline?: boolean }

export const remoteStartFailures: Readonly<Partial<Record<WorkspaceError['reason'], string>>> = {
  RemoteMissing: 'This project has no GitHub origin on the node.',
  RemoteUnavailable:
    'The node could not fetch origin/next. Check its network and its access to the repository, then try again.',
  RepositoryUnavailable:
    'Git on the node cannot read this repository. Check the project folder and the GitHub login or SSH key on the node, then try again.',
  RemoteBranchMissing: 'The origin has no next branch. Push it, then try again.',
  BranchMissing: 'The origin has no next branch. Push it, then try again.',
  InvalidAccount:
    'This account is not connected on the node. Choose another account or reconnect it there.',
  ModelUnavailable: 'This model is not available on the node. Choose another model.',
  ServerOutdated: 'Harness on this node is too old to start this chat. Update it on the node.',
}

const remoteFailures: typeof remoteStartFailures = {
  ...remoteStartFailures,
  Unavailable:
    'The node did not confirm this chat, and it may have started. Send again to check without starting a second one.',
  EnvironmentMismatch:
    'A different Harness server answered. Confirm the host before you send again.',
  Unauthorized: 'The session for this node no longer works. Renew it, then send again.',
}

export const destinationChoices = <A extends { readonly accounts: ReadonlyArray<unknown> }>(
  { remote }: Destination,
  choices: A,
) => (remote ? { ...choices, accounts: [] } : choices)

export const destinationDraft = ({ remote }: Destination, model: NewChatModel): NewChatModel =>
  remote && model.settings !== null
    ? { ...model, settings: { ...model.settings, account: null } }
    : model

export const cannotSend = ({ offline }: Destination, model: NewChatModel) =>
  offline === true || sendBlocked(model)

export const submittedProject = ({ remote }: Destination, checkout: ProjectCheckout | undefined) =>
  remote ? checkout?.remoteProject : undefined

export const shownCheckout = (
  { remote }: Destination,
  checkout: ProjectCheckout | undefined,
  model: NewChatModel,
) => (remote ? remoteCheckout(checkout) : checkoutChoice(checkout, model))

export const submittedCheckout = (
  { remote }: Destination,
  checkout: ProjectCheckout | undefined,
  model: NewChatModel,
) => (remote ? remoteCheckout(checkout) : requestedCheckout(checkout, model))

export const acceptsAttachments = ({ offline }: Destination, imageInput: boolean) =>
  imageInput && !offline

export const loadingText = ({ remote }: Destination, failed: boolean) => {
  if (!failed) {
    return 'Loading projects…'
  }

  return remote
    ? 'Could not load projects and models from this node.'
    : 'Could not load projects and models. Refresh to try again.'
}

export const destinationIssue = (
  { remote }: Destination,
  checkout: ProjectCheckout | undefined,
  { error }: Pick<NewChatModel, 'error'>,
) => {
  if (!remote) {
    return undefined
  }

  if (error !== null) {
    return remoteFailures[error]
  }

  return checkout !== undefined && remoteCheckout(checkout) === undefined
    ? 'This project has no GitHub origin. Choose another project or prepare its repository.'
    : undefined
}
