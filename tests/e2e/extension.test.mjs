// The extension backend end to end: a real Chrome with extension/ loaded unpacked, the real bridge,
// the shared scenarios, plus the lease rules (borrowed tab handed back, takeover, Stop button).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { createContext, hasChrome, ROOT, TEST_MODE } from "../helpers/env.mjs";
import { scenarios, runScenario, observeAndDryRun } from "./scenarios.mjs";
import { CdpConnection, launchChrome } from "../../skills/jev-browser/lib/backends/chrome.mjs";
import { BRIDGE_PORT_SPAN, JevBridge, bridgeProof, FrameParser, closeAllBridges, encodeFrame, ensureBridgeToken, getBridge } from "../../skills/jev-browser/lib/bridge.mjs";
import { ExtensionDriver } from "../../skills/jev-browser/lib/backends/extension.mjs";
import { createBridgeSite } from "../fixtures/bridge-pages.mjs";
import { runGoal } from "../../skills/jev-browser/lib/controller.mjs";
import { TypeSafeClient } from "../../skills/jev-browser/lib/typesafe.mjs";
import { executeJob } from "../../skills/jev-browser/lib/runner.mjs";

const backend = "extension";
const EXTENSION_DIR = path.join(ROOT, "extension");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ctx;
let chrome;
let cdp;
let bridge;
const pages = createBridgeSite();
let connections = 0;
let extensionId;
let skipReason = (await hasChrome()) ? false : "Chrome not installed";

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Load the extension over the DevTools pipe, the way that works in branded Chrome and Edge too. */
function loadUnpacked(child, dir, id = 1) {
  const [, , , input, output] = child.stdio;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Extensions.loadUnpacked did not answer")), 15_000);
    let buffer = "";
    output.on("data", (chunk) => {
      buffer += chunk;
      for (const part of buffer.split("\0").slice(0, -1)) {
        const message = JSON.parse(part);
        if (message.id !== id) continue;
        clearTimeout(timer);
        resolve(message);
      }
      buffer = buffer.slice(buffer.lastIndexOf("\0") + 1);
    });
    input.write(`${JSON.stringify({ id, method: "Extensions.loadUnpacked", params: { path: dir } })}\0`);
  });
}

/** Evaluate in the extension's service worker (where chrome.* APIs live). */
async function inExtension(expression) {
  const { targetInfos } = await cdp.send("Target.getTargets");
  const sw = targetInfos.find((t) => t.type === "service_worker" && t.url === `chrome-extension://${extensionId}/background.js`);
  if (!sw) throw new Error(`extension service worker not found among ${targetInfos.map((t) => `${t.type} ${t.url}`).join(", ")}`);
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
  await pages.listen();
  const port = await freePort();
  ctx.config.backend = backend;
  ctx.config.extension = { ...ctx.config.extension, port, tokenFile: path.join(ctx.home, "bridge-token"), keepOnSuccess: false, keepOnFailure: false, connectTimeoutMs: 20_000 };
  const token = await ensureBridgeToken(ctx.config.extension.tokenFile);
  bridge = await getBridge({ port, tokenFile: ctx.config.extension.tokenFile });
  bridge.on("connected", () => (connections += 1));
  chrome = await launchChrome({ userDataDir: path.join(ctx.home, "chrome-ext-profile"), headless: true, extraArgs: ["--remote-debugging-pipe", "--enable-unsafe-extension-debugging"], stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const loaded = await loadUnpacked(chrome.process, EXTENSION_DIR);
  if (process.env.JEV_DEBUG) console.error(JSON.stringify(loaded));
  if (loaded.error) {
    skipReason = `this Chrome cannot load an unpacked extension: ${loaded.error.message}`;
    return;
  }
  const version = await (await fetch(`${chrome.cdpUrl}/json/version`)).json();
  cdp = new CdpConnection(version.webSocketDebuggerUrl);
  await cdp.connect();
  extensionId = loaded.result.id;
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
    skipReason = "this Chrome did not load the unpacked extension ";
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
  await pages.close();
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

/** Run `body` with a driver that holds a fresh tab on one of the bridge fixture pages. */
async function withPage(pathname, body) {
  const driver = new ExtensionDriver({ config: { ...ctx.config, extension: { ...ctx.config.extension, maxCandidates: 240 } }, job: {}, log: () => {}, bridge });
  await driver.start({ url: `${pages.baseUrl}${pathname}` });
  const look = async (extra) => {
    await driver.settle();
    return driver.observe(extra);
  };
  const find = (obs, name) => {
    const el = obs.elements.find((e) => e.name === name);
    assert.ok(el, `"${name}" is not listed: ${obs.elements.map((e) => e.name).join(", ")}`);
    return el;
  };
  try {
    await body({ driver, look, find });
  } finally {
    await driver.finish({ success: false, keep: false });
  }
}

const bridgeTest = (name, body) =>
  test(`${backend}: ${name}`, async (t) => {
    if (skipReason) return t.skip(skipReason);
    await body(t);
  });

for (const pathname of ["/frames", "/nested"]) {
  bridgeTest(`reads, clicks and types inside cross-origin iframes with real input (${pathname})`, () =>
    withPage(pathname, async ({ driver, look, find }) => {
      const obs = await look();
      assert.match(obs.text, /Text inside the frame/);
      assert.match(find(obs, "Inner button").id, /^f\d+_e/);
      await driver.click(find(obs, "Inner button").id);
      const clicked = await look();
      assert.match(clicked.text, /clicked trusted=true/);
      await driver.type(find(clicked, "Inner field").id, "hello");
      assert.match((await look()).text, /typed hello trusted=true/);
    }));
}

bridgeTest("clicks elements inside shadow roots", () =>
  withPage("/shadow", async ({ driver, look, find }) => {
    await driver.click(find(await look(), "Shadow button").id);
    assert.match((await look()).text, /shadow clicked/);
  }));

for (const opener of ["Open details", "Open window"]) {
  bridgeTest(`follows a new tab and goes back to its opener (${opener})`, () =>
    withPage("/opener", async ({ driver, look, find }) => {
      const first = driver.tabId;
      await driver.click(find(await look(), opener).id);
      const popup = await look();
      assert.equal(popup.title, "Popup");
      assert.notEqual(driver.tabId, first);
      assert.ok((await driver.historyLength()) > 1);
      await driver.back();
      assert.equal((await look()).title, "Opener");
      assert.equal(driver.tabId, first);
    }));
}

bridgeTest("opens hover-only menus", () =>
  withPage("/hover", async ({ driver, look, find }) => {
    const obs = await look();
    assert.equal(obs.elements.some((e) => e.name === "Hidden item"), false);
    assert.equal(find(obs, "Products menu").hoverable, true);
    await driver.hover(find(obs, "Products menu").id);
    await driver.click(find(await look(), "Hidden item").id);
    assert.equal((await look()).title, "Popup");
  }));

bridgeTest("uploads a file through a hidden file input", () =>
  withPage("/upload", async ({ driver, look, find }) => {
    const file = path.join(ctx.home, "invoice.txt");
    await fs.writeFile(file, "total 42");
    await driver.upload(find(await look(), "Invoice").id, file);
    assert.match((await look()).text, /got invoice\.txt: total 42/);
  }));

bridgeTest("drags HTML5 and pointer-driven elements", () =>
  withPage("/drag", async ({ driver, look, find }) => {
    const obs = await look();
    const zone = obs.elements.find((e) => e.droppable);
    await driver.drag(find(obs, "Card").id, zone.id);
    const dropped = await look();
    assert.match(dropped.text, /dropped card/);
    await driver.drag(find(dropped, "Knob").id, dropped.elements.find((e) => e.droppable).id);
    assert.match((await look()).text, /knob dropped trusted=true/);
  }));

bridgeTest("scrolls the pane that scrolls when the document does not", () =>
  withPage("/scroller", async ({ driver, look }) => {
    const obs = await look();
    assert.ok(obs.scroll.max > 2000);
    await driver.scroll("down");
    assert.ok((await look()).scroll.y > 300);
  }));

bridgeTest("offers only the open modal dialog's elements", () =>
  withPage("/modal", async ({ look }) => {
    const obs = await look();
    assert.deepEqual(obs.elements.map((e) => e.name), ["Yes"]);
  }));

bridgeTest("shows a JavaScript confirm as a dialog and answers it", () =>
  withPage("/confirm", async ({ driver, look, find }) => {
    await driver.click(find(await look(), "Delete").id);
    const asked = await look();
    assert.match(asked.dialog, /Delete it\?/);
    await driver.click(find(asked, "OK").id);
    assert.match((await look()).text, /deleted/);
  }));

for (const pathname of ["/grid", "/grid-frame"]) {
  bridgeTest(`fills two lines of an editable grid that needs real input (${pathname})`, () =>
    withPage(pathname, async ({ driver, look }) => {
      for (const [row, column, value] of [[1, "No.", "1896-S"], [1, "Quantity", "100"], [2, "No.", "1900-S"], [2, "Quantity", "1"]]) {
        const cell = (await look()).elements.find((e) => e.row === row && e.column === column);
        assert.ok(cell, `${column} of row ${row} is listed`);
        await driver.click(cell.id);
        const editor = (await look()).elements.find((e) => e.row === row && e.column === column && e.editable);
        assert.ok(editor, "the cell became an editor");
        await driver.type(editor.id, value);
      }
      assert.match((await look()).text, /Saved: Item,1896-S,100;Item,1900-S,1/);
    }));
}

bridgeTest("pages through more elements than one question can hold", () =>
  withPage("/many", async ({ driver, look, find }) => {
    const first = await look();
    assert.equal(first.elements.length, 240);
    assert.equal(first.omittedElements, 160);
    const second = await look({ offset: 240 });
    assert.equal(second.elements.length, 160);
    await driver.click(find(second, "Choice 400").id);
  }));

bridgeTest("real input from someone else inside an iframe ends the run", async () => {
  const tab = await foreignTab(`${pages.baseUrl}/frames`);
  const driver = new ExtensionDriver({ config: ctx.config, job: { tabId: tab.tabId }, log: () => {}, bridge });
  await driver.start({});
  await driver.observe();
  await cdpClick(tab.sessionId, 300, 200);
  await sleep(300);
  assert.match(driver.aborted ?? "", /someone else used the tab/);
  await driver.finish({});
  await cdp.send("Target.closeTarget", { targetId: tab.targetId });
});

bridgeTest("a second jev-browser process gets its own connection", async () => {
  const token = await ensureBridgeToken(ctx.config.extension.tokenFile);
  let second = null;
  for (let offset = 1; offset < BRIDGE_PORT_SPAN && !second; offset += 1) {
    second = await new JevBridge({ port: ctx.config.extension.port + offset, token }).listen().catch(() => null);
  }
  assert.ok(second, "no free port in the bridge range");
  try {
    await second.waitForExtension(15_000);
    assert.equal(bridge.connected, true);
    assert.equal((await second.call("info")).version, (await bridge.call("info")).version);
  } finally {
    await second.close();
  }
});

bridgeTest("an impostor on a bridge port never gets the token nor runs a command", async () => {
  const token = await ensureBridgeToken(ctx.config.extension.tokenFile);
  const impostor = async (proofFor) => {
    const received = [];
    const sockets = [];
    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sockets.push(socket);
      socket.on("error", () => {});
      const parser = new FrameParser((opcode, payload) => {
        if (opcode !== 1) return;
        const message = JSON.parse(payload.toString());
        received.push(message);
        if (message.type !== "hello") return;
        const answers = [{ type: "welcome" }, { type: "call", id: 1, cmd: "info", args: {} }, { type: "challenge", nonce: "n", proof: proofFor(message.nonce) }, { type: "welcome" }, { type: "call", id: 2, cmd: "info", args: {} }];
        for (const answer of answers) socket.write(encodeFrame(JSON.stringify(answer)));
      });
      socket.on("data", (chunk) => parser.push(chunk));
    });
    let port = null;
    for (let offset = 1; offset < BRIDGE_PORT_SPAN && port === null; offset += 1) {
      const candidate = ctx.config.extension.port + offset;
      const free = await new Promise((resolve) => server.once("error", () => resolve(false)).listen(candidate, "127.0.0.1", () => resolve(true)));
      if (free) port = candidate;
    }
    for (let i = 0; i < 300 && !received.length; i += 1) await sleep(100);
    await sleep(500);
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    return received;
  };
  const received = await impostor((nonce) => bridgeProof(token, "bridge", ctx.config.extension.port, nonce, "n"));
  assert.deepEqual(received.map((m) => m.type), ["hello"]);
  assert.equal(JSON.stringify(received).includes(token), false);
});

const NEW_ORDER = "/bc?company=My%20Company&page=42&mode=Create";
const cell = (obs, column, row) => {
  const el = obs.elements.find((e) => e.column === column && e.row === row);
  assert.ok(el?.editable, `${column} of row ${row} can be filled: ${JSON.stringify(obs.elements.map((e) => [e.name, e.column, e.row]))}`);
  return el;
};

bridgeTest("Business Central: only the page on top, without captions, sort buttons and extra blank lines", () =>
  withPage(NEW_ORDER, async ({ look }) => {
    const obs = await look();
    assert.equal(obs.app, "business-central");
    const names = obs.elements.map((e) => e.name);
    assert.equal(names.includes("101020"), false);
    assert.equal(names.filter((n) => n === "Customer No.").length, 1);
    assert.doesNotMatch(obs.text, /Alpine Ski House/);
    assert.equal(obs.elements.some((e) => e.role === "columnheader" || (e.role === "button" && e.name === "Type")), false);
    assert.ok(names.includes("Back") && names.includes("Delete"));
    assert.equal(obs.elements.find((e) => e.name === "Status").value, "Open");
    assert.deepEqual([...new Set(obs.elements.filter((e) => e.row).map((e) => e.row))], [1, 2]);
    assert.equal(obs.elements.some((e) => e.column === "Reserved Quantity"), false);
    assert.equal(cell(obs, "Quantity", 1).inViewport, false);
  }));

bridgeTest("Business Central: fills two lines, also in columns that are scrolled away", () =>
  withPage(NEW_ORDER, async ({ driver, look }) => {
    for (const [column, row, value] of [["No.", 1, "1896-S"], ["Quantity", 1, "100"], ["Shipment Date", 1, "31/12/2026"], ["Quantity", 2, "1"], ["No.", 2, "1900-S"], ["Shipment Date", 2, "31/12/2026"], ["No.", 1, "1900-S"]]) {
      await driver.type(cell(await look(), column, row).id, value);
    }
    const saved = await look();
    assert.match(saved.text, /Saved: {1,2}1900-Sx100@31\/12\/2026;1900-Sx1@31\/12\/2026/);
    assert.deepEqual(saved.errors, []);
  }));

bridgeTest("Business Central: reports why a value is refused, in a field and in a line", () =>
  withPage(NEW_ORDER, async ({ driver, look, find }) => {
    await driver.type(find(await look(), "Customer No.").id, "10000");
    const refused = await look();
    assert.deepEqual(refused.errors, [{ field: "Customer No.", row: 0, message: "Customer 10000 is blocked" }]);
    await driver.type(find(refused, "Customer No.").id, "30000");
    const accepted = await look();
    assert.deepEqual(accepted.errors, []);
    await driver.type(cell(accepted, "No.", 1).id, "NOPE");
    assert.deepEqual((await look()).errors, [{ field: "No.", row: 1, message: "The item NOPE does not exist." }]);
  }));

bridgeTest("Business Central: Back closes the page on top, Tell Me finds a page by name", () =>
  withPage(NEW_ORDER, async ({ driver, look, find }) => {
    await look();
    await driver.back();
    assert.ok(find(await look(), "101020"));
    await driver.tellMe("Shopify Customers");
    const results = await look();
    const hit = results.elements.find((e) => e.role === "gridcell" && e.name === "Shopify Customers Lists");
    assert.ok(hit, JSON.stringify(results.elements));
    await driver.click(hit.id);
    assert.match((await look()).url, /page=777/);
  }));

/** Answers like Jev, following a plan: each entry picks from the observed state. */
function plannedClient(plan) {
  const fetchImpl = async (_url, init) => {
    const { state, questions } = JSON.parse(init.body);
    const answers = {};
    const picks = plan(state);
    for (const [id, q] of Object.entries(questions)) {
      if (q.type === "noul") answers[id] = { type: "noul", noul: picks[id] ?? 0.05 };
      else if (q.type === "score") answers[id] = { type: "score", score: 2, probabilities: { 0: 0, 1: 0, 2: 1, 3: 0 }, legend: {}, confidence: 1 };
      else {
        const keys = Object.keys(q.criteria);
        const chosen = keys.find((k) => k === picks[id]) ?? (keys.includes("none") ? "none" : keys[0]);
        answers[id] = { type: "choice", choice: chosen, probabilities: Object.fromEntries(keys.map((k) => [k, k === chosen ? 0.9 : 0.1 / keys.length])), confidence: 0.9 };
      }
    }
    return new Response(JSON.stringify({ model: "planned", answers, usage: { input_tokens: 10, output_tokens: 0 } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return new TypeSafeClient({ apiKey: "k", baseUrl: "http://mock", fetchImpl, cache: false });
}

async function runPlanned(inputs, plan) {
  const driver = new ExtensionDriver({ config: ctx.config, job: {}, log: () => {}, bridge });
  return runGoal({ driver, client: plannedClient(plan), config: { ...ctx.config, maxSteps: 12, thresholds: { ...ctx.config.thresholds, goalDone: 0.85, goalDoneFinal: 0.7 } }, goal: "Create a sales order", startUrl: `${pages.baseUrl}/bc?company=My%20Company&page=9305`, inputs });
}

const fieldId = (state, name) => state.page.elements.find((e) => e.description.startsWith(`text field '${name}'`))?.id;

bridgeTest("Business Central: a run opens a new order, sees the refusal and types another customer", async () => {
  const result = await runPlanned({ first: "10000", second: "30000" }, (state) => {
    if (!/mode=Create/.test(state.page.url)) return { action: "open_page", page_target: "new_42" };
    const done = /Saved: 30000/.test(state.page.visible_text);
    return { goal_done: done || state.page.errors ? 0.99 : 0.05, action: "type", type_target: fieldId(state, "Customer No."), type_value: state.page.errors ? "second" : "first" };
  });
  assert.equal(result.status, "success", JSON.stringify(result));
  assert.equal(result.steps, 4);
  assert.match(result.rejectedValues[0], /10000.*Customer 10000 is blocked/);
});

bridgeTest("Business Central: a run that cannot fix the refusal returns it to the caller", async () => {
  const result = await runPlanned({ first: "10000" }, (state) => {
    if (!/mode=Create/.test(state.page.url)) return { action: "open_page", page_target: "new_42" };
    return { goal_done: state.page.errors ? 0.99 : 0.05, action: state.page.errors ? "stop" : "type", type_target: fieldId(state, "Customer No."), type_value: "first" };
  });
  assert.equal(result.status, "needs_claude", JSON.stringify(result));
  assert.match(result.reason, /Customer No\.: Customer 10000 is blocked/);
});

bridgeTest("Business Central: a page named by the caller is opened even when Jev thinks it is there", async () => {
  const result = await runPlanned({ page: "Shopify Customers" }, (state) => ({ goal_done: 0.95, action: "click", click_target: state.page.elements.find((e) => /gridcell 'Shopify Customers Lists'/.test(e.description))?.id }));
  assert.equal(result.status, "success", JSON.stringify(result));
  assert.equal(result.steps, 2);
});

bridgeTest("Business Central: a run stops when Jev says so and never starts a second record", async () => {
  const probably = await runPlanned({ customer: "30000" }, (state) => {
    if (!/mode=Create/.test(state.page.url)) return { action: "open_page", page_target: "new_42" };
    if (/Saved: 30000/.test(state.page.visible_text)) return { goal_done: 0.71, action: "stop" };
    return { action: "type", type_target: fieldId(state, "Customer No."), type_value: "customer" };
  });
  assert.equal(probably.status, "success", JSON.stringify(probably));
  assert.equal(probably.steps, 2);
  const eager = await runPlanned({ customer: "30000" }, (state) => {
    const start = state.page.elements.find((e) => e.description === "button 'New'")?.id;
    return { action: start && !state.history.steps_taken ? "click" : "open_page", click_target: start, page_target: "new_42" };
  });
  assert.equal(eager.status, "stuck", JSON.stringify(eager));
  assert.doesNotMatch(eager.finalUrl, /mode=Create/);
});

const CARD = { name: "Pasticceria", post_code: "40121", phone_no: "051 000", email: "info@example.com" };

async function fillCard(plan, inputs = CARD) {
  const driver = new ExtensionDriver({ config: ctx.config, job: {}, log: () => {}, bridge });
  return runGoal({ driver, client: plannedClient(plan), config: { ...ctx.config, maxSteps: 10 }, goal: "Fill in the customer card", startUrl: `${pages.baseUrl}/bc?company=My%20Company&page=21`, inputs });
}

const firstEmptyField = (state) => state.page.elements.find((e) => /^text field .*\(.*empty/.test(e.description))?.id;

bridgeTest("Business Central: a value only goes into the field it is named after", async () => {
  let offered = "";
  const result = await fillCard((state) => {
    offered += JSON.stringify(state.page.elements);
    const done = /Saved: Pasticceria\|40121\|051 000\|info@example\.com/.test(state.page.visible_text);
    return { goal_done: done ? 0.99 : 0.05, action: "type", type_target: firstEmptyField(state), type_value: "post_code" };
  });
  assert.equal(result.status, "success", JSON.stringify(result));
  assert.equal(result.steps, 5);
  assert.doesNotMatch(offered, /Auto paste|Suggest a value/);
});

bridgeTest("Business Central: a value with another name is checked against the field before it is typed", async () => {
  const result = await fillCard(
    (state) => {
      const done = /Saved: \|\|051 000\|/.test(state.page.visible_text);
      return { goal_done: done ? 0.99 : 0.05, action: "type", type_target: fieldId(state, "Phone No."), type_value: state.field ? "telephone" : "zip" };
    },
    { zip: "40121", telephone: "051 000" },
  );
  assert.equal(result.status, "success", JSON.stringify(result));
  assert.equal(result.steps, 2);
});

bridgeTest("Business Central: a run ends when Jev stops and every value is in its own field", async () => {
  const seen = [];
  const result = await fillCard((state) => {
    seen.push(state.inputs_already_in_their_field?.length ?? 0);
    return firstEmptyField(state) && seen.at(-1) < 4 ? { action: "type", type_target: firstEmptyField(state) } : { goal_done: 0.58, action: "stop" };
  });
  assert.equal(result.status, "success", JSON.stringify(result));
  assert.deepEqual(seen, [0, 1, 2, 3, 4]);
});

bridgeTest("types into a field where another extension shows its own frame", async () => {
  const other = await loadUnpacked(chrome.process, path.join(ROOT, "tests", "fixtures", "field-overlay-extension"), 2);
  assert.ok(other.result?.id, JSON.stringify(other));
  const result = await fillCard((state) => {
    const done = /Saved: \|\|051 000\|info@example\.com/.test(state.page.visible_text);
    const empty = (name) => state.page.elements.find((e) => e.description.startsWith(`text field '${name}'`) && /empty/.test(e.description))?.id;
    return { goal_done: done ? 0.99 : 0.05, action: "type", type_target: empty("Phone No.") ?? empty("Email"), type_value: "email" };
  });
  assert.equal(result.status, "success", JSON.stringify(result));
  assert.equal(result.steps, 3);
});

bridgeTest("starts in a borrowed tab that asks before leaving its page", async () => {
  const tab = await foreignTab(`${pages.baseUrl}/unsaved`);
  await cdpClick(tab.sessionId, 60, 18);
  await cdp.send("Input.insertText", { text: "draft" }, tab.sessionId);
  const driver = new ExtensionDriver({ config: ctx.config, job: { tabId: tab.tabId }, log: () => {}, bridge });
  await driver.start({ url: `${pages.baseUrl}/popup` });
  assert.equal((await driver.observe()).title, "Popup");
  await driver.finish({});
  assert.deepEqual((await bridge.call("info")).leases, []);
  await cdp.send("Target.closeTarget", { targetId: tab.targetId });
});
