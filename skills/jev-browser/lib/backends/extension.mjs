// Extension backend: drives a tab of the user's own Chrome through the Jev Bridge extension
// (extension/ in the repo) instead of the DevTools protocol. It runs next to Claude in Chrome:
// Claude can open a tab with Claude in Chrome, hand it to jev_browse with `tab_id`, and continue in
// the same tab when the run returns. While Jev holds the tab it shows an overlay with a Stop button,
// and any real input in the tab (a person, or Claude in Chrome) ends Jev's lease immediately.
import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_BRIDGE_PORT, getBridge } from "../bridge.mjs";
import { dialogObservation, mergeFrames } from "../observe.mjs";
import { ensureDir, expandHome, runId as makeRunId } from "../util.mjs";

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_CHOICES = 254;
const MIME_TYPES = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml", ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".xml": "application/xml", ".zip": "application/zip", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };

export class JevAbortedError extends Error {
  constructor(reason) {
    super(`Jev stopped: ${reason}`);
    this.code = "EJEV_ABORTED";
    this.reason = reason;
  }
}

export async function createExtensionDriver({ config, job, log = () => {}, bridge } = {}) {
  const ext = config.extension ?? {};
  const b = bridge ?? (await getBridge({ port: ext.port ?? DEFAULT_BRIDGE_PORT, tokenFile: ext.tokenFile ? expandHome(ext.tokenFile) : undefined, log }));
  if (!b.connected) log("waiting for the Jev Bridge extension to connect…");
  const peer = await b.waitForExtension(ext.connectTimeoutMs ?? 35_000);
  log(`Jev Bridge extension v${peer.version ?? "?"} connected`);
  if (/^0\.[12]\./.test(peer.version ?? "")) {
    throw Object.assign(new Error(`the Jev Bridge extension in Chrome is the old v${peer.version}: open chrome://extensions and press Reload on Jev Bridge (edge://extensions in Edge)`), { code: "EBRIDGE_OLD_EXTENSION" });
  }
  return new ExtensionDriver({ config, job, log, bridge: b });
}

export class ExtensionDriver {
  name = "extension";
  capabilities = { hover: true, upload: true, drag: true, keys: true, moreElements: true, pages: true };

  constructor({ config, job, log, bridge }) {
    this.config = config;
    this.job = job;
    this.log = log;
    this.bridge = bridge;
    this.leaseId = job.runId ?? makeRunId();
    this.tabId = null;
    this.createdByJev = false;
    this.aborted = null;
    this.openedTabs = [];
    this.scrollFrameId = 0;
    this.onEvent = (event) => {
      if (event.event === "tab" && event.runId === this.leaseId) {
        this.tabId = event.tabId;
        if (event.closed) this.openedTabs = this.openedTabs.filter((id) => id !== event.closed);
        else this.openedTabs.push(event.tabId);
        this.log(event.closed ? `tab ${event.closed} closed, back in tab ${event.tabId}` : `following new tab ${event.tabId}`);
      }
      if (event.event === "abort" && event.runId === this.leaseId && !this.aborted) {
        this.aborted = event.reason ?? "the lease ended";
        this.log(`lease ended by the extension: ${this.aborted}`);
      }
    };
    this.bridge.on("event", this.onEvent);
  }

  async #call(cmd, args = {}, timeoutMs = 30_000) {
    if (this.aborted) throw new JevAbortedError(this.aborted);
    try {
      return await this.bridge.call(cmd, { runId: this.leaseId, tabId: this.tabId, ...args }, timeoutMs);
    } catch (error) {
      if (this.aborted) throw new JevAbortedError(this.aborted);
      if (error.code === "EJEV_ABORTED") throw new JevAbortedError(error.message);
      throw error;
    }
  }

  async start({ url } = {}) {
    const tabId = this.job.tabId ?? null;
    if (tabId === null && !url) throw new Error("the extension backend needs a start URL (url) or an existing tab (tab_id)");
    this.claiming = true;
    const claimed = await this.bridge.call("claimTab", { runId: this.leaseId, tabId, url, active: this.job.activateTab ?? true, trustedInput: this.config.extension?.trustedInput !== false }, this.config.loadTimeoutMs + 10_000);
    this.tabId = claimed.tabId;
    this.createdByJev = claimed.createdByJev;
    this.log(`${claimed.createdByJev ? "opened" : "leased"} tab ${claimed.tabId} (${claimed.url})`);
    if (claimed.inputNote) this.log(`real input is not available, using synthetic events: ${claimed.inputNote}`);
    this.borrowedTabId = claimed.createdByJev ? null : claimed.tabId;
    await this.settle();
  }

  async navigate(url) {
    await this.#call("navigate", { url, timeoutMs: this.config.loadTimeoutMs }, this.config.loadTimeoutMs + 5000);
    await this.settle();
  }

  async observe(extra = {}) {
    const { offset = 0, ...rest } = extra;
    const opts = { ...this.config.observation, ...rest };
    const maxCandidates = Math.min(MAX_CHOICES, this.config.extension?.maxCandidates ?? opts.maxCandidates);
    const seen = await this.#call("observe", { opts: { ...opts, maxCandidates: offset + maxCandidates } });
    if (seen.javascriptDialog) return dialogObservation(seen);
    if (!seen.frames) return seen;
    const merged = mergeFrames(seen.frames, { ...opts, maxCandidates, offset });
    this.scrollFrameId = merged.scrollFrameId;
    return merged;
  }

  async click(id) {
    await this.#call("click", { id, timeoutMs: this.config.loadTimeoutMs }, this.config.loadTimeoutMs + 5000);
  }

  async type(id, text, { submit } = {}) {
    const result = await this.#call("type", { id, text, submit: Boolean(submit), timeoutMs: this.config.loadTimeoutMs }, this.config.loadTimeoutMs + 5000);
    if (!result?.focused && !submit) throw new Error(`could not focus element ${id}`);
  }

  async select(id, value) {
    await this.#call("select", { id, value });
  }

  async scroll(direction) {
    await this.#call("scroll", { direction, frameId: this.scrollFrameId });
  }

  async hover(id) {
    await this.#call("hover", { id });
  }

  async pressKey(key) {
    await this.#call("pressKey", { key, timeoutMs: this.config.loadTimeoutMs }, this.config.loadTimeoutMs + 5000);
  }

  /** Search Business Central for a page by name; the results are listed on the next observation. */
  async tellMe(text) {
    await this.#call("tellMe", { text });
  }

  async drag(id, targetId) {
    await this.#call("drag", { id, targetId });
  }

  async upload(id, file) {
    const { size } = await fs.stat(file);
    if (size > MAX_UPLOAD_BYTES) throw new Error(`${path.basename(file)} is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
    const base64 = (await fs.readFile(file)).toString("base64");
    const type = MIME_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
    await this.#call("upload", { id, files: [{ name: path.basename(file), type, base64 }] }, 60_000);
  }

  async back() {
    await this.#call("back", { timeoutMs: this.config.loadTimeoutMs }, this.config.loadTimeoutMs + 5000);
  }

  async wait(ms) {
    if (this.aborted) throw new JevAbortedError(this.aborted);
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async settle() {
    await this.#call("settle", { settleMs: this.config.settleMs, timeoutMs: this.config.loadTimeoutMs }, this.config.loadTimeoutMs + 5000);
  }

  async historyLength() {
    try {
      return await this.#call("historyLength");
    } catch (error) {
      if (error.code === "EJEV_ABORTED") throw error;
      return 1;
    }
  }

  async screenshot(file) {
    const { base64 } = await this.#call("screenshot");
    await ensureDir(path.dirname(file));
    await fs.writeFile(file, Buffer.from(base64, "base64"));
    return file;
  }

  /**
   * End the lease. A borrowed tab (tab_id) always stays open so Claude in Chrome can continue in
   * it; a tab Jev opened stays open on success (like the other backends) unless keep is false.
   */
  async finish({ success, keep } = {}) {
    this.bridge.off("event", this.onEvent);
    if (!this.claiming) return;
    const keepTab = keep ?? (success ? this.config.extension?.keepOnSuccess !== false : this.config.extension?.keepOnFailure !== false);
    try {
      await this.bridge.call("releaseTab", { runId: this.leaseId, tabId: this.tabId, keep: keepTab }, 10_000);
    } catch (error) {
      this.log(`release failed: ${error.message}`);
    }
  }

  describe() {
    return { backend: "extension", tabId: this.tabId, borrowedTab: this.tabId !== null && !this.createdByJev, ...(this.openedTabs.length ? { borrowedTabId: this.borrowedTabId, openedTabs: this.openedTabs } : {}), aborted: this.aborted };
  }
}
