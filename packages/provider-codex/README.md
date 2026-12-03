# Codex provider

`CredentialStore.layerBun` stores the Harness-owned ChatGPT credential in the OS credential store. Tests use `CredentialStore.layerMemory()` instead.

## Source

The credential store and OAuth flows follow [pi at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/auth). See the [MIT license](LICENSE.pi). Harness does not depend on pi at runtime.
