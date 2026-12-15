// Extension backend: drives a tab of the user's own Chrome through the Jev Bridge extension
// (extension/ in the repo) instead of the DevTools protocol. It runs next to Claude in Chrome:
// Claude can open a tab with Claude in Chrome, hand it to jev_browse with `tab_id`, and continue in
// the same tab when the run returns. While Jev holds the tab it shows an overlay with a Stop button,
// and any real input in the tab (a person, or Claude in Chrome) ends Jev's lease immediately.
import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_BRIDGE_PORT, getBridge } from "../bridge.mjs";
import { ensureDir, expandHome, runId as makeRunId } from "../util.mjs";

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
  return new ExtensionDriver({ config, job, log, bridge: b });
}

export class ExtensionDriver {
  name = "extension";

  constructor({ config, job, log, bridge }) {
    this.config = config;
    this.job = job;
    this.log = log;
    this.bridge = bridge;
    this.leaseId = job.runId ?? makeRunId();
    this.tabId = null;
    this.createdByJev = false;
    this.aborted = null;
    this.onEvent = (event) => {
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
    const claimed = await this.bridge.call("claimTab", { runId: this.leaseId, tabId, url, active: this.job.activateTab ?? true }, this.config.loadTimeoutMs + 10_000);
    this.tabId = claimed.tabId;
    this.createdByJev = claimed.createdByJev;
    this.log(`${claimed.createdByJev ? "opened" : "leased"} tab ${claimed.tabId} (${claimed.url})`);
  }

  async navigate(url) {
    await this.#call("navigate", { url, timeoutMs: this.config.loadTimeoutMs }, this.config.loadTimeoutMs + 5000);
    await this.settle();
  }

  async observe(extra = {}) {
    return this.#call("observe", { opts: { ...this.config.observation, ...extra } });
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
    await this.#call("scroll", { direction });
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
    if (this.tabId === null) return;
    const keepTab = keep ?? (success ? this.config.extension?.keepOnSuccess !== false : this.config.extension?.keepOnFailure !== false);
    try {
      await this.bridge.call("releaseTab", { runId: this.leaseId, tabId: this.tabId, keep: keepTab }, 10_000);
    } catch (error) {
      this.log(`release failed: ${error.message}`);
    }
  }

  describe() {
    return { backend: "extension", tabId: this.tabId, borrowedTab: this.tabId !== null && !this.createdByJev, aborted: this.aborted };
  }
}
