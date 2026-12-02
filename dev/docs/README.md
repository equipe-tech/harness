# Developer documentation

## Start here

- [Getting started](GETTING_STARTED.md): prerequisites, installation, and everyday commands.
- [Tooling](TOOLING.md): the check gate, focused feedback, hooks, and CI.
- [Testing philosophy](TESTING_PHILOSOPHY.md): risk-based layers, deterministic tests, and regression proof.
- [Architecture](ARCHITECTURE.md): components, responsibilities, and boundaries.
- [Coding standards](CODING_STANDARDS.md): code design and enforced conventions.
- [Best practices](best_practices/README.md): Effect, Effect UI, and lint policy.
- [ADRs](adr/README.md): durable architecture decisions.
- [Runbooks](runbooks/README.md): procedures for live systems.

## Other sources

- [Glossary](../../GLOSSARY.md) defines the domain vocabulary.
- [Review rules](../../REVIEW.md) defines what pull request reviews should report and leave out.
- [Product and planning sources](../../docs/README.md) indexes material outside developer documentation.

## Where a new document goes

| Subject | Location |
| --- | --- |
| Developer setup, local execution, checks, or tooling | `dev/docs/` |
| Cross-owner implementation conventions | [best_practices/](best_practices/README.md) |
| A durable architecture decision | [adr/](adr/README.md), using its [template](adr/TEMPLATE.md) |
| A procedure against a live system | [runbooks/](runbooks/README.md), using its [template](runbooks/TEMPLATE.md) |
| One package or app: roles, configuration, and commands | Its `README.md` |
| New requirements, priorities, or plans | The issue tracker |
| Evidence, receipts, or a report for one task | The pull request or issue, not the repository |

## Writing docs

- Write in English with American spelling.
- Document current, verifiable facts. Check each fact against code or configuration.
- Write procedures as imperative steps, with the condition before the instruction.
- Link to code or another owner document instead of copying tables that can drift.
- Keep one topic per page and one idea per paragraph.
- Use a plain hyphen, never an em dash.
- Check relative links, heading anchors, and facts manually. No automated check validates them.
