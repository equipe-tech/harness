import type { GitHubCli } from '@harness/contracts/github-connection'

export const gitHubCliInstallGuide = 'https://github.com/cli/cli#installation'

export const gitHubCliCommand = ({ state }: GitHubCli) =>
  state === 'Missing' ? 'brew install gh' : 'brew upgrade gh'

export const gitHubCliDetail = ({ state, version, minimum, latest }: GitHubCli) => {
  switch (state) {
    case 'Missing':
      return 'Not installed. Harness needs it for GitHub sign-in and pull requests.'
    case 'Outdated':
      return `Version ${version} is too old. Harness needs ${minimum} or later.`
    case 'Available':
      return `Version ${version}. Version ${latest} is available.`
    case 'Current':
      return version === null ? 'Installed' : `Version ${version}`
  }
}

export const gitHubCliNeedsAction = ({ state }: GitHubCli) =>
  state === 'Missing' || state === 'Outdated'
