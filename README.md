# ClipSync

ClipSync Phase 1 is an offline desktop clipboard manager. It captures text, images, and regular files into an encrypted local vault. Open quick search with **Ctrl+Shift+V**. Use the arrow keys and **Enter** to paste, or **Alt+1–5** for the first five matches. You can keep or delete a clip in either window. Closing the main window leaves capture running in the tray. Choose **Quit** from the tray to exit.

Copying something you already have moves it to the top. Press **Alt+P** in the popup, or choose **Pinned**, to see only the clips you kept.

**Ctrl+Alt+K** keeps the clip you just copied for good. In the main window you can filter by type or tag, search with phrases like `kind:link last week`, add tags and notes, drag clips onto boards, combine several text clips into one, and save a clip back to disk. On Windows, searching also finds the words inside screenshots and other pictures. Closing the window leaves ClipSync running in the taskbar.

## Install on Windows

Open the latest successful [Desktop checks](https://github.com/YellowKidokc/Rust_Clipsync/actions/workflows/desktop.yml) run while signed in to GitHub, download **ClipSync-windows-installer**, unzip it, and run the setup file. The installer isn't code-signed, so Windows may show a SmartScreen warning. ClipSync starts in the tray when you sign in. You can turn that off in **Settings**.

## Run locally

Install Node.js 24, a current stable Rust toolchain, and the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform. On Windows, install the MSVC C++ build tools and WebView2. On Linux, use an X11 session with an unlocked Secret Service keyring. In addition to the Tauri libraries, install the D-Bus and libxkbcommon development packages (`libdbus-1-dev` and `libxkbcommon-dev` on Debian/Ubuntu). On macOS, grant Accessibility permission if the popup cannot send paste to the previous app.

```sh
npm ci
npm run tauri dev
```

On first launch, create a vault passphrase. ClipSync derives its encryption key and saves the key in the OS keychain. **Settings** lets you pause capture, choose which clip types to save, and set the maximum clip size.

## AI assistant

Press **Ctrl+Shift+Space** (or choose **Ask AI** from the tray menu) to open the Assistant. It can see your most recent text clips as context. You choose how many, and secret clips are never sent.

In **Settings → AI**, choose a provider:

- **DeepSeek**: paste an API key and use `deepseek-chat` or `deepseek-reasoner`.
- **Ollama**: runs locally and keeps everything on your machine. Ollama cloud models are refused.
- **OpenAI**, **OpenRouter**, **Groq**, or **Custom**: any OpenAI-compatible `/chat/completions` endpoint.

API keys are stored in the OS keychain, never in `settings.json`. The **Tag this** and **Summarize** buttons use the same provider.

## Verify and build

```sh
npm run build
cargo test --locked
cargo clippy --locked -- -D warnings
npm run tauri -- build
```

See [Phase 1 decisions](DECISIONS.md) and the [build spec](SPEC.md) for platform behavior and later phases.

## Encrypted desktop sync

Phase 2 adds opt-in desktop sync through a Cloudflare relay. **Settings → Encrypted sync** enrolls a device or pauses sync while retaining local changes. See the [relay setup](worker/README.md) to run it locally or configure Cloudflare and issue device credentials.

## Synology archive

Phase 4 adds a headless Docker service that archives synced clip history in PostgreSQL. See [Synology setup and clip recovery](apps/nas/README.md).
