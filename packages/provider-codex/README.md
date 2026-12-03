# Codex provider

`ChatGptAuth.layerBun` provides ChatGPT sign-in and access token refresh through the OS credential store. `credential` returns a redacted access token and an account ID for the Codex provider. Keep one auth layer per running provider so concurrent requests share refreshes. `status` reads the saved account and expiry without refreshing. `signOut` removes the local credential without ending the ChatGPT browser session.

Tests compose `ChatGptAuth.layerWithCallbackPort(0)` with `CredentialStore.layerMemory()` and a local OAuth HTTP fake. Port `0` lets the OS assign a free loopback port. The production layer uses port 1455.

## Sign in for development

Run this command at the repository root, then open the printed URL in your browser:

```sh
bun packages/provider-codex/scripts/sign-in.ts sign-in
```

If the browser cannot reach port 1455 on the machine running Harness, use `device` instead. Enable device code authorization in your ChatGPT security settings first. Both commands need an available OS credential store on the machine running Harness.

Use `status` to show the saved account ID and access token expiry. Use `sign-out` to remove the credential. The script does not make model requests and does not run in CI.

## Source

The credential store and OAuth flows follow [pi at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/auth). See the [MIT license](LICENSE.pi). Harness does not depend on pi at runtime.
