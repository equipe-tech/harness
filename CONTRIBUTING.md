# Contributing

Developer documentation lives in [`dev/docs/`](dev/docs/README.md).
Start with [Getting started](dev/docs/GETTING_STARTED.md).

## Workflow

1. Read the task requirements and the relevant architecture and ADRs.
2. Branch from `next` with a name like `<type>/<short-description>`.
3. Follow the [testing philosophy](dev/docs/TESTING_PHILOSOPHY.md) and implement the change with focused regression proof.
4. Run the [focused checks](dev/docs/TOOLING.md#focused-feedback), then `bun run verify` and `bun run test`.
5. When publication is authorized, open a pull request against `next` with the [template](.github/pull_request_template.md).

## Rules

- Use Conventional Commits with headers of at most 100 characters.
- Write developer documentation in English.
- Stage exact paths and inspect the staged diff before committing.
- Never bypass hooks or commit with a red gate.
- Never edit `CHANGELOG.md` manually.
- Deploys, external publication, and production data operations require specific authorization.
- Keep task evidence, logs, and reports in the pull request or the issue, not in the repository.

The root catalog pins shared versions. `bun.lock` records the resolution.
[Tooling](dev/docs/TOOLING.md) describes checks, CI, hooks, and dependency policy.
[REVIEW.md](REVIEW.md) defines repository-specific pull request review rules and suppressions.
