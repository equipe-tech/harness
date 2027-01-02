# ADR-0162: Read responses aloud with device voices

**Date:** 2027-01-02

**Status:** Accepted

## Context

A user may want to listen to a response instead of reading it. T3 Code already solves this with several engines: the voices of the system, a downloaded model and hosted services. Browsers also list remote voices, which send the text to another service.

## Decision

The browser reads a finished response with a voice that runs on the device, and never sends its text to a speech service.

1. Only voices that report `localService` are offered and used. Without one, the browser explains that the device has no voice. It never falls back to a remote voice.
2. One provider above the shell owns the reading, so at most one response plays. The reading ends when its thread leaves the screen. It continues when the virtualized list drops the response.
3. The spoken text comes from the parsed Markdown that the conversation draws. Each spoken character keeps its place in the shown text, which locates the highlight.
4. A formula is read as its TeX source, and an emoji is left to the voice. Both are fallbacks of the reference.
5. A watchdog ends a reading when the engine stops or makes no progress without an event.

## Alternatives considered

- **Hosted speech services or a downloaded model.** They need a key, a cost, a download or the text of the response.
- **Formula words through `speech-rule-engine` 4.1.5.** It adds 8 MB unpacked and one rule file per language, and has no Portuguese rules.
- **Emoji names through `emojibase-data` 18.0.0.** It adds 51 MB installed for one 160 KB file, and the reference uses only the English names.

## Consequences

The quality and the languages depend on the voices of the device. The browser does not detect the language of a response, so the user chooses a voice for another language. A voice that reports no word boundaries reads without a highlight.

## References

- [Reading state](../../../apps/web/src/read-aloud/ReadAloud.ts)
- [Spoken text](../../../apps/web/src/read-aloud/reply-speech.ts)
- [Browser engine](../../../apps/web/src/read-aloud/speech-engine.ts)
- [T3 Code at `4f198a3`](https://github.com/pingdotgg/t3code/tree/4f198a36d7e267ad41c2972737eb818e72044c96/apps/web/src/speech)
