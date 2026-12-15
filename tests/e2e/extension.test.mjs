// The extension backend end to end: a real Chrome with extension/ loaded unpacked, the real bridge,
// the shared scenarios, plus the lease rules (borrowed tab handed back, takeover, Stop button).
// Needs a Chrome that honours --load-extension (Chromium or Chrome for Testing; branded Chrome 137+
// ignores the flag, so the suite skips there).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import net from "node:net";
import path from "node:path";
import { createContext, hasChrome, ROOT, TEST_MODE } from "../helpers/env.mjs";
import { scenarios, runScenario, observeAndDryRun } from "./scenarios.mjs";
import { CdpConnection, launchChrome } from "../../skills/jev-browser/lib/backends/chrome.mjs";
import { closeAllBridges, ensureBridgeToken, getBridge } from "../../skills/jev-browser/lib/bridge.mjs";
import { executeJob } from "../../skills/jev-browser/lib/runner.mjs";

const backend = "extension";
const EXTENSION_DIR = path.join(ROOT, "extension");
// An unpacked extension's id is derived from its absolute path (first 128 bits of SHA-256, a–p).
const EXTENSION_ID = [...createHash("sha256").update(EXTENSION_DIR).digest("hex").slice(0, 32)].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join("");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ctx;
let chrome;
let cdp;
let bridge;
let connections = 0;
let skipReason = (await hasChrome()) ? false : "Chrome not installed";

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Evaluate in the extension's service worker (where chrome.* APIs live). */
async function inExtension(expression) {
  const { targetInfos } = await cdp.send("Target.getTargets");
  const sw = targetInfos.find((t) => t.type === "service_worker" && t.url === `chrome-extension://${EXTENSION_ID}/background.js`);
  if (!sw) throw new Error("extension service worker not found");
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: sw.targetId, flatten: true });
  try {
    const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? "evaluate failed");
    return result.value;
  } finally {
    await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

/** Open a tab the way Claude in Chrome would (outside Jev), return its chrome.tabs id and CDP session. */
async function foreignTab(url) {
  const { targetId } = await cdp.send("Target.createTarget", { url });
  await sleep(500);
  const tabId = await inExtension(`chrome.tabs.query({}).then((tabs) => tabs.find((t) => t.url === ${JSON.stringify(url)})?.id)`);
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  return { tabId, targetId, sessionId };
}

/** A trusted click, dispatched over the DevTools protocol like Claude in Chrome does. */
async function cdpClick(sessionId, x, y) {
  for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, sessionId);
}

async function waitForLease() {
  for (let i = 0; i < 100; i += 1) {
    const info = await bridge.call("info");
    if (info.leases.length) return info.leases[0];
    await sleep(50);
  }
  throw new Error("no lease appeared");
}

before(async () => {
  if (skipReason) return;
  ctx = await createContext({ backend, headless: true });
  const port = await freePort();
  ctx.config.backend = backend;
  ctx.config.extension = { ...ctx.config.extension, port, tokenFile: path.join(ctx.home, "bridge-token"), keepOnSuccess: false, keepOnFailure: false, connectTimeoutMs: 20_000 };
  const token = await ensureBridgeToken(ctx.config.extension.tokenFile);
  bridge = await getBridge({ port, tokenFile: ctx.config.extension.tokenFile });
  bridge.on("connected", () => (connections += 1));
  chrome = await launchChrome({ userDataDir: path.join(ctx.home, "chrome-ext-profile"), headless: true, extraArgs: [`--load-extension=${EXTENSION_DIR}`, `--disable-extensions-except=${EXTENSION_DIR}`] });
  const version = await (await fetch(`${chrome.cdpUrl}/json/version`)).json();
  cdp = new CdpConnection(version.webSocketDebuggerUrl);
  await cdp.connect();
  let paired = false;
  for (let i = 0; i < 50 && !paired; i += 1) {
    try {
      await inExtension(`chrome.storage.local.set({ port: ${port}, token: ${JSON.stringify(token)} }).then(() => true)`);
      paired = true;
    } catch (error) {
      if (process.env.JEV_DEBUG) console.error(error.message);
      await sleep(200);
    }
  }
  if (!paired) {
    skipReason = "this Chrome did not load the unpacked extension (branded Chrome 137+ ignores --load-extension)";
    return;
  }
  await bridge.waitForExtension(15_000);
  await sleep(1500); // let every connect trigger (install, startup, settings change) fire
});

test(`${backend}: pairing opens exactly one bridge connection`, async (t) => {
  if (skipReason) return t.skip(skipReason);
  assert.equal(connections, 1, "concurrent connect triggers opened more than one socket");
});

after(async () => {
  cdp?.close();
  chrome?.process.kill();
  await closeAllBridges();
  await ctx?.close();
});

test(`${backend} (headless, ${TEST_MODE} Jev): observe + dry-run see the page structure`, async (t) => {
  if (skipReason) return t.skip(skipReason);
  await observeAndDryRun({ ctx, backend });
});

for (const scenario of scenarios(backend)) {
  test(`${backend} (headless, ${TEST_MODE} Jev): ${scenario.name}`, async (t) => {
    if (skipReason) return t.skip(skipReason);
    const result = await runScenario({ ctx, backend, scenario });
    await scenario.check(result, ctx);
  });
}

test(`${backend}: works in a borrowed tab and hands it back open`, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const tab = await foreignTab(ctx.url("/"));
  const result = await executeJob({ config: { ...ctx.config, maxSteps: 6 }, job: { mode: "run", goal: "Open the pricing page", tabId: tab.tabId }, log: () => {} });
  assert.equal(result.status, "success", JSON.stringify(result));
  assert.equal(result.resume.tabId, tab.tabId);
  assert.equal(result.resume.borrowedTab, true);
  const stillThere = await inExtension(`chrome.tabs.get(${tab.tabId}).then((t) => t.url)`);
  assert.equal(stillThere, ctx.url("/pricing"));
  assert.equal((await bridge.call("info")).leases.some((l) => l.tabId === tab.tabId), false, "the borrowed tab is no longer leased");
  await cdp.send("Target.closeTarget", { targetId: tab.targetId });
});

test(`${backend}: trusted input from another automation (CDP, like Claude in Chrome) makes Jev step back`, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const tab = await foreignTab(ctx.url("/"));
  const run = executeJob({ config: { ...ctx.config, maxSteps: 10, settleMs: 600 }, job: { mode: "run", goal: "Purchase a spaceship with cryptocurrency", tabId: tab.tabId }, log: () => {} });
  await waitForLease();
  await sleep(300);
  await cdpClick(tab.sessionId, 200, 300);
  const result = await run;
  assert.equal(result.status, "aborted", JSON.stringify(result));
  assert.match(result.reason, /someone else used the tab/);
  await cdp.send("Target.closeTarget", { targetId: tab.targetId });
});

test(`${backend}: the Stop button on the overlay ends the run`, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const tab = await foreignTab(ctx.url("/"));
  const run = executeJob({ config: { ...ctx.config, maxSteps: 10, settleMs: 600 }, job: { mode: "run", goal: "Purchase a spaceship with cryptocurrency", tabId: tab.tabId }, log: () => {} });
  await waitForLease();
  await sleep(300);
  const { result: metrics } = await cdp.send("Runtime.evaluate", { expression: "({ w: innerWidth })", returnByValue: true }, tab.sessionId);
  await cdpClick(tab.sessionId, metrics.value.w - 40, 23); // the pill sits 10px from the top-right corner
  const result = await run;
  assert.equal(result.status, "aborted", JSON.stringify(result));
  assert.match(result.reason, /Stop button/);
  await cdp.send("Target.closeTarget", { targetId: tab.targetId });
});
