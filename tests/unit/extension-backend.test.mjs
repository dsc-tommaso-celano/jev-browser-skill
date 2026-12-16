import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BRIDGE_PROTOCOL, FrameParser, JevBridge, bridgeProof, encodeFrame, ensureBridgeToken } from "../../skills/jev-browser/lib/bridge.mjs";
import { ExtensionDriver, JevAbortedError } from "../../skills/jev-browser/lib/backends/extension.mjs";
import { runGoal, STATUS } from "../../skills/jev-browser/lib/controller.mjs";
import { DEFAULTS, loadConfig } from "../../skills/jev-browser/lib/config.mjs";
import { TypeSafeClient } from "../../skills/jev-browser/lib/typesafe.mjs";
import { enumeratorFile } from "../../scripts/build-extension.mjs";
import { NEW_RECORDS, PAGES, inputsForField, inputsOnPage, invitesForeignValues, namedPage, needsExplicitGoal, pageChoices, pageUrl } from "../../skills/jev-browser/lib/business-central.mjs";
import { sampleObs } from "../helpers/sample.mjs";
import { describeElement, dialogObservation, mergeFrames } from "../../skills/jev-browser/lib/observe.mjs";
import { chooseAction, sanitizeObservation } from "../../skills/jev-browser/lib/controller.mjs";
import { buildStepQuestions, interpretAnswers } from "../../skills/jev-browser/lib/questions.mjs";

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
    this.ws.send(JSON.stringify({ type: "hello", protocol: BRIDGE_PROTOCOL, nonce: "fake-nonce", version: "test" }));
  }

  async #onMessage(message) {
    this.messages.push(message);
    if (message.type === "challenge") this.ws.send(JSON.stringify({ type: "auth", proof: bridgeProof(this.token, "extension", this.port, "fake-nonce", message.nonce) }));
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
  assert.equal(onDisk.replaceAll("\r\n", "\n"), enumeratorFile().replaceAll("\r\n", "\n"));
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

test("frames merge into one observation with routable ids, shared text and the scrolling frame", () => {
  const button = (id, name, extra = {}) => ({ id, role: "button", name, inViewport: true, top: 0, clickable: true, ...extra });
  const still = { y: 0, max: 0, atTop: true, atBottom: true };
  const merged = mergeFrames(
    [
      { frameId: 0, observation: sampleObs({ text: "Shell", elements: [button("e1", "Help")], scroll: still, totalElements: 1 }) },
      { frameId: 7, observation: sampleObs({ url: "http://y/", text: "Orders", dialog: "Pick a customer", elements: [button("e1", "New", { keywordHits: 2 }), button("e2", "Delete")], totalElements: 5 }) },
    ],
    { maxCandidates: 2 },
  );
  assert.equal(merged.url, "http://x/products");
  assert.deepEqual(merged.elements.map((e) => e.id), ["f7_e1", "e1"]);
  assert.equal(merged.omittedElements, 4);
  assert.equal(merged.scrollFrameId, 7);
  assert.equal(merged.dialog, "Pick a customer");
  assert.match(merged.text, /Shell/);
  assert.match(merged.text, /Orders/);
});

test("new actions are offered only when the driver and the page support them", () => {
  const obs = sampleObs({
    omittedElements: 3,
    elements: [
      { id: "e1", role: "button", name: "Menu", clickable: true, hoverable: true, inViewport: true },
      { id: "e2", role: "file", name: "Invoice", inViewport: true },
      { id: "e3", role: "clickable", name: "Card", draggable: true, clickable: true, inViewport: true },
      { id: "e4", role: "clickable", name: "Done", droppable: true, clickable: true, inViewport: true },
      { id: "e5", role: "textbox", name: "No.", editable: true, focused: true, inViewport: true },
    ],
  });
  const extra = ["hover", "press_key", "upload", "drag", "show_more_elements"];
  const allowed = (options) => buildStepQuestions({ obs, goal: "g", ...options }).meta.allowedActions;
  assert.deepEqual(extra.filter((a) => allowed({}).includes(a)), []);
  const capabilities = { hover: true, upload: true, drag: true, keys: true, moreElements: true };
  assert.deepEqual(extra.filter((a) => allowed({ capabilities }).includes(a)), extra.filter((a) => a !== "upload"));
  const { meta } = buildStepQuestions({ obs, goal: "g", capabilities, files: { invoice: "a.pdf" } });
  const ranked = (...pairs) => ({ ranked: pairs, probabilities: Object.fromEntries(pairs) });
  const pick = (action, answers) =>
    chooseAction({ decision: interpretAnswers({ action: ranked([action, 0.9]), ...answers }, meta), obs, meta, blocked: new Set(), hash: "h", allInputs: {}, thr: DEFAULTS.thresholds });
  assert.equal(pick("upload", { upload_target: ranked(["e2", 0.9], ["none", 0.1]), upload_file: ranked(["invoice", 0.9], ["none", 0.1]) }).fileKey, "invoice");
  assert.equal(pick("drag", { drag_source: ranked(["e3", 0.9]), drag_target: ranked(["e4", 0.9]) }).targetId, "e4");
  assert.equal(pick("press_key", { key: ranked(["Tab", 0.9]) }).name, "Tab");
  assert.equal(pick("hover", { hover_target: ranked(["none", 0.9], ["e1", 0.1]) }), null);
});

test("a JavaScript dialog is presented as a page with its buttons", () => {
  const seen = { url: "http://x/", title: "T", okId: "ok", cancelId: "no" };
  assert.deepEqual(dialogObservation({ ...seen, javascriptDialog: { type: "confirm", message: "Sure?" } }).elements.map((e) => e.id), ["ok", "no"]);
  assert.deepEqual(dialogObservation({ ...seen, javascriptDialog: { type: "alert", message: "Hi" } }).elements.map((e) => e.id), ["ok"]);
});

test("Business Central pages open by number in the same environment and company", () => {
  const url = "https://businesscentral.dynamics.com/sandbox?company=My%20Company&page=9305&dc=0&bookmark=abc&filter=x";
  assert.equal(pageUrl(url, "new_42"), "https://businesscentral.dynamics.com/sandbox?company=My%20Company&page=42&mode=Create");
  assert.equal(pageUrl(url, "page_22"), "https://businesscentral.dynamics.com/sandbox?company=My%20Company&page=22");
  const fields = ["Customer No.", "Post Code", "Phone No."].map((name) => ({ name, role: "textbox" }));
  const inputKeys = ["post_code", "fallback_customer_no", "customer_no"];
  assert.deepEqual(inputsForField({ el: fields[2], fields, inputKeys }), ["fallback_customer_no"]);
  assert.deepEqual(inputsForField({ el: fields[0], fields, inputKeys }), ["customer_no"]);
  assert.deepEqual(inputsForField({ el: fields[0], fields, inputKeys, refused: (key) => key === "customer_no" }), ["fallback_customer_no"]);
  assert.equal(invitesForeignValues({ role: "button", name: "Auto paste ready" }, "Create a customer"), true);
  assert.equal(invitesForeignValues({ role: "button", name: "Keep all (1)" }, "Create a customer"), true);
  assert.equal(invitesForeignValues({ role: "button", name: "Keep all (1)" }, "Accept the Copilot suggestions"), false);
  const filled = [{ name: "Post Code", role: "textbox", editable: true, value: "40121" }, { name: "Phone No.", role: "textbox", editable: true, value: "40121" }];
  assert.deepEqual(inputsOnPage(filled, { post_code: "40121", phone_no: "051" }), ["post_code"]);
  const choices = pageChoices({ url, inputs: { customer_no: "1" } });
  assert.equal("page_9305" in choices, false);
  assert.ok("page_22" in choices && "new_42" in choices);
  assert.deepEqual(Object.keys(pageChoices({ url, inputs: { page: "Shopify Customers", pin_page: "secret" }, secretKeys: ["pin_page"] })), ["search_page"]);
  assert.deepEqual(Object.keys(pageChoices({ url, inputs: { page: "purchase orders" } })), ["page_9307"]);
  const named = (page, at = url, title = "Customers (TEST)") => namedPage({ url: at, title, inputs: { page }, secretKeys: [] })?.target ?? null;
  assert.equal(named("Shopify Customers"), "search_page");
  assert.equal(named("Customers", url, "Sales Orders (TEST)"), "page_22");
  assert.equal(named("Sales Orders"), null);
  assert.equal(named("Shopify Customers", url, "Shopify Customers (TEST)"), null);
  assert.ok(Object.keys(PAGES).length + Object.keys(NEW_RECORDS).length < 200);
});

test("posting, releasing and deleting need a goal that asks for it", () => {
  const button = (name) => ({ role: "button", name });
  for (const name of ["Post...", "Post", "Release", "Delete", "Send", "Print...", "Registra", "Elimina"]) assert.equal(needsExplicitGoal(button(name), "Create a sales order with one line"), true, name);
  for (const name of ["Posted Sales Invoices", "Post Code", "New", "Released Production Orders"]) assert.equal(needsExplicitGoal(button(name), "Create a sales order"), false, name);
  assert.equal(needsExplicitGoal(button("Post..."), "Post the sales order"), false);
  assert.equal(needsExplicitGoal(button("Delete Line"), "Remove the second line"), false);
  assert.equal(needsExplicitGoal({ role: "textbox", name: "Post" }, "Create a sales order"), false);
});

test("a field name, a finished state or a refusal in the goal is not a request to post, send or print", () => {
  const blocked = (name, goal) => needsExplicitGoal({ role: "button", name }, goal);
  for (const goal of ["Create a customer with post code 40121", "Set the Posting Date to today", "Set the Gen. Bus. Posting Group", "Open the posted sales invoices", "Create the order but do not post it", "Create the order without posting it", "Crea l'ordine senza registrarlo", "Imposta la data di registrazione"]) assert.equal(blocked("Post...", goal), true, goal);
  for (const goal of ["Create a customer with email info@example.com", "Fill in the email address", "Create the quote, never send it", "Find the invoice sent yesterday"]) assert.equal(blocked("Send", goal), true, goal);
  assert.equal(blocked("Release", "Set the release date"), true);
  assert.equal(blocked("Release", "List the released orders"), true);
  assert.equal(blocked("Print...", "Create a customer for the blueprint shop"), true);
  assert.equal(blocked("Post...", "Set the posting date, then post the order"), false);
  assert.equal(blocked("Post...", "Do not print it, but post it"), false);
  for (const name of ["Post...", "Release", "Send", "Delete"]) {
    for (const goal of ["Do not post, release, delete or send it", "Create the order. Never post, release, delete, send", "Do not:\n- post\n- release\n- delete\n- send", "Non registrare, rilasciare, eliminare, inviare: no post, no release, no delete, no send", "You cannot post, release, delete or send it"]) assert.equal(blocked(name, goal), true, `${name}: ${goal}`);
  }
  assert.equal(blocked("Post...", "The invoice must be posted"), false);
  assert.equal(blocked("Registra", "Crea l'ordine e registralo"), false);
  assert.equal(blocked("Release", "Create the order and release it"), false);
  assert.equal(blocked("Send", "Email the invoice to the customer"), false);
  assert.equal(blocked("Invia", "Invialo al cliente"), false);
});

const frameOf = (frameId, url, element, extra = {}) => ({
  frameId,
  observation: { url, viewport: { width: 800, height: 600 }, scroll: { y: 0, max: 0 }, headings: [], text: "", elements: [{ id: "e1", inViewport: true, ...element }], ...extra },
});

test("secrets and files never go to a frame of another site", () => {
  const field = { role: "textbox", name: "Password", inputType: "password", editable: true, value: "" };
  const upload = { role: "file", name: "Attachment", value: "" };
  const decision = { actions: [["type", 0.9], ["upload", 0.1]], typeTargets: [["f2_e1", 0.9]], typeValues: [["password", 0.9], ["email", 0.1]], typeNone: 0, typeValueNone: 0, submitAfterType: 0, uploadTargets: [["f3_e1", 1]], uploadFiles: [["doc", 1]] };
  const chosen = (url, extra) => {
    const obs = mergeFrames([frameOf(0, "https://shop.example/", { role: "button", name: "Home" }), frameOf(2, url, field, extra), frameOf(3, url, upload, extra)]);
    const pick = (actions) => chooseAction({ decision: { ...decision, actions }, obs, meta: { allowedActions: [] }, blocked: new Set(), hash: "h", allInputs: { password: "hunter2", email: "a@b.c" }, secretKeys: ["password"], thr: {} });
    return { typed: pick([["type", 1]])?.inputKey, uploaded: pick([["upload", 1]])?.fileKey, element: obs.elements.find((el) => el.id === "f2_e1") };
  };
  const same = chosen("https://shop.example/login");
  assert.deepEqual([same.typed, same.uploaded], ["password", "doc"]);
  for (const [url, extra] of [["https://evil.example/login"], ["about:blank", { origin: "https://evil.example" }], ["about:srcdoc", { origin: "null" }], ["about:blank"]]) {
    const other = chosen(url, extra);
    assert.deepEqual([other.typed, other.uploaded], ["email", undefined], url);
    assert.match(describeElement(other.element), /in a frame from /);
  }
  assert.equal(chosen("about:srcdoc", { origin: "https://shop.example" }).typed, "password");
});

test("a frame of another site cannot claim to be Business Central", () => {
  const app = (url) => mergeFrames([frameOf(0, "https://shop.example/", { role: "button", name: "Home" }), frameOf(2, url, { role: "button", name: "New" }, { app: "business-central" })]).app;
  assert.equal(app("https://evil.example/"), null);
  assert.equal(app("https://businesscentral.dynamics.com.evil.example/"), null);
  const portal = mergeFrames([frameOf(0, "https://portal.example/", { role: "button", name: "Home" }), frameOf(2, "https://bc.example/", { role: "button", name: "Post..." }, { app: "business-central" })]);
  const press = (goal) => chooseAction({ decision: { actions: [["click", 1]], clickTargets: [["f2_e1", 1]], clickNone: 0 }, obs: portal, meta: { allowedActions: [] }, blocked: new Set(), hash: "h", allInputs: {}, thr: {}, goal });
  assert.equal(press("Create an order"), null);
  assert.equal(press("Post the order")?.id, "f2_e1");
  assert.equal(app("https://shop.example/bc"), "business-central");
  assert.equal(app("https://businesscentral.dynamics.com/tenant"), "business-central");
});

test("a secret shown anywhere on the page is hidden, also when it is cut off", () => {
  const secret = "hunter2-long-secret";
  const obs = sanitizeObservation(
    {
      url: "https://shop.example/",
      title: secret,
      errors: [{ field: secret, row: 1, message: `bad ${secret}` }],
      elements: [{ id: "e1", role: "textbox", name: "Value", column: secret, row: 1, rowLabel: "Key / hunter2-lo…", value: "", href: `/x?p=${secret}`, options: [{ label: secret, value: "1" }] }],
    },
    [secret],
  );
  assert.ok(!JSON.stringify(obs).includes("hunter2"), JSON.stringify(obs));
  assert.equal(obs.elements[0].rowLabel, "Key / [secret]…");
  assert.equal(obs.elements[0].options[0].value, "1");
});

test("Business Central: with nothing left to type Jev's stop wins, and a started record is never left or repeated", () => {
  const button = (id, name) => ({ id, role: "button", name, clickable: true, inViewport: true });
  const obs = { ...sampleObs({ elements: [button("e1", "Create a new entry."), button("e2", "New"), button("e3", "Crea una nuova voce.")] }), app: "business-central" };
  const meta = { allowedActions: ["type", "stop", "click", "go_back"], urlInputKeys: [] };
  const base = { typeTargets: [["e9", 0.1]], typeNone: 0.9, typeValues: [["name", 0.8]], typeValueNone: 0.2, clickTargets: [["e1", 0.5], ["e2", 0.3], ["e3", 0.2]], clickNone: 0.1, selectTargets: [], navigateTargets: [], progress: null };
  const choose = (actions, more = {}) => chooseAction({ decision: { ...base, actions }, obs, meta, blocked: new Set(), hash: "h", allInputs: { name: "x" }, thr: DEFAULTS.thresholds, recordStarted: true, ...more });
  assert.equal(choose([["type", 0.53], ["stop", 0.4], ["click", 0.04], ["go_back", 0.03]]).kind, "stop");
  assert.equal(choose([["click", 0.6], ["go_back", 0.3]]), null);
  assert.equal(choose([["click", 0.6], ["go_back", 0.3]], { recordStarted: false }).id, "e1");
});
