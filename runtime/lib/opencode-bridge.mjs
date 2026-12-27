// Local bridge to the running OpenCode background service.
// Discovers url + password from ~/.local/state/opencode/service.json, talks to
// the HTTP API with Basic auth (opencode:<password>), normalizes sessions and
// messages for Lazy, and relays the server event stream.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class BridgeError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = "BridgeError";
    this.status = status;
  }
}

export function defaultServicePath() {
  const override = process.env.LAZY_SERVICE_JSON || process.env.OPENCODE_VOICE_SERVICE_JSON;
  if (override) return override;
  const home = os.homedir();
  if (process.platform === "win32") return path.join(home, ".local", "state", "opencode", "service.json");
  const xdg = process.env.XDG_STATE_HOME || path.join(home, ".local", "state");
  return path.join(xdg, "opencode", "service.json");
}

/** Event types forwarded to the UI (keeps the SSE stream small). */
export const FORWARD_EVENT_TYPES = new Set([
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.text.started",
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.started",
  "session.reasoning.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.inbox.delivered",
  "session.inbox.enqueued",
  "session.step.started",
  "session.step.ended",
  "session.retry.scheduled",
]);

const INPUT_KEYS = {
  shell: "command",
  bash: "command",
  read: "filePath",
  write: "filePath",
  edit: "filePath",
  glob: "pattern",
  grep: "pattern",
  webfetch: "url",
  task: "description",
};

export function summarizeToolInput(name, input) {
  if (!input || typeof input !== "object") return "";
  let key = INPUT_KEYS[name];
  if (!key) {
    key = ["command", "filePath", "path", "query", "pattern", "url", "description", "prompt"].find((k) => typeof input[k] === "string");
  }
  let value = key ? input[key] : null;
  if (value == null) {
    const first = Object.keys(input).find((k) => typeof input[k] === "string");
    value = first ? input[first] : null;
  }
  if (value == null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

export function normalizeSession(s) {
  return {
    id: s.id,
    title: s.title || "Untitled session",
    directory: s.location?.directory || null,
    agent: s.agent || null,
    created: s.time?.created ?? null,
    updated: s.time?.updated ?? null,
  };
}

export function normalizeMessages(data) {
  const out = [];
  for (const msg of Array.isArray(data) ? data : []) {
    if (!msg || !msg.type) continue;
    const created = msg.time?.created ?? null;
    if (msg.type === "user") {
      const text = String(msg.text ?? "").trim();
      if (text) out.push({ id: msg.id, role: "user", kind: "text", text, time: created });
      continue;
    }
    if (msg.type === "assistant") {
      const content = Array.isArray(msg.content) ? msg.content : [];
      content.forEach((part, idx) => {
        if (!part || !part.type) return;
        if (part.type === "text") {
          const text = String(part.text ?? "");
          if (text.trim()) out.push({ id: `${msg.id}:t${idx}`, role: "assistant", kind: "text", text, time: created });
        } else if (part.type === "tool") {
          const state = part.state || {};
          out.push({
            id: `${msg.id}:x${idx}`,
            role: "assistant",
            kind: "tool",
            tool: part.name || "tool",
            status: state.status || "completed",
            summary: summarizeToolInput(part.name, state.input),
            time: created,
            callID: part.id || null,
          });
        }
      });
    }
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class OpenCodeBridge extends EventEmitter {
  constructor({ log = () => {}, servicePath = defaultServicePath(), directory = process.cwd() } = {}) {
    super();
    this.log = log;
    this.servicePath = servicePath;
    this.directory = directory;
    this.connected = false;
    this._svc = null;
    this._svcAt = 0;
    this._abort = null;
    this._stopped = false;
    this._loop = null;
  }

  readService() {
    if (this._svc && Date.now() - this._svcAt < 1500) return this._svc;
    this._svcAt = Date.now();
    try {
      const raw = JSON.parse(fs.readFileSync(this.servicePath, "utf8"));
      if (!raw || typeof raw.url !== "string" || !raw.url) throw new Error("invalid service.json");
      this._svc = {
        url: String(raw.url).replace(/\/+$/, ""),
        password: String(raw.password ?? ""),
        version: String(raw.version ?? ""),
      };
    } catch {
      this._svc = null;
    }
    return this._svc;
  }

  service() {
    const svc = this.readService();
    return svc ? { url: svc.url, version: svc.version } : null;
  }

  #auth(svc) {
    return "Basic " + Buffer.from("opencode:" + svc.password).toString("base64");
  }

  async request(method, pathname, body, { timeoutMs = 30_000 } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const svc = this.readService();
      if (!svc) throw new BridgeError("OpenCode service not found — is OpenCode running?", 503);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(svc.url + pathname, {
          method,
          headers: {
            authorization: this.#auth(svc),
            accept: "application/json",
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: ctrl.signal,
        });
        const text = await res.text();
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {}
        if (!res.ok) {
          const msg = json?.message || json?.error || text.slice(0, 240) || `HTTP ${res.status}`;
          throw new BridgeError(`${json?._tag ? json._tag + ": " : ""}${msg}`, res.status);
        }
        return json;
      } catch (err) {
        if (err instanceof BridgeError) throw err;
        lastErr = err;
        // service.json may be stale after an OpenCode restart: re-read and retry once
        this._svc = null;
        this._svcAt = 0;
        if (attempt === 0) await sleep(150);
      } finally {
        clearTimeout(timer);
      }
    }
    const reason = lastErr?.name === "AbortError" ? "timed out" : lastErr?.message || String(lastErr);
    throw new BridgeError(`OpenCode request failed: ${reason}`, 502);
  }

  async listSessions({ limit = 24 } = {}) {
    const n = Math.max(1, Math.min(100, Number(limit) || 24));
    const res = await this.request("GET", `/api/session?limit=${n}`);
    const data = Array.isArray(res?.data) ? res.data : [];
    return data.map(normalizeSession);
  }

  async createSession({ directory, title } = {}) {
    const body = {};
    if (title) body.title = String(title).slice(0, 120);
    const dir = typeof directory === "string" && directory.trim() ? directory.trim() : this.directory;
    if (dir) body.location = { directory: dir };
    const res = await this.request("POST", "/api/session", body);
    const s = res?.data ?? res;
    if (!s || !s.id) throw new BridgeError("OpenCode returned no session", 502);
    return normalizeSession(s);
  }

  async getMessages(sessionID) {
    const res = await this.request("GET", `/api/session/${encodeURIComponent(sessionID)}/message?limit=100&order=asc`);
    return normalizeMessages(res?.data ?? []);
  }

  async prompt(sessionID, text) {
    return this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text: String(text) });
  }

  async interrupt(sessionID) {
    return this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/interrupt`, {});
  }

  async command(sessionID, name, text) {
    return this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/command`, { name: String(name), text: String(text ?? "") });
  }

  // ---------- upstream event stream ----------
  start() {
    if (this._loop) return;
    this._stopped = false;
    this._loop = this.#run();
  }

  stop() {
    this._stopped = true;
    try {
      this._abort?.abort();
    } catch {}
  }

  #setConnected(value) {
    if (this.connected === value) return;
    this.connected = value;
    this.emit("connection", value);
  }

  async #run() {
    while (!this._stopped) {
      const svc = this.readService();
      if (!svc) {
        this.#setConnected(false);
        await sleep(2500);
        continue;
      }
      const ctrl = new AbortController();
      this._abort = ctrl;
      try {
        const res = await fetch(svc.url + "/api/event", {
          headers: { authorization: this.#auth(svc), accept: "text/event-stream" },
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) throw new Error(`event stream HTTP ${res.status}`);
        this.#setConnected(true);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!this._stopped) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let match;
          while ((match = /\r?\n\r?\n/.exec(buffer))) {
            const block = buffer.slice(0, match.index);
            buffer = buffer.slice(match.index + match[0].length);
            const dataLines = block
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart());
            if (!dataLines.length) continue;
            let ev;
            try {
              ev = JSON.parse(dataLines.join("\n"));
            } catch {
              continue;
            }
            if (ev && typeof ev.type === "string" && FORWARD_EVENT_TYPES.has(ev.type)) this.emit("event", ev);
          }
        }
      } catch {
        // connection dropped / aborted
      } finally {
        this._abort = null;
      }
      this.#setConnected(false);
      if (!this._stopped) await sleep(2000);
    }
    this._loop = null;
  }
}
