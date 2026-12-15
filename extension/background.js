// Jev Bridge: service worker.
//
// It connects out to the jev-browser bridge on 127.0.0.1 and executes the commands of the
// "extension" backend in tabs that jev-browser has leased. It never uses chrome.debugger, so it
// does not compete with Claude in Chrome (which drives tabs over the DevTools protocol):
// both extensions can be installed and work on the same tab at different times.
//
// Lease rules:
//   - jev-browser must claim a tab before acting on it; every command names the run that holds it.
//   - A leased tab shows an overlay ("Jev is driving this tab", Stop) and a JEV badge.
//   - Any real input in the tab (a person, or Claude in Chrome's DevTools-dispatched input, both
//     arrive as trusted events) ends the lease at once: Jev stops and the run reports `aborted`.
//   - Closing the tab, pressing Stop, or losing the bridge also ends the lease.

const PROTOCOL = 1;
const DEFAULTS = { port: 47615, token: "" };
const GROUP_TITLE = "Jev";
const RESTRICTED = /^(chrome|edge|brave|about|devtools|chrome-extension|view-source):|^https:\/\/chromewebstore\.google\.com\/|^https:\/\/chrome\.google\.com\/webstore/;

let ws = null;
let status = "offline"; // offline | unpaired | connected | rejected
let generation = 0; // bumped when the settings change, so a connect that read old settings gives up
let connecting = null; // the connect() in progress: concurrent triggers share it instead of opening a second socket
let reconnectTimer = null;
let pingTimer = null;
const leases = new Map(); // tabId -> { runId, createdByJev, startedAt }

// ---------------------------------------------------------------- connection

async function settings() {
  const stored = await chrome.storage.local.get(["port", "token"]);
  return { ...DEFAULTS, ...stored };
}

async function setStatus(status, detail = "") {
  await chrome.storage.session.set({ status, detail, statusAt: Date.now() }).catch(() => {});
  const badge = { connected: ["", "#2e7d32"], offline: ["off", "#757575"], unpaired: ["key", "#b26a00"], rejected: ["!", "#c62828"] }[status] ?? ["", "#757575"];
  await chrome.action.setBadgeText({ text: badge[0] }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ color: badge[1] }).catch(() => {});
}

function scheduleReconnect(ms = 2000) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, ms);
}

function connect() {
  // onStartup, onInstalled, the alarm, a settings change and the top-level call can all fire
  // together; without this guard each would pass the readyState check while awaiting settings()
  // and open its own socket, and the bridge would drop the older one mid-command.
  connecting ??= openSocket().finally(() => {
    connecting = null;
  });
  return connecting;
}

async function openSocket() {
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  const gen = generation;
  const { port, token } = await settings();
  if (gen !== generation) return;
  if (!token) {
    await setStatus("unpaired", "Paste the token from `jev-browser bridge-token` in the options.");
    return;
  }
  let socket;
  try {
    socket = new WebSocket(`ws://127.0.0.1:${port}/jev-bridge`);
  } catch {
    scheduleReconnect(5000);
    return;
  }
  ws = socket;
  socket.onopen = () => {
    socket.send(JSON.stringify({ type: "hello", protocol: PROTOCOL, token, version: chrome.runtime.getManifest().version, userAgent: navigator.userAgent }));
  };
  socket.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    onMessage(socket, message);
  };
  socket.onclose = () => {
    // A lease belongs to the bridge session that took it: once that socket is gone its run can
    // never release it, so end it here.
    releaseAll("the jev-browser bridge disconnected", socket);
    if (ws !== socket) return;
    ws = null;
    clearInterval(pingTimer);
    if (status !== "rejected") {
      status = "offline";
      setStatus("offline", `No jev-browser process is listening on port ${port}.`);
    }
    scheduleReconnect(status === "rejected" ? 30000 : 3000);
  };
  socket.onerror = () => {};
}

function send(message) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

async function onMessage(socket, message) {
  if (message.type === "welcome") {
    status = "connected";
    await setStatus("connected");
    clearInterval(pingTimer);
    // An open WebSocket with traffic at least every 30 s keeps the service worker alive (Chrome 116+).
    pingTimer = setInterval(() => send({ type: "ping" }), 20000);
    return;
  }
  if (message.type === "rejected") {
    status = "rejected";
    await setStatus("rejected", message.reason === "bad-token" ? "The pairing token does not match `jev-browser bridge-token`." : String(message.reason));
    return;
  }
  if (message.type !== "call") return;
  const handler = COMMANDS[message.cmd];
  try {
    if (!handler) throw new Error(`unknown command ${message.cmd}`);
    const result = await handler(message.args ?? {}, socket);
    send({ type: "result", id: message.id, ok: true, result });
  } catch (error) {
    send({ type: "result", id: message.id, ok: false, error: error.message, code: error.code ?? null });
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
  if (area === "local" && (changes.port || changes.token)) {
    status = "offline";
    generation += 1;
    const old = ws;
    ws = null;
    old?.close();
    connecting = null;
    connect();
  }
});
connect();

// ---------------------------------------------------------------- leases

function fail(message, code = "EJEV_COMMAND") {
  return Object.assign(new Error(message), { code });
}

function leaseOf(tabId, runId) {
  const lease = leases.get(tabId);
  if (!lease) throw fail(`tab ${tabId} is not leased to Jev (the lease ended: stopped, taken over, or closed)`, "EJEV_ABORTED");
  if (lease.runId !== runId) throw fail(`tab ${tabId} is leased to another run (${lease.runId})`, "EJEV_LEASE_CONFLICT");
  return lease;
}

async function endLease(tabId, reason, { notify = true } = {}) {
  const lease = leases.get(tabId);
  if (!lease) return;
  leases.delete(tabId);
  await chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId }, func: removeGuard }).catch(() => {});
  if (notify) send({ type: "event", event: "abort", tabId, runId: lease.runId, reason });
}

function releaseAll(reason, socket) {
  for (const [tabId, lease] of [...leases.entries()]) if (lease.socket === socket) endLease(tabId, reason, { notify: false });
}

async function installGuard(tabId) {
  const lease = leases.get(tabId);
  if (!lease) return;
  await chrome.scripting.executeScript({ target: { tabId }, func: guard, args: [lease.runId] }).catch(() => {});
  await chrome.action.setBadgeText({ tabId, text: "JEV" }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ tabId, color: "#2e7d32" }).catch(() => {});
}

chrome.runtime.onMessage.addListener((message, sender) => {
  const tabId = sender.tab?.id;
  if (tabId === undefined) return;
  const lease = leases.get(tabId);
  if (!lease || lease.runId !== message.runId) return;
  if (message.type === "jev-stop") endLease(tabId, "stopped by the user (Stop button)");
  if (message.type === "jev-takeover") endLease(tabId, `someone else used the tab (${message.kind}); Jev stepped back`);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (leases.has(tabId)) endLease(tabId, "the tab was closed");
});

// Every navigation wipes the page's scripts: put the overlay back once the new page is ready.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "complete" && leases.has(tabId)) installGuard(tabId);
});

async function jevGroup(windowId) {
  const groups = await chrome.tabGroups.query({ windowId, title: GROUP_TITLE });
  return groups[0]?.id ?? null;
}

// ---------------------------------------------------------------- navigation helpers

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
          chrome.tabs.get(tabId).then((tab) => {
            if (tab.status === "complete") finish();
          }, () => finish());
        }
        // No navigation started within quietMs: same-document change (SPA) or nothing happened.
        quiet = setTimeout(() => {
          if (!sawLoading) finish();
        }, quietMs);
      })
      .catch((error) => finish(error));
  });
}

async function inPage(tabId, func, args = []) {
  const tab = await chrome.tabs.get(tabId);
  if (RESTRICTED.test(tab.url ?? "")) throw fail(`Chrome does not let extensions script ${tab.url}`, "EJEV_RESTRICTED");
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  if (!frame) throw fail("the page did not return a result");
  return frame.result;
}

// ---------------------------------------------------------------- commands

const COMMANDS = {
  async info() {
    return { version: chrome.runtime.getManifest().version, leases: [...leases.entries()].map(([tabId, { runId, createdByJev, startedAt }]) => ({ tabId, runId, createdByJev, startedAt })) };
  },

  /** Lease an existing tab (e.g. the one Claude in Chrome is using) or open a new one in the Jev group. */
  async claimTab({ runId, tabId, url, active = true }, socket) {
    if (!runId) throw fail("claimTab needs a runId");
    let tab;
    let createdByJev = false;
    if (tabId !== undefined && tabId !== null) {
      tab = await chrome.tabs.get(Number(tabId)).catch(() => null);
      if (!tab) throw fail(`no tab with id ${tabId}`);
      const held = leases.get(tab.id);
      if (held && held.runId !== runId) throw fail(`tab ${tab.id} is already leased to run ${held.runId}`, "EJEV_LEASE_CONFLICT");
    } else {
      if (!url) throw fail("a new tab needs a start URL");
      tab = await chrome.tabs.create({ url: "about:blank", active });
      createdByJev = true;
      const groupId = await jevGroup(tab.windowId);
      const newGroup = await chrome.tabs.group({ tabIds: [tab.id], ...(groupId !== null ? { groupId } : {}) });
      if (groupId === null) await chrome.tabGroups.update(newGroup, { title: GROUP_TITLE, color: "green" });
    }
    leases.set(tab.id, { runId, createdByJev, startedAt: Date.now(), socket });
    if (url && url !== tab.url) await navigation(tab.id, () => chrome.tabs.update(tab.id, { url }), { timeoutMs: 20000 });
    await installGuard(tab.id);
    const fresh = await chrome.tabs.get(tab.id);
    return { tabId: fresh.id, windowId: fresh.windowId, url: fresh.url, title: fresh.title, createdByJev };
  },

  /** End the lease. A tab Jev opened is closed unless `keep`; a borrowed tab is always left open. */
  async releaseTab({ runId, tabId, keep = true }) {
    const lease = leases.get(tabId);
    if (!lease || lease.runId !== runId) return { released: false };
    await endLease(tabId, "released", { notify: false });
    if (lease.createdByJev && !keep) await chrome.tabs.remove(tabId).catch(() => {});
    return { released: true, closed: lease.createdByJev && !keep };
  },

  async navigate({ runId, tabId, url, timeoutMs }) {
    leaseOf(tabId, runId);
    await navigation(tabId, () => chrome.tabs.update(tabId, { url }), { timeoutMs });
    return { url: (await chrome.tabs.get(tabId)).url };
  },

  async observe({ runId, tabId, opts = {} }) {
    leaseOf(tabId, runId);
    const tab = await chrome.tabs.get(tabId);
    if (RESTRICTED.test(tab.url ?? "")) throw fail(`Chrome does not let extensions script ${tab.url}`, "EJEV_RESTRICTED");
    await chrome.scripting.executeScript({ target: { tabId }, files: ["enumerator.js"] });
    return inPage(tabId, (o) => globalThis.jevEnumerate(o), [opts]);
  },

  async click({ runId, tabId, id, timeoutMs }) {
    leaseOf(tabId, runId);
    let result;
    await navigation(tabId, async () => {
      result = await inPage(tabId, pageClick, [id]);
    }, { timeoutMs, quietMs: 300 });
    if (!result?.ok) throw fail(result?.error ?? `could not click ${id}`);
    return result;
  },

  async type({ runId, tabId, id, text, submit = false, timeoutMs }) {
    leaseOf(tabId, runId);
    let result;
    await navigation(tabId, async () => {
      result = await inPage(tabId, pageType, [id, text, submit]);
    }, { timeoutMs, quietMs: submit ? 1000 : 0 });
    if (!result?.ok) throw fail(result?.error ?? `could not type into ${id}`);
    return result;
  },

  async select({ runId, tabId, id, value }) {
    leaseOf(tabId, runId);
    const result = await inPage(tabId, pageSelect, [id, value]);
    if (!result?.ok) throw fail(result?.error ?? `could not select "${value}" in ${id}`);
    return result;
  },

  async scroll({ runId, tabId, direction }) {
    leaseOf(tabId, runId);
    return inPage(tabId, (down) => {
      window.scrollBy(0, (down ? 1 : -1) * Math.round(window.innerHeight * 0.8));
      return { y: Math.round(window.scrollY) };
    }, [direction === "down"]);
  },

  async back({ runId, tabId, timeoutMs }) {
    leaseOf(tabId, runId);
    const length = await inPage(tabId, () => history.length);
    if (length <= 1) throw fail("no previous page in history");
    await navigation(tabId, () => chrome.tabs.goBack(tabId), { timeoutMs });
    return { url: (await chrome.tabs.get(tabId)).url };
  },

  async settle({ runId, tabId, settleMs = 400, timeoutMs = 15000 }) {
    leaseOf(tabId, runId);
    await sleep(150);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete") break;
      await sleep(100);
    }
    await sleep(settleMs);
    return { url: (await chrome.tabs.get(tabId)).url };
  },

  async historyLength({ runId, tabId }) {
    leaseOf(tabId, runId);
    return inPage(tabId, () => history.length);
  },

  /** PNG of the visible tab. Chrome can only capture the active tab of a window. */
  async screenshot({ runId, tabId }) {
    leaseOf(tabId, runId);
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active) throw fail("the tab is not the active tab of its window, so Chrome cannot capture it");
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    return { base64: dataUrl.slice(dataUrl.indexOf(",") + 1) };
  },
};

// ---------------------------------------------------------------- functions injected into the page
// These run in the extension's isolated world: the page cannot see or tamper with them, but they
// share the DOM (and the data-jev-id tags the enumerator writes).

// chrome.scripting serializes each function on its own, without its closure, so each one
// repeats the [data-jev-id] lookup instead of sharing a helper.

function pageClick(id) {
  const el = document.querySelector(`[data-jev-id="${CSS.escape(String(id))}"]`);
  if (!el) return { ok: false, error: `element ${id} is no longer on the page` };
  el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const atPoint = document.elementFromPoint(x, y);
  const target = atPoint && (atPoint === el || el.contains(atPoint)) ? atPoint : el;
  const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window, button: 0 };
  target.dispatchEvent(new PointerEvent("pointerover", init));
  target.dispatchEvent(new MouseEvent("mouseover", init));
  target.dispatchEvent(new PointerEvent("pointerdown", { ...init, buttons: 1, pointerType: "mouse", isPrimary: true }));
  target.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
  if (typeof el.focus === "function") el.focus({ preventScroll: true });
  target.dispatchEvent(new PointerEvent("pointerup", { ...init, pointerType: "mouse", isPrimary: true }));
  target.dispatchEvent(new MouseEvent("mouseup", init));
  target.click(); // fires click and runs the activation behaviour (links, checkboxes, submit buttons)
  return { ok: true, obscured: target !== el && !el.contains(target) };
}

function pageType(id, text, submit) {
  const el = document.querySelector(`[data-jev-id="${CSS.escape(String(id))}"]`);
  if (!el) return { ok: false, error: `element ${id} is no longer on the page` };
  el.scrollIntoView({ block: "center", inline: "center" });
  el.focus();
  if (el.isContentEditable) {
    document.execCommand("selectAll", false, null);
    document.execCommand("insertText", false, text);
  } else {
    if (typeof el.select === "function") el.select();
    // Frameworks that track the value (React) notice the change because the DOM value differs
    // from what they last saw when the input event arrives.
    el.value = text;
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  if (submit) {
    const key = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    const notHandled = el.dispatchEvent(new KeyboardEvent("keydown", key));
    el.dispatchEvent(new KeyboardEvent("keypress", key));
    el.dispatchEvent(new KeyboardEvent("keyup", key));
    // Synthetic key events do not submit forms; do what the browser would have done.
    if (notHandled && el.form && el.tagName !== "TEXTAREA") {
      if (typeof el.form.requestSubmit === "function") el.form.requestSubmit();
      else el.form.submit();
    }
  }
  const focused = document.activeElement === el || el.contains(document.activeElement);
  return { ok: true, focused };
}

function pageSelect(id, value) {
  const el = document.querySelector(`[data-jev-id="${CSS.escape(String(id))}"]`);
  if (!el) return { ok: false, error: `element ${id} is no longer on the page` };
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: el.value === value };
}

/** Overlay + takeover detection for a leased tab. */
function guard(runId) {
  if (window.__jevGuard?.runId === runId) return;
  window.__jevGuard?.remove();
  const host = document.createElement("div");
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
  // Trusted input that is not on the overlay means a person (or another automation using the
  // DevTools protocol, such as Claude in Chrome) is acting on this tab: Jev steps back.
  const onInput = (event) => {
    if (!event.isTrusted) return;
    if (event.composedPath().includes(host)) return;
    chrome.runtime.sendMessage({ type: "jev-takeover", runId, kind: event.type });
  };
  window.addEventListener("pointerdown", onInput, true);
  window.addEventListener("keydown", onInput, true);
  (document.body ?? document.documentElement).appendChild(host);
  window.__jevGuard = {
    runId,
    remove() {
      window.removeEventListener("pointerdown", onInput, true);
      window.removeEventListener("keydown", onInput, true);
      host.remove();
      delete window.__jevGuard;
    },
  };
}

function removeGuard() {
  window.__jevGuard?.remove();
}
