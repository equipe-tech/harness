import type { Checkout, ProjectCheckout } from '@harness/contracts/workspace-rpc'

import type { NewChatModel } from './new-chat-state.ts'

const missingLabel = (model: NewChatModel) => ({
  label:
    model.worktree === null
      ? `Missing branch: ${model.base}`
      : `Missing worktree: ${model.worktree}`,
  detail: undefined,
})

const existingBranchPlace = (checkout: ProjectCheckout, branch: string) =>
  checkout.current === branch ? 'current checkout' : 'worktree'

const newWorktreeLabel = (
  { branchName }: NewChatModel,
  { base, fromRemote }: Extract<Checkout, { readonly _tag: 'NewWorktree' }>,
) => {
  if (branchName !== null) {
    return { label: branchName, detail: 'new branch' }
  }

  return {
    label: base,
    shown: `From ${base}`,
    title: `New worktree from ${fromRemote === true ? 'the remote ' : ''}${base}`,
    detail: fromRemote === true ? '(remote)' : undefined,
  }
}

type BranchLabel = {
  readonly label: string
  readonly detail: string | undefined
  readonly shown?: string
  readonly title?: string
}

const describedBranch = (
  checkout: ProjectCheckout,
  model: NewChatModel,
  choice: Checkout | undefined,
): BranchLabel => {
  if (choice === undefined) {
    return missingLabel(model)
  }

  if (choice._tag === 'Worktree') {
    const worktree = checkout.worktrees.find(({ path }) => path === choice.path)

    const label = worktree ? (worktree.branch ?? worktree.name) : choice.path

    return { label, detail: 'worktree' }
  }

  if (choice._tag === 'BranchWorktree') {
    return { label: choice.branch, detail: existingBranchPlace(checkout, choice.branch) }
  }

  if (choice._tag === 'NewWorktree') {
    return newWorktreeLabel(model, choice)
  }

  const label = choice._tag === 'Branch' ? choice.branch : (checkout.current ?? 'Current checkout')

  return { label, detail: undefined }
}

export const branchLabel = (
  checkout: ProjectCheckout,
  model: NewChatModel,
  choice: Checkout | undefined,
) => {
  const described = describedBranch(checkout, model, choice)
  const { label, detail } = described

  return {
    shown: label,
    title: detail === undefined ? label : `${label} (${detail})`,
    ...described,
  }
}
