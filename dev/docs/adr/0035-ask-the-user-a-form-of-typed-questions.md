# ADR-0035: Ask the user a form of typed questions

**Date:** 2026-12-07

**Status:** Accepted

## Context

Under [ADR-0023](0023-park-runs-for-user-questions.md), `ask` carries one question with optional plain options. A model that needs several decisions must park the run once for each question. The user cannot see the full set of decisions at once. The user also cannot choose several options or give a long answer in a field made for that purpose.

The saved thread histories already hold `QuestionAsked` and `TaskAsked` events in the single question shape.

## Decision

We will let one `ask` call carry a form of up to four typed questions. The user answers or dismisses the whole form with one input.

1. Each question has a question text, an optional header of at most 24 characters, a field, and its options. The fields are `SingleChoice`, `MultipleChoice`, `YesNo`, `ShortText`, and `LongText`.
2. The model sends `type` as `single_choice`, `multiple_choice`, `yes_no`, `short_text`, or `long_text`. A question without a type is a single choice when it has options, and a short text otherwise. A choice question needs from 2 to 6 options with distinct labels. Other types take no options. `yes_no` gets the options `Yes` and `No`.
3. `QuestionAsked` and `TaskAsked` carry the ordered list of questions. The store reads a saved single question event as a form with one question. New events keep the form shape.
4. A typed answer is a `QuestionReply`. It is either `Dismissed`, or `Answered` with one answer for each question. An answer holds the chosen labels and an optional own text. An empty answer skips its question, but at least one question needs an answer.
5. `SubmitThreadInput` accepts an optional `answer` with the tool call ID and the reply. The loop rejects the answer when that call is no longer pending, when the reply does not fit the form, or when the input text differs from the text derived from the reply. The tool result is that derived text. It quotes each chosen label and own answer, and it marks a skipped question. `QuestionAnswered` stores the reply beside the text.
6. Input without an `answer` still answers a pending question with its text. The CLI and a coordinator use this path.
7. The timeline shows the answer of the user as an `Answer` entry with the question texts and the reply. The web hides the work step of a user question that the conversation answers in place.
8. A worker form reaches its coordinator as text. It lists every question, its options, and whether several options apply.

## Invariants

- One `ask` call carries from 1 to 4 questions.
- A stored typed reply always fits the questions of its call.
- The tool result of a typed reply equals `replyText` of its questions and reply.

## Alternatives considered

- **Several `ask` calls in one response.** Only the first valid call wins under ADR-0023, and each answer would need its own input and receipt.
- **A free text answer only.** The model would parse choices from prose, and the browser could not validate an answer before it sends it.
- **A data migration of saved events.** A decode transformation reads old events without a write to existing databases.

## Consequences

The model can collect related decisions in one park and one resume. The browser validates choices before it sends them, and the loop validates them again before it commits them.

The `ask` tool definition is larger, so each model request carries more prompt characters. The CLI prints every question and its options but sends a free text answer. An older build cannot read a question event in the form shape.

## References

- [ADR-0023](0023-park-runs-for-user-questions.md) parks a run for a user question.
- [ADR-0033](0033-route-worker-questions-and-messages-through-the-coordinator.md) routes a worker question to its coordinator.
- [`packages/contracts/src/question.ts`](../../../packages/contracts/src/question.ts) owns the question and reply contract.
- [`packages/agent-loop/src/ask-tool.ts`](../../../packages/agent-loop/src/ask-tool.ts) decodes the tool arguments.
- [`apps/web/src/workspace/components/QuestionCard.ts`](../../../apps/web/src/workspace/components/QuestionCard.ts) renders the form.
