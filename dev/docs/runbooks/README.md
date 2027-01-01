# Runbooks

A runbook describes one task against a live system, shared host, or provider account.
It defines prerequisites, steps, verification, and reversal limits.

## Authorization

A runbook describes a procedure and never authorizes one.
Deployments, production data changes, paid provider calls, and remote configuration changes each require specific owner authorization.
Local tests and fixtures do not prove remote availability.
Record execution scope, timing, evidence, and results in the approved issue or pull request, without credentials or personal data.

## Index

| Area | Runbook | Task |
| --- | --- | --- |
| Desktop | [Publish a stable desktop release](publish-desktop.md) | Rehearse, sign, verify and distribute the desktop app |
| Desktop | [Manage an SSH node](manage-an-ssh-node.md) | Inspect, provision, pair, monitor or forget a Linux node |
| Desktop | [Watch a workspace over SSH](watch-an-ssh-workspace.md) | Check an existing node over its private socket |
| Thread catalog | [Downgrade below thread completion and snooze](downgrade-before-thread-lifecycle.md) | Disable completion rules and wake snoozes that an older build cannot honor |
| Thread database | [Roll back before thread requests](roll-back-before-thread-requests.md) | Back up before the first thread request or notice, drain requests, and restore an older build |
| Local server | [Read the server trace](read-the-server-trace.md) | Find which thread, tool call, model response, or command process used time, CPU, memory, or disk |
| Local server | [Measure write runtime](measure-write-runtime.md) | Separate append queueing, worker execution and acknowledgement from other turn costs |
| Thread database | [Measure the SQL cost of event appends](measure-write-sql.md) | Capture and replay a synthetic workload with and without event indexes and triggers |

## Write a runbook

Start from [TEMPLATE.md](TEMPLATE.md) and use a task-specific kebab-case filename.
Link to the [architecture](../ARCHITECTURE.md), an ADR, or the package README for mechanisms and decisions.
Never include tokens, secrets, personal data, or real payloads.
Name required secrets and their approved storage locations.
