# Changelog

## 0.4.0 — 2026-12-15 (DSC fork)

- Business Central with the extension backend, modelled on its page scripting and bc-replay: waits for
  the client's idle signal, works on the page on top only, opens standard pages and new documents by
  number (`open_page`), finds other pages with Tell Me, and goes back with the page's Back arrow.
- Grid columns that are scrolled out of view are listed and can be filled. A cell of another line can
  be filled directly: Jev makes that line the current one first.
- Jev sees field errors and their message (`page.errors`), never retypes a refused value, does not
  call a goal done while the error stands, and returns `needs_claude` with `pageErrors` when no input
  fits. This works on any site that marks fields with `aria-invalid`.
- In Business Central, an input named after a field only goes into that field, any other value is checked
  against the field first, and Auto paste and Copilot suggestions are hidden unless the goal asks.
- When another extension's frame makes the browser refuse real input, Jev types through the page.
- In Business Central, post, release, send, print and delete need a goal that asks for them. A field name
  ("post code", "posting date", "email") or a refusal ("do not post it") does not count as asking.
- Secrets and files never go into a frame of another site. For a sign-in form inside such a frame, start
  the run on the frame's own address.
- Secrets are hidden from Jev in every part of a page, including grid rows and columns.
- Elements hidden in an inner scrolling pane are listed, and scrolled to when used.
- Jev Bridge v0.3.4: press Reload on it in the browser's extensions page.

## 0.3.0 — 2026-12-15 (DSC fork)

- Extension backend: iframes of any origin, new tabs, hover menus, file uploads (`--file`, MCP
  `files`), drag and drop, inner scroll panes, modal and JavaScript dialogs, editable grids with
  row and column context, key presses, and paging through more elements than one question holds.
- Real mouse and keyboard input through `chrome.debugger`, with a synthetic fallback. The extension
  (v0.2.0) asks for two new permissions, `debugger` and `webNavigation`: reload it in
  `chrome://extensions`.
- Bridge protocol 2: the extension and the bridge authenticate each other without sending the token.
- Up to five jev-browser processes can use the extension at the same time.
- Elements in open shadow roots can now be acted on with the extension backend, not only listed.
- Jev sees its recent actions and their outcome, which helps goals that repeat similar steps.
- Tests: the extension suite also runs in branded Chrome and Edge, and on Windows.

## 0.2.0 — 2026-12-15 (DSC fork)

- New `extension` browser backend: drives tabs of your own Chrome through the **Jev Bridge**
  extension (`extension/`), next to Claude in Chrome. No `chrome.debugger`, so the two never
  compete for the DevTools protocol.
- Tab leases: a run claims one tab (`--tab-id` / `tab_id` borrows an existing tab, for example
  the one Claude in Chrome is using, and hands it back open). A leased tab shows an overlay with a
  Stop button; Stop, closing the tab, or any trusted input in the tab ends the run with the new
  status `aborted`.
- Escalation: `thresholds.escalateBelow` (`--escalate-below`, MCP `escalate_below`) stops a run
  with the new status `needs_claude` when Jev's confidence in its next action is low, leaves the
  page untouched and returns `suggestions` (top actions and targets) for the caller.
- `jev-browser bridge-token` prints the pairing token (created once, mode 0600).
- Zero-dependency WebSocket bridge (`lib/bridge.mjs`) on 127.0.0.1, extension origin and token
  checked.
- SKILL.md: routing rules for Claude when both Claude in Chrome and `jev_browse` are available.
- Exit codes: 4 needs_claude, 5 aborted.
- Tests: bridge and driver unit tests with a fake extension; e2e loads the real extension in
  headless Chrome for Testing and runs the shared scenarios plus borrowed-tab, takeover and Stop.

## 0.1.2 — 2026-09-22

- Goal-aware candidate ordering: elements mentioning goal/input keywords are listed first, so long
  pages (Wikipedia: 500+ links) no longer truncate the relevant link away.
- Dropdown descriptions include the currently selected option (no more re-selecting a set value).
- ego: clicks intercepted by an image/overlay fall back to a forced click, then a DOM click.
- Controller: a model `stop` at 70–85 % goal probability first tries one more untried action;
  a page change now counts as progress even when the backend reports a verification error.
- `scripts/make-demo.mjs`: 1080p H.264 MP4 with crossfades (plus optional GIF preview); replaces
  the GIF-only script.
- README demos: Wikipedia multi-hop, sign-in + contact form with a dropdown, identical buttons.

## 0.1.1 — 2026-09-22

- `run --step-screenshots <dir>` (CLI) / `step_screenshots_dir` (MCP): save the page as Jev saw it
  before every step, plus `final.png`.
- Journals now record `targets`: id → description for the top click/type/select candidates.
- `scripts/make-demo-gif.mjs`: compose a side-by-side GIF/MP4 (page vs. Jev's judgment) from a run.
- README demos recorded in ego lite (GitHub navigation; choosing among identical buttons).
- CI runs unit + mock e2e only; the live suite is local by design, no API key in the cloud.
- Docs: CLI reference, data-flow/privacy section, Windows `--copy` note, env vars.

## 0.1.0 — 2026-09-22

Initial release.

- Controller loop: Jev answers per-step atomic questions (goal_done, blocker, action, click_target,
  type_target, type_value, submit_after_type, select_target, navigate_target, progress) in one request;
  code owns memory (blocked + tried edges), budgets, loop detection and termination.
- Backends: ego lite (default, hand-off/resume), Chrome via CDP (launch or attach, headless), Safari via safaridriver.
- CLI: run, observe, judge, pick, doctor, config, install, mcp.
- MCP stdio server (no dependencies) with jev_browse, jev_observe, jev_judge, jev_pick, jev_doctor, jev_config.
- Installer for Claude Code, Codex, Cursor, skills.sh dir and Claude Desktop (backups, dry-run, uninstall).
- Tests: unit suite, fixture site, mock TypeSafe, e2e scenarios per backend, CLI round-trip.
