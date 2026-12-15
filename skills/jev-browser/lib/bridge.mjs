// Local bridge between this process and the Jev Bridge Chrome extension (extension/ in the repo).
// A zero-dependency WebSocket server on 127.0.0.1: the extension connects out to it, proves it
// knows the pairing token, and then executes the commands the extension backend sends.
//
// Security model: loopback only, Origin must be a chrome-extension:// URL (a web page cannot open
// the socket as an extension), and both sides prove with an HMAC over fresh nonces and the port that
// they know the pairing token stored with mode 0600 in the user's config directory.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const BRIDGE_PROTOCOL = 2;
export const DEFAULT_BRIDGE_PORT = 47615;
/** Each jev-browser process takes the first free port of this range; the extension connects to all. */
export const BRIDGE_PORT_SPAN = 5;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function bridgeTokenPath(home = os.homedir()) {
  return path.join(home, ".config", "jev-browser", "bridge-token");
}

/** Read the pairing token, creating it (0600) on first use. */
export async function ensureBridgeToken(file = bridgeTokenPath()) {
  try {
    const existing = (await fs.readFile(file, "utf8")).trim();
    if (/^[0-9a-f]{32,}$/.test(existing)) return existing;
  } catch {
    /* create below */
  }
  const token = randomBytes(24).toString("hex");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${token}\n`, { mode: 0o600 });
  return token;
}

/**
 * Proof that `role` ("bridge" or "extension") knows the token. The port is part of it, so a process
 * on another port cannot relay the handshake of a real bridge.
 */
export function bridgeProof(token, role, port, extensionNonce, bridgeNonce) {
  return createHmac("sha256", token).update([role, port, extensionNonce, bridgeNonce].join("|")).digest("hex");
}

/** Encode one unmasked server-to-client frame (FIN set). */
export function encodeFrame(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

/** Incremental parser for client frames (masked, possibly fragmented). */
export class FrameParser {
  constructor(onMessage, { maxBytes = 32 * 1024 * 1024 } = {}) {
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;
    this.onMessage = onMessage;
    this.maxBytes = maxBytes;
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxBytes)) throw new Error("frame too large");
        length = Number(big);
        offset = 10;
      }
      if (length > this.maxBytes) throw new Error("frame too large");
      const maskBytes = masked ? 4 : 0;
      if (this.buffer.length < offset + maskBytes + length) return;
      const mask = masked ? this.buffer.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(this.buffer.subarray(offset + maskBytes, offset + maskBytes + length));
      if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      this.buffer = this.buffer.subarray(offset + maskBytes + length);

      if (opcode >= 0x8) {
        this.onMessage(opcode, payload); // control frames are never fragmented
        continue;
      }
      if (opcode !== 0x0) {
        this.fragments = [];
        this.fragmentOpcode = opcode;
      }
      this.fragments.push(payload);
      if (fin) {
        const whole = Buffer.concat(this.fragments);
        const op = this.fragmentOpcode ?? opcode;
        this.fragments = [];
        this.fragmentOpcode = null;
        this.onMessage(op, whole);
      }
    }
  }
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * The server side of the bridge. One extension connection at a time (the newest authenticated
 * connection replaces the previous one). Emits "connected", "disconnected" and "event".
 */
export class JevBridge extends EventEmitter {
  constructor({ port = DEFAULT_BRIDGE_PORT, host = "127.0.0.1", token, log = () => {} } = {}) {
    super();
    if (!token) throw new Error("JevBridge needs a pairing token");
    this.port = port;
    this.host = host;
    this.token = token;
    this.log = log;
    this.server = null;
    this.socket = null;
    this.peer = null; // { version, extensionId, userAgent }
    this.nextId = 0;
    this.pending = new Map();
  }

  get connected() {
    return Boolean(this.socket && this.peer);
  }

  async listen() {
    this.server = http.createServer((req, res) => {
      res.writeHead(426, { "content-type": "text/plain" });
      res.end("jev-browser bridge: WebSocket only\n");
    });
    this.server.on("upgrade", (req, socket) => this.#upgrade(req, socket));
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server.off("listening", onListening);
        if (error.code === "EADDRINUSE") {
          reject(Object.assign(new Error(`port ${this.port} is in use: another process already listens there.`), { code: "EBRIDGE_PORT_IN_USE" }));
        } else reject(error);
      };
      const onListening = () => {
        this.server.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.port, this.host);
    });
    this.server.unref(); // never keep a CLI run alive just for the bridge
    this.port = this.server.address().port;
    this.log(`extension bridge listening on ws://${this.host}:${this.port}`);
    return this;
  }

  #upgrade(req, socket) {
    const origin = String(req.headers.origin ?? "");
    const key = req.headers["sec-websocket-key"];
    const reject = (status, reason) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${reason}\n`);
    };
    if (new URL(req.url, "http://x").pathname !== "/jev-bridge") return reject("404 Not Found", "unknown path");
    if (!/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return reject("403 Forbidden", "only the Jev Bridge extension may connect");
    if (!key || String(req.headers.upgrade ?? "").toLowerCase() !== "websocket") return reject("400 Bad Request", "not a websocket upgrade");
    const accept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
    socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
    socket.setNoDelay(true);
    socket.unref();

    let authenticated = false;
    let hello = null;
    const nonce = randomBytes(24).toString("hex");
    const helloTimer = setTimeout(() => socket.destroy(), 5000);
    helloTimer.unref();
    const send = (obj) => socket.write(encodeFrame(JSON.stringify(obj)));
    const parser = new FrameParser((opcode, payload) => {
      if (opcode === 0x8) return socket.end(encodeFrame(Buffer.alloc(0), 0x8));
      if (opcode === 0x9) return socket.write(encodeFrame(payload, 0xa));
      if (opcode !== 0x1) return;
      let message;
      try {
        message = JSON.parse(payload.toString("utf8"));
      } catch {
        return;
      }
      if (!authenticated) {
        if (!hello) {
          if (message.type !== "hello") return socket.destroy();
          if (message.protocol !== BRIDGE_PROTOCOL || !message.nonce) {
            this.log(`extension rejected: protocol ${message.protocol}; reload Jev Bridge in chrome://extensions`);
            send({ type: "rejected", reason: `protocol ${message.protocol} != ${BRIDGE_PROTOCOL}; update the extension or the skill` });
            socket.end();
            return;
          }
          hello = message;
          send({ type: "challenge", nonce, proof: bridgeProof(this.token, "bridge", this.port, hello.nonce, nonce) });
          return;
        }
        if (message.type !== "auth" || !safeEqual(message.proof, bridgeProof(this.token, "extension", this.port, hello.nonce, nonce))) {
          this.log("extension rejected: wrong or missing pairing token");
          send({ type: "rejected", reason: "bad-token" });
          socket.end(encodeFrame(Buffer.from([0x0f, 0xa1]), 0x8));
          return;
        }
        clearTimeout(helloTimer);
        authenticated = true;
        this.#adopt(socket, { version: hello.version ?? null, extensionId: origin.slice("chrome-extension://".length), userAgent: hello.userAgent ?? null });
        send({ type: "welcome", protocol: BRIDGE_PROTOCOL });
        return;
      }
      this.#onMessage(message, send);
    });
    socket.on("data", (chunk) => {
      try {
        parser.push(chunk);
      } catch (error) {
        this.log(`bridge frame error: ${error.message}`);
        socket.destroy();
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(helloTimer);
      if (this.socket === socket) this.#drop("extension disconnected");
    });
  }

  #adopt(socket, peer) {
    if (this.socket && this.socket !== socket) {
      const old = this.socket;
      this.socket = null;
      this.#failPending("replaced by a newer extension connection");
      old.destroy();
    }
    this.socket = socket;
    this.peer = peer;
    this.log(`extension connected (${peer.extensionId}, v${peer.version ?? "?"})`);
    this.emit("connected", peer);
  }

  #drop(reason) {
    this.socket = null;
    this.peer = null;
    this.#failPending(reason);
    this.log(reason);
    this.emit("disconnected", reason);
  }

  #failPending(reason) {
    for (const { reject } of this.pending.values()) reject(Object.assign(new Error(reason), { code: "EBRIDGE_DISCONNECTED" }));
    this.pending.clear();
  }

  #onMessage(message, send) {
    if (message.type === "ping") return send({ type: "pong" });
    if (message.type === "result" && this.pending.has(message.id)) {
      const { resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.ok) resolve(message.result ?? null);
      else reject(Object.assign(new Error(message.error ?? "extension command failed"), { code: message.code ?? "EBRIDGE_COMMAND" }));
      return;
    }
    if (message.type === "event") this.emit("event", message);
  }

  /** Wait until an authenticated extension is connected. */
  async waitForExtension(timeoutMs = 35_000) {
    if (this.connected) return this.peer;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off("connected", onConnected);
        reject(Object.assign(new Error(`the Jev Bridge extension did not connect within ${Math.round(timeoutMs / 1000)}s. Check that it is installed and enabled in Chrome, and that its options page shows the pairing token from \`jev-browser bridge-token\` and port ${this.port}.`), { code: "EBRIDGE_NO_EXTENSION" }));
      }, timeoutMs);
      const onConnected = (peer) => {
        clearTimeout(timer);
        resolve(peer);
      };
      this.once("connected", onConnected);
    });
  }

  /** Send one command to the extension and wait for its result. */
  call(cmd, args = {}, timeoutMs = 30_000) {
    if (!this.connected) return Promise.reject(Object.assign(new Error("the Jev Bridge extension is not connected"), { code: "EBRIDGE_DISCONNECTED" }));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`extension command ${cmd} timed out after ${timeoutMs}ms`), { code: "EBRIDGE_TIMEOUT" }));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.socket.write(encodeFrame(JSON.stringify({ type: "call", id, cmd, args })));
    });
  }

  async close() {
    this.#failPending("bridge closed");
    this.socket?.destroy();
    this.socket = null;
    this.peer = null;
    if (this.server) await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }
}

// One bridge per port per process: the MCP server keeps it open between tool calls, so the
// extension stays connected and later runs start immediately.
const bridges = new Map();

export async function getBridge({ port = DEFAULT_BRIDGE_PORT, tokenFile, log = () => {} } = {}) {
  const key = String(port);
  if (!bridges.has(key)) {
    const promise = (async () => {
      const token = await ensureBridgeToken(tokenFile);
      for (let offset = 0; offset < BRIDGE_PORT_SPAN; offset += 1) {
        const bridge = new JevBridge({ port: port + offset, token, log });
        try {
          return await bridge.listen();
        } catch (error) {
          if (error.code !== "EBRIDGE_PORT_IN_USE") throw error;
        }
      }
      throw Object.assign(new Error(`ports ${port}-${port + BRIDGE_PORT_SPAN - 1} are all in use: ${BRIDGE_PORT_SPAN} jev-browser processes already own an extension bridge. Stop one of them.`), { code: "EBRIDGE_PORT_IN_USE" });
    })();
    bridges.set(key, promise);
    promise.catch(() => bridges.delete(key));
  }
  const bridge = await bridges.get(key);
  bridge.log = log;
  return bridge;
}

export async function closeAllBridges() {
  const all = [...bridges.values()];
  bridges.clear();
  await Promise.allSettled(all.map(async (p) => (await p).close()));
}

