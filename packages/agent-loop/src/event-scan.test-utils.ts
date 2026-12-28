import { Effect } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

export const recordPlans = () => {
  const statements: Array<ReturnType<Statement.Statement<unknown>['compile']>> = []

  const transformer: Statement.Transformer = (statement) =>
    Effect.sync(() => {
      statements.push(statement.compile())

      return statement
    })

  return {
    transformer,
    plans: (sql: SqlClient.SqlClient) =>
      Effect.forEach(statements.splice(0), ([text, params]) =>
        sql
          .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)
          .pipe(Effect.map((steps) => steps.map(({ detail }) => detail))),
      ).pipe(Effect.map((plans) => plans.flat())),
  }
}

export const threadScans = (plan: ReadonlyArray<string>) =>
  plan.filter((step) =>
    /SEARCH (?!thread_workspace_state |background_waits |request_waits )\S+ USING PRIMARY KEY \(thread_id=\?(?: AND sequence<\?)?\)/u.test(
      step,
    ),
  )
