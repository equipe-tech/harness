#!/usr/bin/env bun
import { appendFile } from 'node:fs/promises'

const [setupLimit, jobLimit] = process.argv.slice(2).map(Number)
const started = Number(process.env.JOB_STARTED_AT)
const setupFinished = Number(process.env.SETUP_FINISHED_AT)

if (
  setupLimit === undefined ||
  jobLimit === undefined ||
  !Number.isFinite(setupLimit) ||
  !Number.isFinite(jobLimit) ||
  !Number.isFinite(started) ||
  !Number.isFinite(setupFinished)
) {
  throw new Error('Usage: JOB_STARTED_AT=<s> SETUP_FINISHED_AT=<s> budget.ts <setup s> <job s>')
}

const spans = [
  { name: 'setup', elapsed: setupFinished - started, allowed: setupLimit },
  { name: 'job', elapsed: Math.round(Date.now() / 1000) - started, allowed: jobLimit },
]

const lines = spans.map(
  ({ name, elapsed, allowed }) => `${name}: ${String(elapsed)}s of ${String(allowed)}s`,
)

if (process.env.GITHUB_STEP_SUMMARY !== undefined) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.map((line) => `- ${line}\n`).join(''))
}

for (const [index, span] of spans.entries()) {
  console.log(
    span.elapsed > span.allowed ? `::error title=Budget exceeded::${lines[index]}` : lines[index],
  )
}

if (spans.some((span) => span.elapsed > span.allowed)) {
  process.exit(1)
}
