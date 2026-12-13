# Gemini Web Bridge

A VS Code extension that bridges VS Code's workspace, editor, and integrated terminal with **Gemini Web Chat** ([https://gemini.google.com](https://gemini.google.com)) via VS Code's Integrated Browser and Chrome DevTools Protocol (CDP).

## Features

* **Code block & selection actions inside Gemini Web Chat:** Injects **Save to Workspace** and **Run in Terminal** buttons onto code blocks, plus a floating selection menu (**Run Selection** / **Save Selection**) with automatic filename/language detection where possible.
* **Send context from VS Code to Gemini:**
  * Upload selected files from Explorer or the active editor (`geminiBridge.sendFileToChat`), falling back to inserting file contents into the prompt box if no file input is found.
  * Send selected editor code (`geminiBridge.sendEditorSelectionToChat`, default `Ctrl+Alt+C` / `Cmd+Alt+C`).
  * Send highlighted terminal output (`geminiBridge.sendTerminalSelectionToChat`, default `Ctrl+Alt+C` when terminal text is selected).

* **Background usage quota check:** Checks `/usage` via the existing CDP session without opening an extra browser tab and displays remaining quota/reset info in the status bar and hover tooltip.
* **Session & conversation persistence:** Tracks open Gemini session URLs/hashes and editor view columns in a JSON state file so sessions can be restored cleanly across reloads.

## Prerequisites & Proposed API Setup

This extension uses VS Code's proposed **`browser`** API (`vscode.window.openBrowserTab` and CDP sessions), which is not part of the stable public extension API.

1. Open Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) and run **Preferences: Configure Runtime Arguments** (`argv.json`).
1. Add your extension ID to `enable-proposed-api` (matching `<publisher>.<name>` in `package.json`):

    ```json
    {
    "enable-proposed-api": [
    "local-dev.gemini-web-bridge"
    ]
    }
    ```

1. **Restart VS Code** completely after saving `argv.json`.

> **Sharing / Packaging Note:** Because this extension depends on a proposed API, it is intended for local/source/GitHub distribution rather than public VS Code Marketplace publishing. Anyone using it must configure `enable-proposed-api` in their local `argv.json`.

## Project Structure

```text
src/
cdpBridge.ts        # CDP RPC client, session lifecycle, /usage check, prompt/file actions
extension.ts        # Extension activation, commands, timers, wiring
injectedScript.ts   # Client-side DOM decoration, selection toolbar, SPA URL hooks
sessionStore.ts     # Deduplicated JSON state persistence for open sessions
statusBar.ts        # Status bar text and Markdown quota tooltip formatting
tabRestore.ts       # Tab group helpers and startup/reload session restoration
types.ts            # Shared interfaces and bridge event types
usageParser.ts      # Gemini URL validation, chat hash extraction, and /usage parsing
workspaceActions.ts # Safe workspace file saving and terminal command execution
```

## Building & Packaging

```bash
npm install
npm run compile
```

To package a `.vsix` locally:

```bash
npx @vscode/vsce package --allow-missing-repository
```

To install or update the packaged `.vsix` in your local VS Code instance:

```bash
code --install-extension gemini-web-bridge-1.0.0.vsix --force
```

After running the install command, reload VS Code (via Command Palette -> **Developer: Reload Window**, or restart VS Code) so the updated extension loads.

## Configuration (`settings.json`)

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `geminiBridge.autoReattachOnStartup` | `boolean` | `true` | Restores saved Gemini sessions on startup/reload when enabled. |
| `geminiBridge.stateFilePath` | `string` | `""` | Custom path for the session state JSON file. Defaults to a per-workspace file in the OS temp directory. |

## Commands & Keybindings

* **Gemini Bridge: Open & Attach Gemini Web Chat** (`geminiBridge.openAndAttach`)
* **Gemini Bridge: Refresh Usage Quota** (`geminiBridge.refreshUsage`)
* **Gemini Bridge: Check Usage in Background** (`geminiBridge.openUsageInVSCode`)
* **Gemini: Upload File to Chat** (`geminiBridge.sendFileToChat`) — Explorer & editor title context menus
* **Gemini: Send Selection to Chat** (`geminiBridge.sendEditorSelectionToChat`) — `Ctrl+Alt+C` / `Cmd+Alt+C` in editor with selection
* **Gemini: Send Terminal Output to Chat** (`geminiBridge.sendTerminalSelectionToChat`) — `Ctrl+Alt+C` / `Cmd+Alt+C` in terminal with selection

## Caveats

* Gemini's web DOM structure, attributes, and `/usage` page wording can change without notice, which may affect automatic filename detection, file upload button selectors, or quota parsing.
