/**
 * Jev Bridge: service worker.
 *
 * Connects out to every jev-browser bridge on 127.0.0.1 (a small port range, one port per
 * jev-browser process) and executes the commands of the "extension" backend in leased tabs.
 *
 * Pages are read and scripted with chrome.scripting in every frame. Mouse and keyboard input goes
 * through chrome.debugger so pages receive trusted events; Chrome lets several extensions attach to
 * the same tab, so this works next to Claude in Chrome. When the debugger is unavailable, or the
 * pointer does not land on the intended element, the command falls back to synthetic events.
 *
 * Lease rules:
 *   - A run claims a tab before acting on it; every command names the run that holds the tab.
 *   - Tabs opened by a leased tab join the same run and become its current tab.
 *   - A leased tab shows an overlay with a Stop button and a JEV badge.
 *   - Real input in any frame that Jev did not send ends the run, which reports `aborted`.
 *   - Closing the last tab, Stop, cancelling the debugging bar, or losing the bridge also end it.
 */

const PROTOCOL = 2;
const PORT_SPAN = 5;
const DEFAULTS = { port: 47615, token: "" };
const GROUP_TITLE = "Jev";
const RESTRICTED = /^(chrome|edge|brave|about|devtools|chrome-extension|view-source):|^https:\/\/chromewebstore\.google\.com\/|^https:\/\/chrome\.google\.com\/webstore/;
const DIALOG_OK = "dialog_ok";
const DIALOG_CANCEL = "dialog_cancel";
const KEYS = {
  Enter: { keyCode: 13, text: "\r" },
  Tab: { keyCode: 9 },
  Escape: { keyCode: 27 },
  ArrowDown: { keyCode: 40 },
  ArrowUp: { keyCode: 38 },
  Delete: { keyCode: 46 },
  q: { keyCode: 81, code: "KeyQ", modifiers: 1 },
};
const PAGE_KEYS = ["Enter", "Tab", "Escape", "ArrowDown", "ArrowUp", "Delete"];

/** port -> { socket, status, detail, retryTimer, pingTimer, port, token, nonce, proven } */
const links = new Map();
/** runId -> { runId, socket, tabs: [{ tabId, createdByJev }], trusted, startedAt } */
const runs = new Map();
/** tabId -> { type, message } while a JavaScript dialog is open */
const dialogs = new Map();
/** tabId -> Set of callbacks fired when a JavaScript dialog opens */
const dialogWaiters = new Map();
/** nonce -> callback receiving top-level coordinates */
const locating = new Map();
let generation = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(message, code = "EJEV_COMMAND") {
  return Object.assign(new Error(message), { code });
}

async function settings() {
  const stored = await chrome.storage.local.get(["port", "token"]);
  return { ...DEFAULTS, ...stored };
}

/** Show the best state among all ports in the badge and the options page. */
async function publishStatus(override) {
  const all = [...links.values()];
  const pick = override ?? all.find((l) => l.status === "connected") ?? all.find((l) => l.status === "rejected") ?? { status: "offline", detail: "No jev-browser process is listening." };
  const connected = all.filter((l) => l.status === "connected").length;
  const detail = connected > 1 ? `${connected} processes` : (pick.detail ?? "");
  await chrome.storage.session.set({ status: pick.status, detail, statusAt: Date.now() }).catch(() => {});
  const badge = { connected: ["", "#2e7d32"], offline: ["off", "#757575"], unpaired: ["key", "#b26a00"], rejected: ["!", "#c62828"] }[pick.status];
  await chrome.action.setBadgeText({ text: badge[0] }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ color: badge[1] }).catch(() => {});
}

/** Make sure every port of the range has a socket or a retry scheduled. */
async function connect() {
  const current = generation;
  const { port, token } = await settings();
  if (current !== generation) return;
  if (!token) {
    await publishStatus({ status: "unpaired", detail: "Paste the token from `jev-browser bridge-token` in the options." });
    return;
  }
  for (let offset = 0; offset < PORT_SPAN; offset += 1) openLink(Number(port) + offset, token, offset === 0 ? 3000 : 5000);
}

function openLink(port, token, retryMs) {
  const existing = links.get(port);
  if (existing?.socket) return;
  clearTimeout(existing?.retryTimer);
  const link = { socket: null, status: existing?.status === "rejected" ? "rejected" : "offline", detail: existing?.detail ?? "", retryTimer: null, pingTimer: null, port, token, nonce: crypto.randomUUID(), proven: false };
  links.set(port, link);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/jev-bridge`);
  link.socket = socket;
  socket.onopen = () => {
    post(socket, { type: "hello", protocol: PROTOCOL, nonce: link.nonce, version: chrome.runtime.getManifest().version, userAgent: navigator.userAgent });
  };
  socket.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    onMessage(link, socket, message);
  };
  socket.onerror = () => {};
  socket.onclose = () => {
    for (const run of [...runs.values()]) if (run.socket === socket) endRun(run, "the jev-browser bridge disconnected", { notify: false });
    link.socket = null;
    clearInterval(link.pingTimer);
    if (links.get(port) !== link) return;
    if (link.status !== "rejected") link.status = "offline";
    publishStatus();
    link.retryTimer = setTimeout(() => openLink(port, token, retryMs), link.status === "rejected" ? 30000 : retryMs);
  };
}

function post(socket, message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

/** HMAC-SHA256 as hex, the same as bridgeProof in lib/bridge.mjs. */
async function bridgeProof({ token, port }, role, first, second) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode([role, port, first, second].join("|")));
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The listener on this port must prove that it knows the pairing token before the extension answers
 * with its own proof or runs any command. The token itself is never sent.
 */
async function answerChallenge(link, socket, message) {
  const expected = await bridgeProof(link, "bridge", link.nonce, message.nonce);
  if (message.proof !== expected) {
    Object.assign(link, { status: "rejected", detail: `The process on port ${link.port} does not know this pairing token. Compare it with \`jev-browser bridge-token\`.` });
    await publishStatus();
    socket.close();
    return;
  }
  link.proven = true;
  post(socket, { type: "auth", proof: await bridgeProof(link, "extension", link.nonce, message.nonce) });
}

async function onMessage(link, socket, message) {
  if (message.type === "challenge" && !link.proven) {
    await answerChallenge(link, socket, message);
    return;
  }
  if (message.type === "welcome" && link.proven) {
    Object.assign(link, { status: "connected", detail: "" });
    clearInterval(link.pingTimer);
    link.pingTimer = setInterval(() => post(socket, { type: "ping" }), 20000);
    await publishStatus();
    return;
  }
  if (message.type === "rejected") {
    Object.assign(link, { status: "rejected", detail: message.reason === "bad-token" ? "The pairing token does not match `jev-browser bridge-token`." : String(message.reason) });
    await publishStatus();
    return;
  }
  if (message.type !== "call" || !link.proven || link.status !== "connected") return;
  const handler = COMMANDS[message.cmd];
  try {
    if (!handler) throw fail(`unknown command ${message.cmd}`);
    const result = await handler(message.args ?? {}, socket);
    post(socket, { type: "result", id: message.id, ok: true, result });
  } catch (error) {
    post(socket, { type: "result", id: message.id, ok: false, error: error.message, code: error.code ?? null });
  }
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create("jev-reconnect", { periodInMinutes: 0.5 });
  connect();
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "jev-reconnect") connect();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !(changes.port || changes.token)) return;
  generation += 1;
  const old = [...links.values()];
  links.clear();
  for (const link of old) {
    clearTimeout(link.retryTimer);
    link.socket?.close();
  }
  connect();
});
connect();

function runOfTab(tabId) {
  return [...runs.values()].find((run) => run.tabs.some((tab) => tab.tabId === tabId)) ?? null;
}

function leaseOf(tabId, runId) {
  const run = runOfTab(tabId);
  if (!run) throw fail(`tab ${tabId} is not leased to Jev (the lease ended: stopped, taken over, or closed)`, "EJEV_ABORTED");
  if (run.runId !== runId) throw fail(`tab ${tabId} is leased to another run (${run.runId})`, "EJEV_LEASE_CONFLICT");
  return run;
}

async function endRun(run, reason, { notify = true } = {}) {
  if (!runs.delete(run.runId)) return;
  if (notify) post(run.socket, { type: "event", event: "abort", tabId: run.tabs.at(-1)?.tabId, runId: run.runId, reason });
  await Promise.all(run.tabs.map(({ tabId }) => letGo(tabId)));
}

async function letGo(tabId) {
  dialogs.delete(tabId);
  await chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  await limited(chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func: removeGuard }), 2000).catch(() => {});
  await chrome.debugger.detach({ tabId }).catch(() => {});
}

async function connectDebugger(tabId) {
  await limited(chrome.debugger.attach({ tabId }, "1.3"), 4000, "the debugger");
  await limited(chrome.debugger.sendCommand({ tabId }, "Page.enable"), 4000, "the debugger");
  await limited(chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }), 4000, "the debugger");
}

async function attachDebugger(run, tabId) {
  if (!run.trusted) return;
  try {
    await connectDebugger(tabId);
  } catch (error) {
    run.trusted = false;
    run.inputNote = error.message;
  }
}

async function installGuard(tabId) {
  const run = runOfTab(tabId);
  if (!run) return;
  await limited(unlessDialog(tabId, chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func: guard, args: [run.runId] })), 3000).catch(() => {});
  await chrome.action.setBadgeText({ tabId, text: "JEV" }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ tabId, color: "#2e7d32" }).catch(() => {});
}

chrome.runtime.onMessage.addListener((message, sender) => {
  const tabId = sender.tab?.id;
  if (tabId === undefined) return;
  if (message.type === "jev-located") {
    locating.get(message.nonce)?.({ x: message.x, y: message.y });
    return;
  }
  const run = runOfTab(tabId);
  if (!run || run.runId !== message.runId) return;
  if (message.type === "jev-stop") endRun(run, "stopped by the user (Stop button)");
  if (message.type === "jev-takeover") endRun(run, `someone else used the tab (${message.kind}); Jev stepped back`);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const run = runOfTab(tabId);
  if (!run) return;
  if (run.tabs.length === 1) {
    endRun(run, "the tab was closed");
    return;
  }
  run.tabs = run.tabs.filter((tab) => tab.tabId !== tabId);
  dialogs.delete(tabId);
  post(run.socket, { type: "event", event: "tab", runId: run.runId, tabId: run.tabs.at(-1).tabId, closed: tabId });
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "complete") installGuard(tabId);
});

chrome.webNavigation.onCreatedNavigationTarget.addListener(async ({ sourceTabId, tabId }) => {
  const run = runOfTab(sourceTabId);
  if (!run || runOfTab(tabId)) return;
  run.tabs.push({ tabId, createdByJev: true });
  post(run.socket, { type: "event", event: "tab", runId: run.runId, tabId, openedBy: sourceTabId });
  await attachDebugger(run, tabId);
  await installGuard(tabId);
});

chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  const run = runOfTab(tabId);
  if (run && reason === "canceled_by_user") endRun(run, "stopped by the user (debugging bar cancelled)");
  else if (run) run.detached = true;
});

chrome.debugger.onEvent.addListener(({ tabId }, method, params) => {
  if (!runOfTab(tabId)) return;
  if (method === "Page.javascriptDialogClosed") dialogs.delete(tabId);
  if (method !== "Page.javascriptDialogOpening") return;
  if (params.type === "beforeunload") {
    chrome.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
    return;
  }
  dialogs.set(tabId, { type: params.type, message: params.message });
  for (const wake of dialogWaiters.get(tabId) ?? []) wake();
});

/** Reject when `promise` takes longer than `ms`. */
function limited(promise, ms, what = "the page") {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(fail(`${what} did not answer within ${ms}ms`, "EJEV_TIMEOUT")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** A JavaScript dialog freezes the page: resolve undefined as soon as one opens. */
function unlessDialog(tabId, promise) {
  promise.catch(() => {});
  if (dialogs.has(tabId)) return Promise.resolve(undefined);
  const waiters = dialogWaiters.get(tabId) ?? new Set();
  dialogWaiters.set(tabId, waiters);
  let wake;
  const opened = new Promise((resolve) => {
    wake = () => resolve(undefined);
    waiters.add(wake);
  });
  return Promise.race([promise, opened]).finally(() => waiters.delete(wake));
}

/** Run `trigger`, then wait for the tab to finish the navigation it caused (if it caused one). */
function navigation(tabId, trigger, { timeoutMs = 15000, quietMs = 1000 } = {}) {
  return new Promise((resolve, reject) => {
    let sawLoading = false;
    let triggered = false;
    let settled = false;
    let quiet = null;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      clearTimeout(quiet);
      chrome.tabs.onUpdated.removeListener(listener);
      if (error) reject(error);
      else resolve();
    };
    const listener = (id, info) => {
      if (id !== tabId) return;
      if (info.status === "loading") sawLoading = true;
      if (info.status === "complete" && sawLoading && triggered) finish();
    };
    const hard = setTimeout(() => finish(), timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    Promise.resolve()
      .then(trigger)
      .then(() => {
        triggered = true;
        if (sawLoading) {
          chrome.tabs.get(tabId).then(
            (tab) => {
              if (tab.status === "complete") finish();
            },
            () => finish(),
          );
        }
        quiet = setTimeout(() => {
          if (!sawLoading) finish();
        }, quietMs);
      })
      .catch((error) => finish(error));
  });
}

async function assertScriptable(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (RESTRICTED.test(tab.url ?? "")) throw fail(`Chrome does not let extensions script ${tab.url}`, "EJEV_RESTRICTED");
  return tab;
}

/** Element ids are "e3" in the top frame and "f12_e3" in frame 12. */
function parseId(id) {
  const match = /^f(\d+)_(.+)$/.exec(String(id));
  return match ? { frameId: Number(match[1]), local: match[2] } : { frameId: 0, local: String(id) };
}

async function inFrame(tabId, frameId, func, args = []) {
  await assertScriptable(tabId);
  const frames = await unlessDialog(tabId, chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, injectImmediately: true, func, args }));
  if (frames === undefined) return { ok: true, dialog: true };
  if (!frames[0]) throw fail("the page did not return a result");
  return frames[0].result;
}

function debuggerCommand(tabId, method, params, timeoutMs = 4000) {
  return limited(unlessDialog(tabId, chrome.debugger.sendCommand({ tabId }, method, params)), timeoutMs, method);
}

/** Run `action` while the takeover guard ignores trusted events, because Jev is sending them. */
async function asJev(tabId, action) {
  const mark = (on) =>
    limited(unlessDialog(tabId, chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func: expectInput, args: [on] })), 2000).catch(() => {});
  await mark(true);
  try {
    return await action();
  } finally {
    await mark(false);
  }
}

/** Translate a point in a frame to top-level viewport coordinates, through every parent frame. */
async function toTopLevel(tabId, frameId, point) {
  if (frameId === 0) return { x: point.x, y: point.y };
  const nonce = crypto.randomUUID();
  const located = new Promise((resolve) => locating.set(nonce, resolve));
  try {
    await inFrame(tabId, frameId, postLocation, [nonce, point.x, point.y]);
    return await limited(located, 1500, "the parent frame");
  } catch {
    return null;
  } finally {
    locating.delete(nonce);
  }
}

function mouse(tabId, type, point, extra = {}) {
  return debuggerCommand(tabId, "Input.dispatchMouseEvent", { type, x: point.x, y: point.y, ...extra });
}

/**
 * Move the real pointer onto an element. Returns the top-level point only when the page confirms
 * that the pointer arrived on that element; null means the caller must use synthetic events.
 */
async function pointAt(run, tabId, id) {
  const { frameId, local } = parseId(id);
  const spot = await inFrame(tabId, frameId, pagePoint, [local]);
  if (!spot.ok) throw fail(spot.error);
  if (!run.trusted || !spot.visible || spot.covered || spot.native) return null;
  const point = await toTopLevel(tabId, frameId, spot);
  if (!point) return null;
  try {
    await mouse(tabId, "mouseMoved", { x: point.x + 1, y: point.y });
    await mouse(tabId, "mouseMoved", point);
  } catch {
    return null;
  }
  const landed = await inFrame(tabId, frameId, pagePointerLanded);
  return landed === true ? point : null;
}

/**
 * Run `send`, which uses real input. False when the browser refuses it or has disconnected the
 * debugger, as it does while another extension, such as a password manager, shows its own frame in
 * the tab. The caller then works through the page; the next call connects again when it can.
 */
async function realInput(run, tabId, send) {
  if (run.detached) {
    run.detached = await connectDebugger(tabId).then(() => false, () => true);
    if (run.detached) return false;
  }
  try {
    return await send();
  } catch (error) {
    if (/Cannot access a chrome-extension:\/\/ URL of different extension|Debugger is not attached|Detached while handling command/i.test(error?.message ?? "")) return false;
    throw error;
  }
}

/** Click with real input when possible, otherwise with synthetic events. */
async function press(run, tabId, id) {
  const pressed = await realInput(run, tabId, async () => {
    const point = await pointAt(run, tabId, id);
    if (!point) return false;
    await asJev(tabId, async () => {
      await mouse(tabId, "mousePressed", point, { button: "left", buttons: 1, clickCount: 1 });
      await mouse(tabId, "mouseReleased", point, { button: "left", clickCount: 1 });
    });
    return true;
  });
  if (pressed) return { ok: true, input: "trusted" };
  const { frameId, local } = parseId(id);
  const result = await inFrame(tabId, frameId, pageClick, [local]);
  if (!result?.ok) throw fail(result?.error ?? `could not click ${id}`);
  return { ...result, input: "synthetic" };
}

async function realKey(tabId, key) {
  const { keyCode, text, code = key, modifiers = 0 } = KEYS[key];
  const base = { key, code, modifiers, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
  await debuggerCommand(tabId, "Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, ...(text ? { text, unmodifiedText: text } : {}) });
  await debuggerCommand(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

/**
 * Wait until Business Central reports that it is idle, the signal its own page script player uses.
 * Resolves to the milliseconds waited, or 0 at once on any other site.
 */
async function appIdle(tabId, capMs) {
  const waited = await limited(unlessDialog(tabId, chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", injectImmediately: true, func: pageAppIdle, args: [capMs] })), capMs + 1500);
  return waited?.[0]?.result ?? 0;
}

/**
 * Load a URL. The open field is left first, so its value is saved, and the page may not ask whether
 * to leave: another extension attached to the tab could answer that question with no.
 */
async function load(tabId, url, timeoutMs) {
  const tab = await chrome.tabs.get(tabId);
  if (!RESTRICTED.test(tab.url ?? "")) {
    const everywhere = (func) => limited(unlessDialog(tabId, chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func })), 3000).catch(() => {});
    await everywhere(pageLeaveField);
    await appIdle(tabId, 5000).catch(() => {});
    await everywhere(pageLeaveQuietly);
  }
  await navigation(tabId, () => chrome.tabs.update(tabId, { url }), { timeoutMs });
}

/**
 * Business Central only turns the current line of a grid into editors. Make the line of this cell
 * the current one, then let the element id point at the editor that took the place of the cell.
 */
async function openLine(run, tabId, id) {
  const { frameId, local } = parseId(id);
  const line = await inFrame(tabId, frameId, pageLineAnchor, [local]);
  if (!line.ok) throw fail(line.error);
  if (!line.anchor) return;
  await press(run, tabId, frameId === 0 ? line.anchor : `f${frameId}_${line.anchor}`);
  await appIdle(tabId, 8000);
  const opened = await inFrame(tabId, frameId, pageLineOpened, [local]);
  if (!opened.ok) throw fail(opened.error);
}

/** Fill a field: focus it with a click, replace its content, then submit or commit it. */
async function fill(run, tabId, id, text, submit) {
  const { frameId, local } = parseId(id);
  await openLine(run, tabId, id);
  await press(run, tabId, id);
  const field = await inFrame(tabId, frameId, pageFocus, [local]);
  if (!field.ok) throw fail(field.error);
  const throughPage = async () => ({ ...(await inFrame(tabId, frameId, pageType, [text, submit, field.commits])), input: "synthetic" });
  if (!run.trusted || !field.visible || field.picker) return throughPage();
  const typed = await realInput(run, tabId, () => asJev(tabId, async () => {
    if (text === "") await realKey(tabId, "Delete");
    else await debuggerCommand(tabId, "Input.insertText", { text });
    const accepted = await inFrame(tabId, frameId, pageFieldFilled);
    if (text !== "" && accepted === false) await inFrame(tabId, frameId, pageType, [text, false, false]);
    if (field.commits) {
      await appIdle(tabId, 3000);
      await realKey(tabId, "Tab");
      if (await inFrame(tabId, frameId, pageFieldStillFocused)) await realKey(tabId, "Tab");
    }
    else if (submit) await realKey(tabId, "Enter");
    return true;
  }));
  if (!typed) return throughPage();
  return { ok: true, focused: true, input: "trusted" };
}

/** Run a lookup in every frame; it registers the element it finds and returns its id. */
async function registered(tabId, func) {
  const found = await unlessDialog(tabId, chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func }));
  const hit = found?.find((frame) => frame.result);
  if (!hit) return null;
  return hit.frameId === 0 ? hit.result : `f${hit.frameId}_${hit.result}`;
}

const COMMANDS = {
  async info() {
    const leases = [...runs.values()].flatMap((run) => run.tabs.map((tab) => ({ tabId: tab.tabId, runId: run.runId, createdByJev: tab.createdByJev, startedAt: run.startedAt, trusted: run.trusted })));
    return { version: chrome.runtime.getManifest().version, leases };
  },

  /** Lease an existing tab (e.g. the one Claude in Chrome is using) or open a new one in the Jev group. */
  async claimTab({ runId, tabId, url, active = true, trustedInput = true }, socket) {
    if (!runId) throw fail("claimTab needs a runId");
    let tab;
    let createdByJev = false;
    if (tabId !== undefined && tabId !== null) {
      tab = await chrome.tabs.get(Number(tabId)).catch(() => null);
      if (!tab) throw fail(`no tab with id ${tabId}`);
      const held = runOfTab(tab.id);
      if (held && held.runId !== runId) throw fail(`tab ${tab.id} is already leased to run ${held.runId}`, "EJEV_LEASE_CONFLICT");
    } else {
      if (!url) throw fail("a new tab needs a start URL");
      tab = await chrome.tabs.create({ url: "about:blank", active });
      createdByJev = true;
      const [group] = await chrome.tabGroups.query({ windowId: tab.windowId, title: GROUP_TITLE });
      const groupId = await chrome.tabs.group({ tabIds: [tab.id], ...(group ? { groupId: group.id } : {}) });
      if (!group) await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: "green" });
    }
    const run = { runId, socket, tabs: [{ tabId: tab.id, createdByJev }], trusted: trustedInput, startedAt: Date.now() };
    runs.set(runId, run);
    await attachDebugger(run, tab.id);
    if (url && url !== tab.url) await load(tab.id, url, 15000);
    await installGuard(tab.id);
    const fresh = await chrome.tabs.get(tab.id);
    return { tabId: fresh.id, windowId: fresh.windowId, url: fresh.url, title: fresh.title, createdByJev, trustedInput: run.trusted, inputNote: run.inputNote ?? null };
  },

  /** End the run. Tabs opened during the run are closed unless `keep`; a borrowed tab always stays. */
  async releaseTab({ runId, keep = true }) {
    const run = runs.get(runId);
    if (!run) return { released: false };
    await endRun(run, "released", { notify: false });
    const closing = keep ? [] : run.tabs.filter((tab) => tab.createdByJev).map((tab) => tab.tabId);
    for (const id of closing) await chrome.tabs.remove(id).catch(() => {});
    return { released: true, closed: closing };
  },

  async navigate({ runId, tabId, url, timeoutMs }) {
    leaseOf(tabId, runId);
    await load(tabId, url, timeoutMs);
    return { url: (await chrome.tabs.get(tabId)).url };
  },

  /** The page as seen from every frame; the caller merges the frames into one observation. */
  async observe({ runId, tabId, opts = {} }) {
    leaseOf(tabId, runId);
    const tab = await assertScriptable(tabId);
    const asDialog = () => ({ url: tab.url, title: tab.title, javascriptDialog: dialogs.get(tabId), okId: DIALOG_OK, cancelId: DIALOG_CANCEL });
    if (dialogs.has(tabId)) return asDialog();
    await installGuard(tabId);
    const target = { tabId, allFrames: true };
    const readFrames = async () => {
      await chrome.scripting.executeScript({ target, injectImmediately: true, files: ["enumerator.js"] });
      return chrome.scripting.executeScript({ target, injectImmediately: true, func: pageObserve, args: [opts] });
    };
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let found = [];
      try {
        found = await limited(unlessDialog(tabId, readFrames()), 15000);
      } catch (error) {
        lastError = error;
      }
      if (found === undefined) return asDialog();
      const frames = found.filter((f) => f.result).map((f) => ({ frameId: f.frameId, observation: f.result }));
      if (frames.some((f) => f.frameId === 0)) return { frames };
      await sleep(400);
    }
    throw lastError ?? fail("the page did not return a result");
  },

  async click({ runId, tabId, id, timeoutMs }) {
    const run = leaseOf(tabId, runId);
    if (id === DIALOG_OK || id === DIALOG_CANCEL) {
      await navigation(tabId, () => chrome.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", { accept: id === DIALOG_OK }), { timeoutMs, quietMs: 300 });
      return { ok: true };
    }
    let result;
    await navigation(
      tabId,
      async () => {
        result = await press(run, tabId, id);
      },
      { timeoutMs, quietMs: 300 },
    );
    return result;
  },

  async hover({ runId, tabId, id }) {
    const run = leaseOf(tabId, runId);
    if (await pointAt(run, tabId, id)) return { ok: true, input: "trusted" };
    const { frameId, local } = parseId(id);
    const result = await inFrame(tabId, frameId, pageHover, [local]);
    if (!result.ok) throw fail(result.error);
    return { ...result, input: "synthetic" };
  },

  async type({ runId, tabId, id, text, submit = false, timeoutMs }) {
    const run = leaseOf(tabId, runId);
    let result;
    await navigation(
      tabId,
      async () => {
        result = await fill(run, tabId, id, text, submit);
      },
      { timeoutMs, quietMs: submit ? 1000 : 100 },
    );
    if (!result?.ok) throw fail(result?.error ?? `could not type into ${id}`);
    return result;
  },

  async pressKey({ runId, tabId, key, timeoutMs }) {
    const run = leaseOf(tabId, runId);
    if (!PAGE_KEYS.includes(key)) throw fail(`unsupported key ${key}`);
    await navigation(
      tabId,
      async () => {
        const visible = await inFrame(tabId, 0, () => document.visibilityState === "visible");
        const sent = run.trusted && visible === true && (await realInput(run, tabId, () => asJev(tabId, () => realKey(tabId, key).then(() => true))));
        if (!sent) await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: pageKey, args: [key, KEYS[key].keyCode] });
      },
      { timeoutMs, quietMs: 500 },
    );
    return { ok: true };
  },

  async select({ runId, tabId, id, value }) {
    leaseOf(tabId, runId);
    const { frameId, local } = parseId(id);
    const result = await inFrame(tabId, frameId, pageSelect, [local, value]);
    if (!result?.ok) throw fail(result?.error ?? `could not select "${value}" in ${id}`);
    return result;
  },

  /** Put files (sent as base64) into a file input, or drop them on a drop zone. */
  async upload({ runId, tabId, id, files }) {
    leaseOf(tabId, runId);
    const { frameId, local } = parseId(id);
    const result = await inFrame(tabId, frameId, pageUpload, [local, files]);
    if (!result?.ok) throw fail(result?.error ?? `could not upload to ${id}`);
    return result;
  },

  async drag({ runId, tabId, id, targetId }) {
    const run = leaseOf(tabId, runId);
    const from = parseId(id);
    const to = parseId(targetId);
    if (from.frameId !== to.frameId) throw fail("drag and drop between two frames is not supported");
    const native = await inFrame(tabId, from.frameId, pageDrag, [from.local, to.local]);
    if (!native.ok) throw fail(native.error);
    if (!native.pointerOnly) return { ok: true, input: "synthetic" };
    const start = await pointAt(run, tabId, id);
    if (!start) throw fail("this element can only be dragged with real input, which is not available in this tab");
    const spot = await inFrame(tabId, to.frameId, pageCenter, [to.local]);
    const end = spot && (await toTopLevel(tabId, to.frameId, spot));
    if (!end) throw fail("the drop target is outside the visible page");
    await asJev(tabId, async () => {
      await mouse(tabId, "mousePressed", start, { button: "left", buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 12; i += 1) {
        await mouse(tabId, "mouseMoved", { x: start.x + ((end.x - start.x) * i) / 12, y: start.y + ((end.y - start.y) * i) / 12 }, { button: "left", buttons: 1 });
        await sleep(20);
      }
      await mouse(tabId, "mouseReleased", end, { button: "left", clickCount: 1 });
    });
    return { ok: true, input: "trusted" };
  },

  async scroll({ runId, tabId, direction, frameId = 0 }) {
    leaseOf(tabId, runId);
    return inFrame(tabId, frameId, pageScroll, [direction === "down"]);
  },

  /** Go back in history; in a tab without history that another tab opened, return to the opener. */
  async back({ runId, tabId, timeoutMs }) {
    const run = leaseOf(tabId, runId);
    const backButton = await registered(tabId, pageBackButton);
    if (backButton) {
      await navigation(tabId, () => press(run, tabId, backButton), { timeoutMs, quietMs: 300 });
      return { url: (await chrome.tabs.get(tabId)).url };
    }
    const length = await inFrame(tabId, 0, () => history.length);
    if (length > 1) {
      await navigation(tabId, () => chrome.tabs.goBack(tabId), { timeoutMs });
      return { url: (await chrome.tabs.get(tabId)).url };
    }
    if (run.tabs.length <= 1) throw fail("no previous page in history");
    await chrome.tabs.remove(tabId);
    await sleep(100);
    return { closed: tabId };
  },

  /** Open Business Central's Tell Me search and look for a page by name. */
  async tellMe({ runId, tabId, text }) {
    const run = leaseOf(tabId, runId);
    if (!run.trusted) throw fail("Tell Me needs real input, which is not available in this tab");
    if (!(await registered(tabId, pageTellMeField))) await asJev(tabId, () => realKey(tabId, "q"));
    const deadline = Date.now() + 8000;
    let field = null;
    while (!field && Date.now() < deadline) {
      await sleep(200);
      field = await registered(tabId, pageTellMeField);
    }
    if (!field) throw fail("the Tell Me search did not open");
    await appIdle(tabId, 5000);
    return fill(run, tabId, field, text, false);
  },

  /** Wait until the tab has loaded and no frame changes its DOM or shows a busy indicator. */
  async settle({ runId, tabId, settleMs = 400, timeoutMs = 15000 }) {
    leaseOf(tabId, runId);
    await sleep(150);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !dialogs.has(tabId)) {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status !== "complete") {
        await sleep(100);
        continue;
      }
      if (RESTRICTED.test(tab.url ?? "")) break;
      try {
        await limited(unlessDialog(tabId, chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func: pageQuiet, args: [settleMs, 5000] })), 7000);
        const waited = dialogs.has(tabId) ? 0 : await appIdle(tabId, Math.max(1000, deadline - Date.now()));
        if (waited > 250) await limited(unlessDialog(tabId, chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func: pageQuiet, args: [200, 1500] })), 3000);
        break;
      } catch (error) {
        if (error.code === "EJEV_TIMEOUT") break;
        await sleep(100);
      }
    }
    return { url: (await chrome.tabs.get(tabId)).url };
  },

  async historyLength({ runId, tabId }) {
    const run = leaseOf(tabId, runId);
    if (dialogs.has(tabId)) return 1;
    const length = await inFrame(tabId, 0, () => history.length);
    return run.tabs.length > 1 ? Math.max(2, length) : length;
  },

  /** PNG of the tab. Without the debugger Chrome can only capture the active tab of a window. */
  async screenshot({ runId, tabId }) {
    const run = leaseOf(tabId, runId);
    if (run.trusted && !dialogs.has(tabId)) {
      const shot = await debuggerCommand(tabId, "Page.captureScreenshot", { format: "png" }, 8000).catch(() => null);
      if (shot?.data) return { base64: shot.data };
    }
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active) throw fail("the tab is not the active tab of its window, so Chrome cannot capture it");
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    return { base64: dataUrl.slice(dataUrl.indexOf(",") + 1) };
  },
};

/**
 * The functions below are injected into the page. They run in the extension's isolated world, where
 * enumerator.js keeps the Map of listed elements (__jevElements). chrome.scripting serializes each
 * function without its closure, so none of them may use anything defined in this file.
 */

function pageObserve(opts) {
  return globalThis.jevEnumerate?.({ ...opts, rich: true }) ?? null;
}

function postLocation(nonce, x, y) {
  window.parent.postMessage({ __jevLocate: nonce, x, y }, "*");
}

/**
 * Bring an element into view and find a point on it that nothing covers. Business Central brings a
 * grid column that is scrolled away back when its editor gets the focus.
 */
async function pagePoint(id) {
  const el = globalThis.__jevElements?.get(id);
  if (!el?.isConnected) return { ok: false, error: `element ${id} is no longer on the page` };
  const within = (outer, inner) => {
    for (let n = inner; n; n = n.parentNode || n.host) if (n === outer) return true;
    return false;
  };
  const label = el.getAttribute("role") === "gridcell" ? [...el.querySelectorAll("*")].find((node) => [...node.childNodes].some((child) => child.nodeType === 3 && child.data.trim())) : null;
  const look = () => {
    const r = (label ?? el).getBoundingClientRect();
    const spots = [[0.5, 0.5], [0.2, 0.5], [0.8, 0.5], [0.5, 0.25], [0.5, 0.75]].map(([fx, fy]) => ({ x: r.left + r.width * fx, y: r.top + r.height * fy }));
    const free = spots.find((p) => {
      const hit = el.getRootNode().elementFromPoint(p.x, p.y);
      return hit && within(el, hit);
    });
    return { r, spots, free, outside: r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth };
  };
  let { spots, free, outside } = look();
  if (outside || !free) {
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    ({ spots, free } = look());
  }
  if (!free && /^(INPUT|TEXTAREA)$/.test(el.tagName) && el.closest("[role=grid],[role=treegrid]")) {
    el.focus({ preventScroll: true });
    let before = null;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 80));
      const now = look();
      ({ spots, free } = now);
      if (free && before && Math.abs(before.left - now.r.left) < 1 && Math.abs(before.width - now.r.width) < 1) break;
      before = now.r;
    }
  }
  globalThis.__jevPointer?.stop();
  const onMove = (event) => {
    if (event.isTrusted) pointer.landed = event.composedPath().includes(el) || within(el, el.getRootNode().elementFromPoint(event.clientX, event.clientY));
  };
  const pointer = { landed: false, stop: () => window.removeEventListener("mousemove", onMove, true) };
  window.addEventListener("mousemove", onMove, true);
  globalThis.__jevPointer = pointer;
  return { ok: true, ...(free ?? spots[0]), covered: !free, visible: document.visibilityState === "visible", native: el.tagName === "SELECT" || (el.tagName === "INPUT" && /^(file|color)$/.test(el.type)) };
}

/**
 * The cell to click so that the line of a Business Central cell becomes the current one: the cell
 * itself, or a visible plain cell of the same line when its column is scrolled away.
 */
function pageLineAnchor(id) {
  const line = globalThis.__jevLines?.get(id);
  if (!line) return { ok: true, anchor: null };
  const row = line.current();
  if (!row || line.text(row) !== line.label) return { ok: false, error: "the lines of the grid changed; look at the page again" };
  const editor = line.editorIn(row);
  if (editor) {
    globalThis.__jevElements.set(id, editor);
    return { ok: true, anchor: null };
  }
  row.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  const usable = (cell) => {
    if (!cell || cell.querySelector("a,button,input,[role=button],[role=checkbox]")) return false;
    const r = cell.getBoundingClientRect();
    if (r.width < 8) return false;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return Boolean(hit && cell.contains(hit) && cell.querySelector("[role=textbox]"));
  };
  const anchor = [row.children[line.index], ...row.children].find(usable);
  if (!anchor) return { ok: false, error: "no cell of this line can be clicked" };
  globalThis.__jevElements.set(`${id}:line`, anchor);
  return { ok: true, anchor: `${id}:line` };
}

async function pageLineOpened(id) {
  const line = globalThis.__jevLines.get(id);
  for (let i = 0; i < 50; i += 1) {
    const row = line.current();
    const editor = row && line.editorIn(row);
    if (editor) {
      if (line.label !== "blank row" && line.text(row) !== line.label) return { ok: false, error: "another line became the current one; look at the page again" };
      globalThis.__jevElements.set(id, editor);
      return { ok: true };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { ok: false, error: "this cell did not become editable" };
}

/** The Back arrow of the page on top in Business Central. */
function pageBackButton() {
  const visible = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const form = [...document.querySelectorAll("form.ms-nav-root-form")].filter(visible).pop();
  const names = /^(back|indietro|zur.ck|retour|page pr.c.dente|atr.s|terug|tilbage|tillbaka|tilbake|voltar)$/i;
  const button = form && [...form.querySelectorAll("button,[role=button]")].find((el) => visible(el) && names.test((el.title || el.getAttribute("aria-label") || "").trim()));
  if (!button) return null;
  globalThis.__jevElements ??= new Map();
  globalThis.__jevElements.set("back", button);
  return "back";
}

function pageTellMeField() {
  const field = [...document.querySelectorAll("form.ms-nav-pagesearch input")].find((el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  if (!field) return null;
  globalThis.__jevElements ??= new Map();
  globalThis.__jevElements.set("tellme", field);
  return "tellme";
}

/** Runs in the page's own world, where Business Central keeps its client API (BC and DN). */
async function pageAppIdle(capMs) {
  const instance = (w) => {
    try {
      return (w?.DN ?? w?.BC)?.ExecutionContext?.Instance ?? null;
    } catch {
      return null;
    }
  };
  const clientFrame = () => document.querySelector("iframe.designer-client-frame");
  const isClient = () => Boolean(window.BC?.ExecutionContext || window.DN?.ExecutionContext || clientFrame());
  if (!isClient()) return 0;
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  let idle = 0;
  while (elapsed() < capMs) {
    const inner = instance(clientFrame()?.contentWindow);
    const loading = !window.DN && !inner && elapsed() < 10000;
    const contexts = [instance(window), inner].filter(Boolean);
    idle = !loading && contexts.every((context) => context.IsIdle()) ? idle + 1 : 0;
    if (idle >= 2) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return Math.round(elapsed());
}

function pagePointerLanded() {
  const pointer = globalThis.__jevPointer;
  pointer?.stop();
  return Boolean(pointer?.landed);
}

function pageCenter(id) {
  const r = globalThis.__jevElements.get(id).getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  return x >= 0 && y >= 0 && x < innerWidth && y < innerHeight ? { x, y } : null;
}

function pageClick(id) {
  const el = globalThis.__jevElements?.get(id);
  if (!el?.isConnected) return { ok: false, error: `element ${id} is no longer on the page` };
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const hit = el.getRootNode().elementFromPoint(x, y);
  const target = hit && el.contains(hit) ? hit : el;
  const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window, button: 0 };
  const pointer = { ...init, pointerType: "mouse", isPrimary: true };
  target.dispatchEvent(new PointerEvent("pointerover", pointer));
  target.dispatchEvent(new MouseEvent("mouseover", init));
  target.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, buttons: 1 }));
  target.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
  el.focus?.({ preventScroll: true });
  target.dispatchEvent(new PointerEvent("pointerup", pointer));
  target.dispatchEvent(new MouseEvent("mouseup", init));
  if (typeof target.click === "function") target.click();
  else target.dispatchEvent(new MouseEvent("click", init));
  return { ok: true };
}

function pageHover(id) {
  const el = globalThis.__jevElements?.get(id);
  if (!el?.isConnected) return { ok: false, error: `element ${id} is no longer on the page` };
  const r = el.getBoundingClientRect();
  const init = { composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, view: window };
  el.dispatchEvent(new PointerEvent("pointerover", { ...init, bubbles: true }));
  el.dispatchEvent(new MouseEvent("mouseover", { ...init, bubbles: true }));
  el.dispatchEvent(new MouseEvent("mousemove", { ...init, bubbles: true }));
  for (let node = el; node instanceof Element; node = node.parentElement) {
    node.dispatchEvent(new PointerEvent("pointerenter", init));
    node.dispatchEvent(new MouseEvent("mouseenter", init));
  }
  return { ok: true };
}

/**
 * Focus the field to type into and select its content. When the click replaced the element (grids
 * swap a cell for an editor), the editor that now has the focus is used.
 */
function pageFocus(id) {
  const editable = (node) => node && (node.isContentEditable || ((node.tagName === "INPUT" || node.tagName === "TEXTAREA") && !node.readOnly && !node.disabled));
  let el = globalThis.__jevElements?.get(id);
  if (!el?.isConnected || !editable(el)) {
    el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    if (!editable(el)) return { ok: false, error: `element ${id} is no longer an editable field` };
  }
  el.focus({ preventScroll: true });
  if (typeof el.select === "function") el.select();
  else document.execCommand("selectAll", false, null);
  globalThis.__jevField = el;
  return {
    ok: true,
    visible: document.visibilityState === "visible",
    picker: el.tagName === "INPUT" && /^(date|time|month|week|datetime-local|color|range)$/.test(el.type),
    commits:
      el.tagName === "INPUT" &&
      !/^search/.test(el.type) &&
      el.getAttribute("role") !== "searchbox" &&
      !el.closest(".ms-nav-pagesearch") &&
      Boolean(el.closest("[role=grid],[role=treegrid],form.ms-nav-root-form")),
  };
}

function pageFieldFilled() {
  const el = globalThis.__jevField;
  if (!el?.isConnected) return true;
  return Boolean(el.isContentEditable ? el.innerText.trim() : el.value);
}

function pageLeaveField() {
  if (document.activeElement && !/^(BODY|IFRAME)$/.test(document.activeElement.tagName)) document.activeElement.blur();
}

function pageLeaveQuietly() {
  window.addEventListener("beforeunload", (event) => event.stopImmediatePropagation(), { capture: true });
}

async function pageFieldStillFocused() {
  await new Promise((resolve) => setTimeout(resolve, 150));
  const el = globalThis.__jevField;
  return Boolean(el?.isConnected && el.getRootNode().activeElement === el);
}

/** Set the focused field with synthetic events. */
/**
 * Type without real input. With `leave` the focus moves to a neighbouring field, because Business
 * Central sends a value only once another field has the focus.
 */
function pageType(text, submit, leave) {
  const el = globalThis.__jevField;
  if (!el?.isConnected) return { ok: false, error: "the field is no longer on the page" };
  if (el.isContentEditable) {
    document.execCommand("selectAll", false, null);
    document.execCommand("insertText", false, text);
  } else {
    el.value = text;
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  if (leave) {
    const fields = [...(el.closest("form") ?? document).querySelectorAll("input:not([type=checkbox]):not([type=radio]):not([type=hidden]), textarea")].filter((field) => field === el || (!field.disabled && !field.readOnly && field.getClientRects().length));
    const at = fields.indexOf(el);
    const next = fields[at + 1] ?? fields[at - 1];
    el.blur();
    next?.focus({ preventScroll: true });
  } else if (submit) {
    const key = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    const notHandled = el.dispatchEvent(new KeyboardEvent("keydown", key));
    el.dispatchEvent(new KeyboardEvent("keypress", key));
    el.dispatchEvent(new KeyboardEvent("keyup", key));
    if (notHandled && el.form && el.tagName !== "TEXTAREA") el.form.requestSubmit();
  }
  return { ok: true, focused: true };
}

function pageKey(key, keyCode) {
  const el = document.activeElement;
  if (!el || el === document.body || el.tagName === "IFRAME") return;
  const init = { key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true };
  el.dispatchEvent(new KeyboardEvent("keydown", init));
  el.dispatchEvent(new KeyboardEvent("keyup", init));
}

function pageSelect(id, value) {
  const el = globalThis.__jevElements?.get(id);
  if (!el?.isConnected) return { ok: false, error: `element ${id} is no longer on the page` };
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: el.value === value };
}

function pageUpload(id, files) {
  const el = globalThis.__jevElements?.get(id);
  if (!el?.isConnected) return { ok: false, error: `element ${id} is no longer on the page` };
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(new File([Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0))], file.name, { type: file.type }));
  if (el.tagName === "INPUT" && el.type === "file") {
    el.files = transfer.files;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true };
  }
  for (const type of ["dragenter", "dragover", "drop"]) el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer }));
  return { ok: true };
}

/** HTML5 drag and drop. Elements dragged by pointer libraries report `pointerOnly` instead. */
function pageDrag(id, targetId) {
  const source = globalThis.__jevElements?.get(id);
  const target = globalThis.__jevElements?.get(targetId);
  if (!source?.isConnected || !target?.isConnected) return { ok: false, error: "the dragged element or its target is no longer on the page" };
  if (!source.draggable) return { ok: true, pointerOnly: true };
  const dataTransfer = new DataTransfer();
  const send = (node, type) => {
    const r = node.getBoundingClientRect();
    node.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
  };
  send(source, "dragstart");
  send(target, "dragenter");
  send(target, "dragover");
  send(target, "drop");
  send(source, "dragend");
  return { ok: true };
}

function pageScroll(down) {
  const scroller = globalThis.__jevScroller?.isConnected ? globalThis.__jevScroller : document.scrollingElement;
  scroller.scrollBy({ top: (down ? 1 : -1) * Math.round(Math.min(scroller.clientHeight, innerHeight) * 0.8), behavior: "instant" });
  return { y: Math.round(scroller.scrollTop) };
}

function pageQuiet(quietMs, capMs) {
  return new Promise((resolve) => {
    const start = performance.now();
    let last = start;
    const observer = new MutationObserver(() => {
      last = performance.now();
    });
    observer.observe(document, { childList: true, subtree: true, characterData: true });
    const busy = () => [...document.querySelectorAll("[aria-busy=true],[role=progressbar]:not([aria-valuenow])")].some((el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
    const timer = setInterval(() => {
      const now = performance.now();
      if ((now - last < quietMs || busy()) && now - start < capMs) return;
      clearInterval(timer);
      observer.disconnect();
      resolve(true);
    }, 50);
  });
}

function expectInput(on) {
  if (window.__jevGuard) window.__jevGuard.expecting = on;
}

/** Overlay (top frame), takeover detection and frame location (every frame) for a leased tab. */
function guard(runId) {
  if (window.__jevGuard?.runId === runId) return;
  window.__jevGuard?.remove();
  let host = null;
  if (window === window.top) {
    host = document.createElement("div");
    host.setAttribute("data-jev-overlay", "");
    host.style.cssText = "position:fixed;top:10px;right:10px;z-index:2147483647;pointer-events:none;";
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `
    <style>
      .pill{pointer-events:auto;display:flex;align-items:center;gap:8px;font:600 12px/1 system-ui,sans-serif;
        color:#fff;background:#1b5e20;border-radius:999px;padding:6px 6px 6px 12px;box-shadow:0 2px 8px rgba(0,0,0,.3)}
      .dot{width:8px;height:8px;border-radius:50%;background:#69f0ae;animation:p 1.2s infinite}
      @keyframes p{50%{opacity:.3}}
      button{font:600 12px system-ui,sans-serif;border:0;border-radius:999px;padding:4px 10px;background:#fff;color:#1b5e20;cursor:pointer}
    </style>
    <div class="pill"><span class="dot"></span><span>Jev is driving this tab</span><button type="button">Stop</button></div>`;
    root.querySelector("button").addEventListener("click", (event) => {
      event.stopPropagation();
      chrome.runtime.sendMessage({ type: "jev-stop", runId });
    });
  }
  const onInput = (event) => {
    if (!event.isTrusted || state.expecting) return;
    if (host && event.composedPath().includes(host)) return;
    chrome.runtime.sendMessage({ type: "jev-takeover", runId, kind: event.type });
  };
  const frameElements = (root) => [...root.querySelectorAll("*")].flatMap((el) => [...(/^I?FRAME$/.test(el.tagName) ? [el] : []), ...(el.shadowRoot ? frameElements(el.shadowRoot) : [])]);
  const onLocate = (event) => {
    if (!event.data?.__jevLocate) return;
    const frame = frameElements(document).find((el) => el.contentWindow === event.source);
    if (!frame) return;
    const r = frame.getBoundingClientRect();
    const x = event.data.x + r.left + frame.clientLeft;
    const y = event.data.y + r.top + frame.clientTop;
    if (window === window.top) chrome.runtime.sendMessage({ type: "jev-located", nonce: event.data.__jevLocate, x, y });
    else window.parent.postMessage({ __jevLocate: event.data.__jevLocate, x, y }, "*");
  };
  const state = {
    runId,
    expecting: false,
    remove() {
      window.removeEventListener("pointerdown", onInput, true);
      window.removeEventListener("keydown", onInput, true);
      window.removeEventListener("message", onLocate, true);
      host?.remove();
      delete window.__jevGuard;
    },
  };
  window.addEventListener("pointerdown", onInput, true);
  window.addEventListener("keydown", onInput, true);
  window.addEventListener("message", onLocate, true);
  if (host) (document.body ?? document.documentElement).appendChild(host);
  window.__jevGuard = state;
}

function removeGuard() {
  window.__jevGuard?.remove();
}
