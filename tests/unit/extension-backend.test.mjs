import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FrameParser, JevBridge, encodeFrame, ensureBridgeToken } from "../../skills/jev-browser/lib/bridge.mjs";
import { ExtensionDriver, JevAbortedError } from "../../skills/jev-browser/lib/backends/extension.mjs";
import { runGoal, STATUS } from "../../skills/jev-browser/lib/controller.mjs";
import { DEFAULTS, loadConfig } from "../../skills/jev-browser/lib/config.mjs";
import { TypeSafeClient } from "../../skills/jev-browser/lib/typesafe.mjs";
import { enumeratorFile } from "../../scripts/build-extension.mjs";
import { sampleObs } from "../helpers/sample.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXT_ORIGIN = `chrome-extension://${"a".repeat(32)}`;
const TOKEN = "f".repeat(48);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Stands in for the Chrome extension: speaks the bridge protocol over a real WebSocket. */
class FakeExtension {
  constructor(port, { token = TOKEN, origin = EXT_ORIGIN, pages = {}, start = null } = {}) {
    this.port = port;
    this.token = token;
    this.origin = origin;
    this.pages = pages;
    this.current = start;
    this.calls = [];
    this.leases = new Map();
    this.messages = [];
  }

  async connect() {
    this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/jev-bridge`, { headers: { origin: this.origin } });
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error("connect failed"));
    });
    this.ws.onmessage = (event) => this.#onMessage(JSON.parse(event.data));
    this.ws.send(JSON.stringify({ type: "hello", protocol: 1, token: this.token, version: "test" }));
  }

  async #onMessage(message) {
    this.messages.push(message);
    if (message.type !== "call") return;
    this.calls.push(message.cmd);
    try {
      const result = await this.#run(message.cmd, message.args);
      this.ws.send(JSON.stringify({ type: "result", id: message.id, ok: true, result }));
    } catch (error) {
      this.ws.send(JSON.stringify({ type: "result", id: message.id, ok: false, error: error.message, code: error.code ?? null }));
    }
  }

  #lease(args) {
    const lease = this.leases.get(args.tabId);
    if (!lease) throw Object.assign(new Error("lease ended"), { code: "EJEV_ABORTED" });
    if (lease !== args.runId) throw Object.assign(new Error("other run"), { code: "EJEV_LEASE_CONFLICT" });
  }

  async #run(cmd, args) {
    switch (cmd) {
      case "claimTab": {
        const tabId = args.tabId ?? 99;
        this.leases.set(tabId, args.runId);
        if (args.url) this.current = Object.keys(this.pages).find((k) => this.pages[k].url === args.url) ?? this.current;
        return { tabId, url: this.pages[this.current]?.url ?? "about:blank", createdByJev: args.tabId == null };
      }
      case "releaseTab":
        this.leases.delete(args.tabId);
        return { released: true, keep: args.keep };
      case "observe":
        this.#lease(args);
        return structuredClone(this.pages[this.current]);
      case "click": {
        this.#lease(args);
        const el = this.pages[this.current].elements.find((e) => e.id === args.id);
        if (!el) throw new Error(`element ${args.id} is no longer on the page`);
        if (el.to) this.current = el.to;
        return { ok: true };
      }
      case "type":
        this.#lease(args);
        return { ok: true, focused: true };
      case "settle":
      case "scroll":
        this.#lease(args);
        return {};
      case "historyLength":
        this.#lease(args);
        return 1;
      case "screenshot":
        this.#lease(args);
        return { base64: Buffer.from("png").toString("base64") };
      default:
        throw new Error(`unknown command ${cmd}`);
    }
  }

  /** What the real extension does when Stop is pressed or someone else touches the tab. */
  endLease(tabId, reason) {
    const runId = this.leases.get(tabId);
    this.leases.delete(tabId);
    this.ws.send(JSON.stringify({ type: "event", event: "abort", tabId, runId, reason }));
  }

  close() {
    this.ws?.close();
  }
}

async function startBridge() {
  const bridge = new JevBridge({ port: 0, token: TOKEN });
  await bridge.listen();
  return bridge;
}

async function tempConfig(overrides = {}) {
  const journalDir = await fs.mkdtemp(path.join(os.tmpdir(), "jev-ext-journal-"));
  return { ...structuredClone(DEFAULTS), journalDir, keepJournal: true, settleMs: 0, ...overrides };
}

const choice = (probabilities, confidence = 0.9) => ({ type: "choice", choice: Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0][0], probabilities, confidence });
const noul = (p) => ({ type: "noul", noul: p });

function scriptedClient(script) {
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({ model: "jev-test", answers: script(body.state, body.questions), usage: { input_tokens: 1000, output_tokens: 0 } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return new TypeSafeClient({ apiKey: "k", baseUrl: "http://mock", fetchImpl, cache: false });
}

function answersFor(questions, patch) {
  const answers = {};
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === "noul") answers[id] = noul(0.05);
    else if (q.type === "score") answers[id] = { type: "score", score: 2, probabilities: { 0: 0.05, 1: 0.1, 2: 0.8, 3: 0.05 }, legend: {}, confidence: 0.8 };
    else {
      const keys = Object.keys(q.criteria);
      answers[id] = choice(Object.fromEntries(keys.map((k) => [k, 1 / keys.length])), 0);
    }
  }
  return { ...answers, ...patch(questions) };
}

const site = () => ({
  home: sampleObs({ url: "http://x/", title: "Home", text: "Welcome", elements: [{ id: "e1", role: "link", tag: "a", name: "Pricing", href: "/pricing", clickable: true, inViewport: true, top: 10, to: "pricing" }] }),
  pricing: sampleObs({ url: "http://x/pricing", title: "Pricing", text: "Plans", elements: [], scroll: { y: 0, max: 0, atTop: true, atBottom: true } }),
});

test("extension/enumerator.js is generated from lib/observe.mjs (run scripts/build-extension.mjs)", async () => {
  const onDisk = await fs.readFile(path.join(ROOT, "extension", "enumerator.js"), "utf8");
  assert.equal(onDisk, enumeratorFile());
});

test("frames round-trip through the parser at every length class, masked and fragmented", () => {
  const got = [];
  const parser = new FrameParser((opcode, payload) => got.push([opcode, payload.toString()]));
  const mask = (frame) => {
    // turn a server frame into a masked client frame
    const lenByte = frame[1];
    const headerLen = lenByte === 126 ? 4 : lenByte === 127 ? 10 : 2;
    const key = Buffer.from([1, 2, 3, 4]);
    const body = Buffer.from(frame.subarray(headerLen));
    for (let i = 0; i < body.length; i += 1) body[i] ^= key[i % 4];
    const header = Buffer.from(frame.subarray(0, headerLen));
    header[1] |= 0x80;
    return Buffer.concat([header, key, body]);
  };
  for (const size of [5, 300, 70_000]) {
    const text = "x".repeat(size);
    const frame = mask(encodeFrame(text));
    parser.push(frame.subarray(0, 3)); // arrives in pieces
    parser.push(frame.subarray(3));
    assert.deepEqual(got.pop(), [1, text]);
  }
  const first = mask(encodeFrame("hel"));
  first[0] &= 0x7f; // FIN off
  const rest = mask(encodeFrame("lo", 0x0));
  parser.push(Buffer.concat([first, rest]));
  assert.deepEqual(got.pop(), [1, "hello"]);
});

test("the bridge refuses web pages and wrong tokens, and accepts the paired extension", async () => {
  const bridge = await startBridge();
  try {
    const page = new FakeExtension(bridge.port, { origin: "https://evil.example" });
    await assert.rejects(page.connect());

    const wrong = new FakeExtension(bridge.port, { token: "0".repeat(48) });
    await wrong.connect();
    await sleep(100);
    assert.equal(bridge.connected, false);
    assert.equal(wrong.messages.at(-1)?.reason, "bad-token");
    wrong.close();

    const good = new FakeExtension(bridge.port);
    await good.connect();
    const peer = await bridge.waitForExtension(2000);
    assert.equal(peer.extensionId, "a".repeat(32));
    good.close();
  } finally {
    await bridge.close();
  }
});

test("the pairing token is created once with mode 0600 and then reused", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jev-token-"));
  const file = path.join(dir, "bridge-token");
  const a = await ensureBridgeToken(file);
  const b = await ensureBridgeToken(file);
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{48}$/);
  if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test("a run through the extension backend leases a borrowed tab, reaches the goal and leaves the tab open", async () => {
  const bridge = await startBridge();
  const ext = new FakeExtension(bridge.port, { pages: site(), start: "home" });
  try {
    await ext.connect();
    await bridge.waitForExtension(2000);
    const config = await tempConfig();
    const driver = new ExtensionDriver({ config, job: { tabId: 7 }, log: () => {}, bridge });
    const client = scriptedClient((state, questions) =>
      answersFor(questions, (q) => ({
        goal_done: noul(state.page.title === "Pricing" ? 0.95 : 0.02),
        blocker: choice({ none: 0.95, error_page: 0.05 }),
        ...(q.action ? { action: choice(Object.fromEntries(Object.keys(q.action.criteria).map((k) => [k, k === "click" ? 0.8 : 0.01]))) } : {}),
        ...(q.click_target ? { click_target: choice({ e1: 0.9, none: 0.1 }) } : {}),
      })),
    );
    const result = await runGoal({ driver, client, config, goal: "Open the pricing page", startUrl: undefined });
    assert.equal(result.status, STATUS.success);
    assert.equal(result.resume.tabId, 7);
    assert.equal(result.resume.borrowedTab, true);
    assert.ok(ext.calls.includes("claimTab") && ext.calls.includes("click") && ext.calls.at(-1) === "releaseTab");
    assert.equal(ext.leases.size, 0);
  } finally {
    ext.close();
    await bridge.close();
  }
});

test("Stop / takeover in the browser ends the run with status aborted, not error", async () => {
  const bridge = await startBridge();
  const ext = new FakeExtension(bridge.port, { pages: site(), start: "home" });
  try {
    await ext.connect();
    await bridge.waitForExtension(2000);
    const config = await tempConfig();
    const driver = new ExtensionDriver({ config, job: { tabId: 7 }, log: () => {}, bridge });
    let n = 0;
    const client = scriptedClient((state, questions) => {
      n += 1;
      if (n === 1) ext.endLease(7, "stopped by the user (Stop button)");
      return answersFor(questions, (q) => ({
        goal_done: noul(0.02),
        blocker: choice({ none: 0.95, error_page: 0.05 }),
        ...(q.action ? { action: choice(Object.fromEntries(Object.keys(q.action.criteria).map((k) => [k, k === "click" ? 0.8 : 0.01]))) } : {}),
        ...(q.click_target ? { click_target: choice({ e1: 0.9, none: 0.1 }) } : {}),
      }));
    });
    const result = await runGoal({ driver, client, config, goal: "Open the pricing page" });
    assert.equal(result.status, STATUS.aborted);
    assert.match(result.reason, /Stop button/);
    assert.equal(ext.current, "home", "no action ran after the lease ended");
  } finally {
    ext.close();
    await bridge.close();
  }
});

test("driver commands after the lease ended throw JevAbortedError", async () => {
  const bridge = await startBridge();
  const ext = new FakeExtension(bridge.port, { pages: site(), start: "home" });
  try {
    await ext.connect();
    await bridge.waitForExtension(2000);
    const driver = new ExtensionDriver({ config: await tempConfig(), job: { tabId: 3 }, log: () => {}, bridge });
    await driver.start({});
    ext.leases.delete(3); // the extension forgot the lease without telling us (e.g. it restarted)
    await assert.rejects(driver.observe(), JevAbortedError);
  } finally {
    ext.close();
    await bridge.close();
  }
});

test("low action confidence hands the page back with needs_claude and suggestions", async () => {
  const bridge = await startBridge();
  const ext = new FakeExtension(bridge.port, { pages: site(), start: "home" });
  try {
    await ext.connect();
    await bridge.waitForExtension(2000);
    const config = await tempConfig();
    config.thresholds.escalateBelow = 0.5;
    const driver = new ExtensionDriver({ config, job: { tabId: 7 }, log: () => {}, bridge });
    const client = scriptedClient((state, questions) =>
      answersFor(questions, (q) => ({
        goal_done: noul(0.02),
        blocker: choice({ none: 0.95, error_page: 0.05 }),
        ...(q.action ? { action: choice(Object.fromEntries(Object.keys(q.action.criteria).map((k) => [k, k === "click" ? 0.4 : 0.3])), 0.2) } : {}),
        ...(q.click_target ? { click_target: choice({ e1: 0.6, none: 0.4 }) } : {}),
      })),
    );
    const result = await runGoal({ driver, client, config, goal: "Open the pricing page" });
    assert.equal(result.status, STATUS.needs_claude);
    assert.ok(result.actionConfidence < 0.5);
    assert.equal(result.suggestions.clickTargets[0].id, "e1");
    assert.ok(!ext.calls.includes("click"), "Jev did not act on a guess");
    assert.equal(ext.messages.findLast((m) => m.cmd === "releaseTab").args.keep, true);
  } finally {
    ext.close();
    await bridge.close();
  }
});

test("config accepts the extension backend and validates escalateBelow", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "jev-home-"));
  const { config } = await loadConfig({ flags: { backend: "extension" }, env: { JEV_BRIDGE_PORT: "50001" }, home, cwd: home });
  assert.equal(config.backend, "extension");
  assert.equal(config.extension.port, 50001);
  assert.equal(config.thresholds.escalateBelow, 0);
  await assert.rejects(loadConfig({ flags: { thresholds: { escalateBelow: 1.5 } }, env: {}, home, cwd: home }), /escalateBelow/);
});
