import { $ } from 'bun'

const range = process.argv[2]

if (range === undefined) {
  throw new Error('Usage: bun scripts/hooks/secret-scan.ts <log range>')
}

if (Bun.which('gitleaks')) {
  await $`gitleaks git --redact --log-opts=${range}`
} else {
  console.warn('hint: install gitleaks (brew install gitleaks) to scan pushed commits for secrets')
}
