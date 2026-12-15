# Jev Bridge (Chrome extension)

Lets `jev-browser` drive tabs in your own Chrome, next to Claude in Chrome, without the two
stepping on each other.

- **Separate channel.** Claude in Chrome drives tabs over the DevTools protocol. Jev Bridge never
  uses `chrome.debugger`; it acts through `chrome.scripting`, so both extensions can be installed
  and work on the same tab.
- **One owner at a time.** Jev must lease a tab before acting on it. A leased tab shows
  "Jev is driving this tab" with a **Stop** button and a JEV badge.
- **Jev steps back.** Any real input in a leased tab (you, or Claude in Chrome's DevTools input)
  ends the lease immediately; the run returns `aborted` and the tab is left as it is.
- **Hand-back.** Give Jev the tab Claude in Chrome is using (`tab_id`), and get the same tab back
  when the run ends. Jev never closes a tab it borrowed.

## Install

1. `chrome://extensions` → turn on **Developer mode** → **Load unpacked** → pick this `extension/`
   folder.
2. Get the pairing token on the same computer:

   ```bash
   node skills/jev-browser/bin/jev-browser.mjs bridge-token
   ```

3. Click the Jev Bridge toolbar icon, paste the token, keep port `47615`, **Save**.
4. The status turns green ("Connected to jev-browser") whenever a jev-browser process with the
   extension backend is running: the MCP server, or a `run --backend extension`.

## Use

```bash
# new tab (in a "Jev" tab group)
jev-browser run --backend extension --url https://example.com --goal "Open the pricing page"

# borrow an existing tab and stop when Jev is unsure
jev-browser run --backend extension --tab-id 123456789 --escalate-below 0.5 --goal "…"
```

From MCP: `jev_browse` with `backend: "extension"`, `tab_id`, `escalate_below`. The routing rules
for Claude are in `skills/jev-browser/SKILL.md` ("Working next to Claude in Chrome").

## Security

- The bridge listens on `127.0.0.1` only.
- The connection must come from a `chrome-extension://` origin, so a web page cannot open it.
- The first message must carry the pairing token (`~/.config/jev-browser/bridge-token`, mode 0600).
  A wrong token is rejected and shown in the extension status.
- Commands only work on a tab the same run has leased.
- The extension can script every site (`<all_urls>`), like any automation extension. Disable it
  when you are not using it if that matters to you.

## Limits

- Input is synthetic (`isTrusted: false`). A site that ignores untrusted events needs Claude in
  Chrome (or you) for that step.
- Pages Chrome does not let extensions script are refused: `chrome://`, the Web Store, other
  extensions' pages.
- Main frame only; links that open a new tab are not followed; no file uploads, drag and drop,
  hover-only menus or canvas apps.
- Screenshots only while the leased tab is the active tab of its window.
- One bridge port per machine: if Claude Desktop and Claude Code both run the MCP server, only the
  first one gets the extension. Give the other a different `extension.port` (and the extension
  that port) or stop it.

## Development

`enumerator.js` is generated from `skills/jev-browser/lib/observe.mjs`; after changing that file run
`node scripts/build-extension.mjs`. `tests/e2e/extension.test.mjs` loads this folder in headless
Chrome for Testing and runs the shared scenarios plus the lease rules.
