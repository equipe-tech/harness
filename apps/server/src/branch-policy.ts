const automaticBranchPolicy = [
  'Harness created the branch for this worktree. Reuse it. Do not create or switch branches unless explicitly asked.',
  'Once the task is clear, the coordinator must check the current name before committing. If it is provisional (harness/<hash>) or inaccurate, use await tools.rename_branch({name: "fix/login-form"}) in exec with a suitable English type/short-description.',
  'Workers must not rename branches. If the tool refuses, keep the current branch. Do not bypass the tool with Git.',
].join(' ')

export const branchPolicy = (automatic: boolean, linked: boolean) => {
  if (automatic) {
    return automaticBranchPolicy
  }

  return linked
    ? 'Reuse this worktree and its selected branch. Do not rename, create or switch branches unless explicitly asked.'
    : ''
}
