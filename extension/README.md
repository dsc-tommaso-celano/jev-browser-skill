# Jev Bridge (Chrome extension)

Lets `jev-browser` drive tabs in your own Chrome, next to Claude in Chrome, without the two
stepping on each other.

- **Works on the same tab.** Jev Bridge reads pages with `chrome.scripting` and sends real mouse and
  keyboard input with `chrome.debugger`. Chrome lets both extensions attach to one tab. While a run
  is active Chrome shows its "started debugging this browser" bar; Cancel there also stops Jev.
- **One owner at a time.** Jev must lease a tab before acting on it. A leased tab shows
  "Jev is driving this tab" with a **Stop** button and a JEV badge.
- **Jev steps back.** Any real input Jev did not send itself in a leased tab, in any frame (you, or Claude in Chrome's DevTools input)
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
- Both sides prove that they know the pairing token (`~/.config/jev-browser/bridge-token`, mode
  0600) before any command runs. The token is never sent, so another program listening on one of the
  ports learns nothing. A mismatch is shown in the extension status.
- Commands only work on a tab the same run has leased.
- Only files named by the caller (`--file`, MCP `files`) can be uploaded.
- The `debugger` permission is powerful. Jev attaches only to leased tabs and detaches when the run
  ends. `extension.trustedInput: false` in the config turns it off (synthetic input only).
- The extension can script every site (`<all_urls>`), like any automation extension. Disable it
  when you are not using it if that matters to you.

## What it handles

- Iframes of any origin and depth, and open shadow roots.
- Real (trusted) clicks, typing and keys, with a synthetic fallback when the tab is in the background.
- Links and scripts that open a new tab: Jev follows, and goes back to the opener.
- Hover menus, file uploads (20 MB per file), HTML5 and pointer drag and drop within one frame.
- Editable grids: cells are listed with their column and row, and values are committed with Tab.
- Panes that scroll inside a page, modal dialogs, and JavaScript alert / confirm / prompt.
- Business Central: waits for the client's idle signal, opens pages by number or with Tell Me, fills
  grid columns that are scrolled away, reads field errors, and uses the Back arrow of the page.
- Pages with more elements than one question can hold: Jev lists the next group.
- Up to five jev-browser processes at once (ports 47615-47619).

## Limits

- Pages Chrome does not let extensions script are refused: `chrome://`, the Web Store, other
  extensions' pages.
- Canvas apps: Jev reads text, not pixels. The run says so when it gets stuck on one.
- Closed shadow roots cannot be read, and dragging from one frame to another is not supported.
- A prompt dialog is answered with its default text.
- A background tab gets synthetic input, which some sites ignore.

## Development

`enumerator.js` is generated from `skills/jev-browser/lib/observe.mjs`; after changing that file run
`node scripts/build-extension.mjs`. `tests/e2e/extension.test.mjs` loads this folder in headless
Chrome for Testing and runs the shared scenarios plus the lease rules.
