#!/usr/bin/env bun
import { exit } from 'node:process'

const [limit, ...command] = process.argv.slice(2)
const allowed = Number(limit)

if (!Number.isFinite(allowed) || allowed <= 0 || command.length === 0) {
  throw new Error('Usage: within.ts <seconds> <command> [...arguments]')
}

const started = performance.now()

const exitCode = await Bun.spawn(command, { stdio: ['inherit', 'inherit', 'inherit'] }).exited

const elapsed = (performance.now() - started) / 1000
const line = `${command.join(' ')}: ${elapsed.toFixed(1)}s of ${String(allowed)}s`

if (exitCode !== 0) {
  exit(exitCode)
}

if (elapsed > allowed) {
  console.log(`::error title=Budget exceeded::${line}`)

  exit(1)
}

console.log(line)
