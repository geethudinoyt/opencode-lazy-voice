#!/usr/bin/env node
// Lazy local voice + call daemon.
// Loopback-only HTTP service that:
//   - queues and speaks text through OS-native TTS (SAPI) or optional local Piper voices
//   - keeps per-session voice/mode preferences and strict FIFO speech ordering
//   - tracks an active voice-call session (only that session is force-spoken automatically)
//   - transcribes microphone audio locally through Hex (`hex transcribe`)
//   - bridges to the local OpenCode service (sessions, prompts, events via SSE)
// No dependencies, no API keys, no cloud.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  APP,
  VERSION,
  clampInt,
  dataDir,
  ensureDataDir,
  loadConfig,
  logPath,
  normalizeSpeakMode,
  resolvePort,
  saveConfig,
} from "../lib/config.mjs";
import { sanitizeForSpeech } from "../lib/sanitize.mjs";
import { SapiEngine, PiperEngine } from "../lib/engines.mjs";
import { detectHex, transcribeWithHex } from "../lib/stt.mjs";
import { OpenCodeBridge, BridgeError } from "../lib/opencode-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
ensureDataDir();
let cfg = loadConfig();
const PORT = resolvePort(cfg);
const HOST = "127.0.0.1";
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

// ---------- logging ----------
function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  try {
    const file = logPath();
    try {
      const st = fs.statSync(file);
      if (st.size > 2 * 1024 * 1024) fs.renameSync(file, `${file}.old`);
    } catch {}
    fs.appendFileSync(file, line + "\n", "utf8");
  } catch {}
  try {
    console.log(line);
  } catch {}
}

// ---------- state ----------
const state = {
  current: null,
  queue: [],
  seen: new Map(), // eventID -> timestamp
  nextId: 1,
  lastActivity: Date.now(),
  callSessionID: null, // session currently in a voice call (only it auto-speaks during a call)
  stats: { requests: 0, spoken: 0, completed: 0, skipped: 0, duplicates: 0, stopped: 0, errors: 0, dropped: 0 },
  recent: [],
};

const sseClients = new Set();
let shuttingDown = false;

// ---------- engines ----------
const engines = {
  sapi: new SapiEngine({ log }),
  piper: new PiperEngine({ rootDir: ROOT, extraRoots: [path.join(dataDir(), "piper")], log }),
};
const engineKind = { sapi: "windows-sapi", piper: "piper-local" };

function activeEngineEntry() {
  const wantsPiper = (cfg.voice && cfg.voice.startsWith("piper:")) || (cfg.ttsEngine === "piper" && !cfg.voice);
  if (wantsPiper && engines.piper.available) return { key: "piper", engine: engines.piper };
  return { key: "sapi", engine: engines.sapi };
}

function piperVoiceNameFor(voiceCfg) {
  if (voiceCfg && voiceCfg.startsWith("piper:")) {
    const name = voiceCfg.slice(6);
    if (engines.piper.voices.some((v) => v.name === name)) return name;
  }
  return engines.piper.voices[0]?.name || "";
}

function allVoices() {
  const list = [];
  for (const v of engines.sapi.voices || []) list.push({ id: v, engine: "sapi", label: v, name: v });
  for (const v of engines.piper.voices || []) list.push({ id: v.id, engine: "piper", label: v.label, name: v.name, gender: v.gender });
  return list;
}

function effectiveVoiceLabel() {
  const active = activeEngineEntry();
  if (active.key === "piper") {
    const name = piperVoiceNameFor(cfg.voice);
    return engines.piper.voices.find((v) => v.name === name)?.id || name || "piper";
  }
  return cfg.voice || "system default";
}

// Resolve voice/rate/volume + engine for one session's reply. A per-session
// override (cfg.sessionPrefs[sessionID]) wins over the global setting.
function speechConfigFor(sessionID) {
  const pref = sessionID && cfg.sessionPrefs ? cfg.sessionPrefs[sessionID] : null;
  const hasVoice = !!pref && Object.prototype.hasOwnProperty.call(pref, "voice");
  const voiceCfg = hasVoice ? pref.voice : cfg.voice || "";
  const rate = pref && Number.isFinite(pref.rate) ? pref.rate : cfg.rate;
  const volume = pref && Number.isFinite(pref.volume) ? pref.volume : cfg.volume;
  const wantsPiper = (voiceCfg.startsWith("piper:") || (!voiceCfg && !hasVoice && cfg.ttsEngine === "piper")) && engines.piper.available;
  const engineKey = wantsPiper ? "piper" : "sapi";
  const voiceName = engineKey === "piper" ? piperVoiceNameFor(voiceCfg) : voiceCfg && !voiceCfg.startsWith("piper:") ? voiceCfg : "";
  // Reply mode: a per-session override wins over the global auto/manual setting.
  const speakMode = (pref && pref.speakMode) || cfg.speakMode || "auto";
  return { engineKey, voiceCfg, voiceName, rate, volume, speakMode };
}

function pruneSeen() {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [key, ts] of state.seen) {
    if (ts < cutoff) state.seen.delete(key);
    else break;
  }
  while (state.seen.size > 2000) {
    const first = state.seen.keys().next().value;
    state.seen.delete(first);
  }
}

function publicStatus() {
  const cur = state.current;
  const active = activeEngineEntry();
  return {
    ok: true,
    app: APP,
    version: VERSION,
    pid: process.pid,
    platform: process.platform,
    port: PORT,
    engine: active.engine.kind,
    engineReady: active.engine.ready === true,
    engineKey: active.key,
    engines: {
      sapi: { kind: engineKind.sapi, ready: engines.sapi.ready === true, voices: engines.sapi.voices || [] },
      piper: {
        kind: engineKind.piper,
        available: engines.piper.available === true,
        ready: engines.piper.ready === true,
        voices: (engines.piper.voices || []).map((v) => ({ id: v.id, name: v.name, label: v.label, gender: v.gender, quality: v.quality })),
      },
    },
    voices: allVoices().map((v) => v.id),
    enabled: cfg.enabled,
    speakMode: cfg.speakMode,
    callSessionID: state.callSessionID,
    speaking: !!cur,
    current: cur
      ? {
          id: cur.id,
          source: cur.source,
          sessionID: cur.sessionID,
          messageID: cur.messageID || null,
          chars: cur.chars,
          preview: cur.preview,
          startedAt: cur.spokeAt || cur.startedAt,
          voice: cur.voice || null,
          engine: cur.engineKey || null,
        }
      : null,
    queued: state.queue.length,
    queueSessionIDs: state.queue.map((j) => j.sessionID || null),
    queueMessageIDs: state.queue.map((j) => j.messageID || null),
    voice: effectiveVoiceLabel(),
    configuredVoice: cfg.voice,
    sessionPrefs: cfg.sessionPrefs || {},
    ttsEngine: active.key,
    rate: cfg.rate,
    volume: cfg.volume,
    stripCode: cfg.stripCode,
    announceCode: cfg.announceCode,
    maxChars: cfg.maxChars,
    idleExitMinutes: cfg.idleExitMinutes,
    chimes: cfg.chimes !== false,
    stt: { engine: "hex", available: sttInfo.available, version: sttInfo.version, error: sttInfo.error },
    opencode: { connected: bridge.connected, version: bridge.service()?.version ?? null, directory: ROOT },
    stats: state.stats,
    recent: state.recent.slice(-10),
  };
}

// ---------- SSE broadcast ----------
function writeSse(res, payload) {
  try {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  } catch {}
}

function broadcast(source, type, data) {
  if (!sseClients.size) return;
  const payload = { source, type, data };
  for (const res of sseClients) writeSse(res, payload);
}

function speechSnapshot() {
  const job = state.current;
  const active = activeEngineEntry();
  return {
    speaking: !!job,
    queued: state.queue.length,
    enabled: cfg.enabled,
    speakMode: cfg.speakMode,
    callSessionID: state.callSessionID,
    engine: active.key,
    voice: effectiveVoiceLabel(),
    rate: cfg.rate,
    volume: cfg.volume,
    sessionPrefs: cfg.sessionPrefs || {},
    queueSessionIDs: state.queue.map((j) => j.sessionID || null),
    queueMessageIDs: state.queue.map((j) => j.messageID || null),
    current: job
      ? {
          id: job.id,
          sessionID: job.sessionID,
          messageID: job.messageID || null,
          source: job.source,
          chars: job.chars,
          preview: job.preview,
          startedAt: job.spokeAt || job.startedAt,
          voice: job.voice || null,
          engine: job.engineKey || null,
        }
      : null,
  };
}

function broadcastSpeech(type = "speech.state") {
  broadcast("speech", type, speechSnapshot());
}

// ---------- speech queue ----------
function pump() {
  if (shuttingDown) return;
  if (state.current) return;
  const job = state.queue[0];
  if (!job) return;
  const eng = engines[job.engineKey] || engines.sapi;
  if (!eng.ready) return;
  state.queue.shift();
  state.current = job;
  job.startedAt = Date.now();
  let accepted = false;
  try {
    accepted = eng.speak({ id: job.id, text: job.text, voice: job.voiceName, rate: job.rate, volume: job.volume });
  } catch (err) {
    finishJob(job.id, "error", String(err?.message || err), job.engineKey);
    return;
  }
  if (!accepted) {
    state.current = null;
    state.queue.unshift(job);
    return;
  }
  log(
    `speak #${job.id} source=${job.source} engine=${job.engineKey} voice=${job.voiceName || "default"} chars=${job.chars} session=${job.sessionID || "-"} preview=${JSON.stringify(job.preview.slice(0, 70))}`,
  );
  broadcastSpeech("speech.queued");
}

function finishJob(id, status, detail, engineKey) {
  const job = state.current;
  if (!job || job.id !== id) return;
  if (engineKey && job.engineKey && engineKey !== job.engineKey) return;
  if (job.cancelTimer) clearTimeout(job.cancelTimer);
  state.current = null;
  const now = Date.now();
  const ms = now - (job.spokeAt || job.startedAt || now);
  if (status === "done") {
    state.stats.spoken++;
    state.stats.completed += job.chars;
  } else if (status === "error") {
    state.stats.errors++;
  }
  const defaultVoice =
    job.engineKey === "piper"
      ? piperVoiceNameFor(job.voiceCfg || cfg.voice)
      : job.voiceCfg && !job.voiceCfg.startsWith("piper:")
        ? job.voiceCfg
        : job.voiceName || "system default";
  const entry = {
    id: job.id,
    at: new Date(now).toISOString(),
    source: job.source,
    sessionID: job.sessionID,
    messageID: job.messageID || null,
    preview: job.preview,
    chars: job.chars,
    ms,
    status,
    engine: job.engineKey || null,
    voice: job.voice || defaultVoice,
  };
  if (detail) entry.detail = String(detail).slice(0, 200);
  state.recent.push(entry);
  if (state.recent.length > 20) state.recent.shift();
  log(`#${job.id} ${status}${detail ? ` (${String(detail).slice(0, 120)})` : ""} in ${ms}ms`);
  broadcastSpeech(status === "error" ? "speech.error" : status === "cancelled" ? "speech.cancelled" : "speech.done");
  pump();
}

function cancelCurrent(reason) {
  const job = state.current;
  if (!job) return false;
  state.stats.stopped++;
  job.cancelReason = reason || "stop";
  try {
    engines[job.engineKey || "sapi"].stop();
  } catch {}
  const id = job.id;
  if (job.cancelTimer) clearTimeout(job.cancelTimer);
  job.cancelTimer = setTimeout(() => {
    if (state.current && state.current.id === id) finishJob(id, "cancelled", job.cancelReason, job.engineKey);
  }, 1200);
  if (job.cancelTimer.unref) job.cancelTimer.unref();
  return true;
}

function stopJobs({ sessionID, reason } = {}) {
  let stopped = false;
  let cleared = 0;
  if (sessionID) {
    const keep = [];
    for (const job of state.queue) {
      if (job.sessionID === sessionID) cleared++;
      else keep.push(job);
    }
    state.queue = keep;
    if (state.current && state.current.sessionID === sessionID) {
      stopped = cancelCurrent(reason || "session-stop");
    }
  } else {
    cleared = state.queue.length;
    state.queue = [];
    if (state.current) stopped = cancelCurrent(reason || "stop");
  }
  if (stopped || cleared) {
    log(`stop reason=${reason || "stop"} session=${sessionID || "all"} stopped=${stopped} cleared=${cleared}`);
    broadcastSpeech("speech.state");
  }
  return { stopped, cleared };
}

function enqueueSpeech(body) {
  const source = typeof body.source === "string" && body.source ? body.source.slice(0, 40) : "api";
  const sessionID = typeof body.sessionID === "string" ? body.sessionID : null;
  const auto = body.auto === true; // automated reply speech (server plugin). Manual clicks omit this.
  const force = body.force === true;
  const inCall = !!(state.callSessionID && sessionID === state.callSessionID);
  const otherDuringCall = !!(state.callSessionID && sessionID !== state.callSessionID);
  const sc = speechConfigFor(sessionID);

  // Reply-mode isolation:
  //  - manual mode: automated replies stay silent until the user clicks Play on that reply
  //  - during a call: only the call's session speaks automatically; other sessions stay quiet
  //  - a call always speaks its own session's replies (even in manual mode / voice off)
  if (auto && !inCall) {
    if (!force && otherDuringCall) {
      state.stats.skipped++;
      return { ok: true, skipped: "call-active" };
    }
    if (!force && sc.speakMode === "manual") {
      state.stats.skipped++;
      return { ok: true, skipped: "manual" };
    }
  }
  if (!force && !(auto && inCall) && !cfg.enabled) {
    state.stats.skipped++;
    return { ok: true, skipped: "disabled" };
  }

  const eventID = typeof body.eventID === "string" ? body.eventID : null;
  if (eventID) {
    pruneSeen();
    if (state.seen.has(eventID)) {
      state.stats.duplicates++;
      return { ok: true, skipped: "duplicate" };
    }
    state.seen.set(eventID, Date.now());
  }
  const raw = typeof body.text === "string" ? body.text : "";
  const text = sanitizeForSpeech(raw, cfg);
  if (!text) {
    state.stats.skipped++;
    return { ok: true, skipped: "empty" };
  }
  const mode = body.mode === "interrupt" || body.mode === "replace" ? "interrupt" : body.mode === "session" ? "session" : "queue";
  if (mode === "interrupt") stopJobs({ reason: "interrupt" });
  // Replace only this session's speech (manual Play click / Replay), never other sessions.
  else if (mode === "session" && sessionID) stopJobs({ sessionID, reason: "replace-session" });
  // Speech settings are snapshotted per job: each session keeps its own voice/rate/volume,
  // replies queue FIFO, and a voice change never affects jobs already waiting.
  const job = {
    id: state.nextId++,
    source,
    auto,
    sessionID,
    messageID: typeof body.messageID === "string" ? body.messageID : null,
    ordinal: Number.isFinite(body.ordinal) ? body.ordinal : null,
    text,
    chars: text.length,
    preview: text.slice(0, 160),
    engineKey: sc.engineKey,
    voiceCfg: sc.voiceCfg,
    voiceName: sc.voiceName,
    rate: sc.rate,
    volume: sc.volume,
    queuedAt: Date.now(),
    startedAt: null,
    spokeAt: null,
  };
  if (state.queue.length >= 50) {
    state.queue.shift();
    state.stats.dropped++;
  }
  state.queue.push(job);
  pump();
  return {
    ok: true,
    id: job.id,
    chars: job.chars,
    messageID: job.messageID,
    position: state.current && state.current.id === job.id ? 1 : state.queue.length + (state.current ? 1 : 0),
    engine: sc.engineKey,
    voice: sc.voiceCfg || "system default",
  };
}

// ---------- config ----------
function waitForSapi(ms = 2500) {
  if (engines.sapi.ready) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      engines.sapi.removeListener("ready", onReady);
      resolve(ok);
    };
    const onReady = () => finish(true);
    const timer = setTimeout(() => finish(false), ms);
    engines.sapi.once("ready", onReady);
  });
}

async function resolveVoiceInput(wantedRaw) {
  const wanted = String(wantedRaw ?? "").trim();
  if (wanted === "" || /^(default|system|system default)$/i.test(wanted)) return { ok: true, engine: "sapi", voice: "" };
  if (!engines.sapi.ready) await waitForSapi(2500);
  const w = wanted.toLowerCase();
  const sapiVoices = engines.sapi.voices || [];
  const piperVoices = engines.piper.voices || [];
  const exactSapi = sapiVoices.find((v) => v.toLowerCase() === w);
  const piperExact = piperVoices.find(
    (v) => v.id.toLowerCase() === w || v.name.toLowerCase() === w || v.id.toLowerCase() === (w.startsWith("piper:") ? w : `piper:${w}`),
  );
  if (piperExact) return { ok: true, engine: "piper", voice: piperExact.id };
  if (exactSapi) return { ok: true, engine: "sapi", voice: exactSapi };
  const sapiMatches = [...new Set(sapiVoices.filter((v) => v.toLowerCase().includes(w)))];
  const piperMatches = piperVoices.filter(
    (v) => v.id.toLowerCase().includes(w) || v.name.toLowerCase().includes(w) || v.label.toLowerCase().includes(w),
  );
  const candidates = [
    ...sapiMatches.map((v) => ({ engine: "sapi", voice: v })),
    ...piperMatches.map((v) => ({ engine: "piper", voice: v.id })),
  ];
  const installed = [...sapiVoices, ...piperVoices.map((v) => v.id)];
  if (candidates.length === 1) return { ok: true, engine: candidates[0].engine, voice: candidates[0].voice };
  if (candidates.length > 1) return { ok: false, error: `Ambiguous voice "${wanted}". Matches: ${candidates.map((c) => c.voice).join(", ")}` };
  if (installed.length === 0) return { ok: true, engine: "sapi", voice: wanted };
  return { ok: false, error: `Unknown voice "${wanted}". Installed: ${installed.join(", ") || "none"}` };
}

async function updateConfig(patch) {
  // ---- per-session override: { sessionID, voice?, rate?, volume?, clear? } ----
  const sid = typeof patch.sessionID === "string" && patch.sessionID ? patch.sessionID : null;
  if (sid) {
    const prefs = { ...(cfg.sessionPrefs || {}) };
    if (patch.clear === true) {
      delete prefs[sid];
    } else {
      const cur = { ...(prefs[sid] || {}) };
      let touched = false;
      if ("voice" in patch) {
        const rv = await resolveVoiceInput(patch.voice);
        if (!rv.ok) return { ok: false, error: rv.error };
        cur.voice = rv.voice;
        touched = true;
      }
      if ("rate" in patch) {
        const n = Number(patch.rate);
        if (!Number.isFinite(n)) return { ok: false, error: "rate must be a number between -10 and 10" };
        cur.rate = clampInt(n, -10, 10, 0);
        touched = true;
      }
      if ("volume" in patch) {
        const n = Number(patch.volume);
        if (!Number.isFinite(n)) return { ok: false, error: "volume must be a number between 0 and 100" };
        cur.volume = clampInt(n, 0, 100, 100);
        touched = true;
      }
      if ("speakMode" in patch) {
        const m = normalizeSpeakMode(patch.speakMode);
        if (!m) return { ok: false, error: 'speakMode must be "auto" or "manual"' };
        cur.speakMode = m;
        touched = true;
      }
      if (!touched) return { ok: false, error: "nothing to change for this session" };
      prefs[sid] = cur;
    }
    cfg = saveConfig({ ...cfg, sessionPrefs: prefs });
    log(`session prefs updated: ${sid} => ${JSON.stringify(cfg.sessionPrefs[sid] || null)}`);
    broadcastSpeech("speech.config");
    return { ok: true };
  }

  // ---- global config ----
  const next = { ...cfg };
  if ("enabled" in patch) next.enabled = patch.enabled === true;
  if ("speakMode" in patch) {
    const m = normalizeSpeakMode(patch.speakMode);
    if (!m) return { ok: false, error: 'speakMode must be "auto" or "manual"' };
    next.speakMode = m;
  }
  if ("voice" in patch) {
    const rv = await resolveVoiceInput(patch.voice);
    if (!rv.ok) return { ok: false, error: rv.error };
    next.voice = rv.voice;
    next.ttsEngine = rv.engine;
  }
  if ("ttsEngine" in patch) {
    const eng = String(patch.ttsEngine ?? "").toLowerCase();
    if (eng !== "sapi" && eng !== "piper") return { ok: false, error: 'ttsEngine must be "sapi" or "piper"' };
    if (eng === "piper") {
      if (!engines.piper.available) return { ok: false, error: "Piper voices are not installed" };
      if (!next.voice || !next.voice.startsWith("piper:")) next.voice = engines.piper.voices[0].id;
      next.ttsEngine = "piper";
    } else {
      if (next.voice && next.voice.startsWith("piper:")) next.voice = "";
      next.ttsEngine = "sapi";
    }
  }
  if ("rate" in patch) {
    const n = Number(patch.rate);
    if (!Number.isFinite(n)) return { ok: false, error: "rate must be a number between -10 and 10" };
    next.rate = clampInt(n, -10, 10, next.rate);
  }
  if ("volume" in patch) {
    const n = Number(patch.volume);
    if (!Number.isFinite(n)) return { ok: false, error: "volume must be a number between 0 and 100" };
    next.volume = clampInt(n, 0, 100, next.volume);
  }
  if ("stripCode" in patch) next.stripCode = patch.stripCode === true;
  if ("announceCode" in patch) next.announceCode = patch.announceCode === true;
  if ("maxChars" in patch) next.maxChars = clampInt(patch.maxChars, 200, 100000, next.maxChars);
  if ("idleExitMinutes" in patch) next.idleExitMinutes = clampInt(patch.idleExitMinutes, 0, 1440, next.idleExitMinutes);
  if ("chimes" in patch) next.chimes = patch.chimes !== false;

  const wasEnabled = cfg.enabled;
  cfg = saveConfig(next);
  if (wasEnabled && !cfg.enabled) stopJobs({ reason: "disabled" });
  log(
    `config updated: enabled=${cfg.enabled} mode=${cfg.speakMode} engine=${cfg.ttsEngine} voice=${cfg.voice || "default"} rate=${cfg.rate} volume=${cfg.volume} stripCode=${cfg.stripCode}`,
  );
  broadcastSpeech("speech.config");
  return { ok: true };
}

// ---------- STT (Hex) ----------
let sttInfo = { available: false, version: null, error: null };
async function refreshStt() {
  try {
    const info = await detectHex();
    sttInfo = { available: info.available, version: info.version, error: info.error };
  } catch (err) {
    sttInfo = { available: false, version: null, error: String(err?.message || err).slice(0, 200) };
  }
}

// ---------- OpenCode bridge ----------
const bridge = new OpenCodeBridge({ log, directory: ROOT });
bridge.on("event", (ev) => {
  broadcast("opencode", ev.type, { id: ev.id, created: ev.created, data: ev.data, location: ev.location });
});
bridge.on("connection", (connected) => {
  const svc = bridge.service();
  log(`OpenCode ${connected ? "connected" : "disconnected"}${svc ? ` (${svc.url})` : ""}`);
  broadcast("opencode", "bridge.connection", { connected, version: svc?.version ?? null });
});

async function handleBridge(res, method, pathname, body) {
  if (!pathname.startsWith("/api/opencode")) return false;
  try {
    if (method === "GET" && pathname === "/api/opencode/status") {
      sendJson(res, 200, { ok: true, connected: bridge.connected, service: bridge.service(), directory: ROOT, stt: sttInfo });
      return true;
    }
    if (pathname === "/api/opencode/sessions") {
      if (method === "GET") {
        const sessions = await bridge.listSessions({ limit: 24 });
        sendJson(res, 200, { ok: true, sessions });
        return true;
      }
      if (method === "POST") {
        const session = await bridge.createSession({ directory: body.directory, title: body.title });
        sendJson(res, 200, { ok: true, session });
        return true;
      }
    }
    const m = pathname.match(/^\/api\/opencode\/sessions\/([^/]+)\/(messages|prompt|interrupt|command)$/);
    if (m) {
      const sid = decodeURIComponent(m[1]);
      const action = m[2];
      if (action === "messages" && method === "GET") {
        const messages = await bridge.getMessages(sid);
        sendJson(res, 200, { ok: true, sessionID: sid, messages });
        return true;
      }
      if (action === "prompt" && method === "POST") {
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) return sendJson(res, 400, { ok: false, error: "text is required" }), true;
        if (text.length > 200000) return sendJson(res, 413, { ok: false, error: "text too long" }), true;
        const result = await bridge.prompt(sid, text);
        sendJson(res, 200, { ok: true, result: result ?? null });
        return true;
      }
      if (action === "interrupt" && method === "POST") {
        const result = await bridge.interrupt(sid);
        sendJson(res, 200, { ok: true, result: result ?? null });
        return true;
      }
      if (action === "command" && method === "POST") {
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name) return sendJson(res, 400, { ok: false, error: "name is required" }), true;
        const result = await bridge.command(sid, name, typeof body.text === "string" ? body.text : "");
        sendJson(res, 200, { ok: true, result: result ?? null });
        return true;
      }
    }
    sendJson(res, 404, { ok: false, error: "not found" });
    return true;
  } catch (err) {
    const status = err instanceof BridgeError ? ([400, 404, 409].includes(err.status) ? err.status : err.status === 503 ? 503 : 502) : 500;
    const message = String(err?.message || err);
    log(`bridge error ${method} ${pathname}: ${message}`);
    sendJson(res, status, { ok: false, error: message });
    return true;
  }
}

// ---------- presence chimes (subtle, synthesized locally, never cloud) ----------
const chimeCache = new Map();
const CHIME_NOTES = {
  start: [[783.99, 0.085], [1174.66, 0.14]],
  end: [[1174.66, 0.085], [659.25, 0.16]],
  notify: [[1046.5, 0.12]],
  confirm: [[698.46, 0.07], [698.46, 0.07]],
};
function chimeBuffer(kind) {
  if (chimeCache.has(kind)) return chimeCache.get(kind);
  const notes = CHIME_NOTES[kind] || CHIME_NOTES.notify;
  const rate = 22050;
  const gap = Math.round(0.028 * rate);
  const chunks = [];
  let total = 0;
  for (const pair of notes) {
    const freq = pair[0], dur = pair[1];
    const n = Math.max(1, Math.round(dur * rate));
    const arr = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / rate;
      const env = Math.min(1, t / 0.006) * Math.exp(-t * 5.2);
      const wave = Math.sin(2 * Math.PI * freq * t) + 0.22 * Math.sin(2 * Math.PI * freq * 2 * t);
      arr[i] = Math.round(Math.max(-1, Math.min(1, wave * env * 0.15)) * 32767);
    }
    chunks.push(arr);
    total += n;
    if (gap) {
      chunks.push(new Int16Array(gap));
      total += gap;
    }
  }
  const buf = Buffer.alloc(44 + total * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + total * 2, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(total * 2, 40);
  let off = 44;
  for (const c of chunks) {
    Buffer.from(c.buffer, c.byteOffset, c.byteLength).copy(buf, off);
    off += c.byteLength;
  }
  chimeCache.set(kind, buf);
  return buf;
}
function playChime(kind) {
  if (cfg.chimes === false) return false;
  let file;
  try {
    const dir = path.join(dataDir(), "tmp");
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, `chime-${kind}.wav`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, chimeBuffer(kind));
  } catch {
    return false;
  }
  const fallback = () => {
    try {
      if (process.platform === "win32") {
        const safe = file.replace(/'/g, "''");
        const c = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", `(New-Object Media.SoundPlayer '${safe}').PlaySync()`], { detached: true, stdio: "ignore", windowsHide: true });
        c.on("error", () => {});
        c.unref();
      } else if (process.platform === "darwin") {
        const c = spawn("afplay", [file], { detached: true, stdio: "ignore" });
        c.on("error", () => {});
        c.unref();
      } else {
        const c = spawn("paplay", [file], { detached: true, stdio: "ignore" });
        c.on("error", () => {});
        c.unref();
      }
    } catch {}
  };
  try {
    const ff = spawn("ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet", "-i", file], { detached: true, stdio: "ignore", windowsHide: true });
    ff.on("error", fallback);
    ff.unref();
  } catch {
    fallback();
  }
  return true;
}

// ---------- local file explorer helpers (loopback only) ----------
const FS_SKIP = new Set(["node_modules", ".git", ".venv", "venv", "dist", "build", "__pycache__", ".understands", "tts", ".next", ".nuxt", "target"]);
function fsResolve(input, base) {
  let p = String(input == null ? "" : input).trim();
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) p = p.slice(1, -1).trim();
  if (!p || p === "~") p = os.homedir();
  else if (p.startsWith("~/") || p.startsWith("~\\")) p = path.join(os.homedir(), p.slice(2));
  return path.normalize(path.isAbsolute(p) ? p : path.resolve(base || os.homedir(), p));
}
function fsListDir(target, limit = 250) {
  const st = fs.statSync(target);
  if (!st.isDirectory()) throw new Error("not a folder");
  const entries = [];
  for (const ent of fs.readdirSync(target, { withFileTypes: true })) {
    if (ent.name.startsWith(".")) continue;
    let isDir = ent.isDirectory();
    if (!isDir && ent.isSymbolicLink()) {
      try {
        isDir = fs.statSync(path.join(target, ent.name)).isDirectory();
      } catch {}
    }
    let size = null;
    if (!isDir) {
      try {
        size = fs.statSync(path.join(target, ent.name)).size;
      } catch {}
    }
    entries.push({ name: ent.name, path: path.join(target, ent.name), isDir, size });
    if (entries.length >= limit) break;
  }
  entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return entries;
}
function fsSearchTree(root, query, limit = 20) {
  const needle = String(query == null ? "" : query).trim().toLowerCase();
  if (!needle) throw new Error("query is required");
  const st = fs.statSync(root);
  if (!st.isDirectory()) throw new Error("not a folder");
  const results = [];
  const stack = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (stack.length && results.length < limit && visited < 5000) {
    const cur = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of ents) {
      if (results.length >= limit) break;
      if (ent.name.startsWith(".")) continue;
      const full = path.join(cur.dir, ent.name);
      let isDir = ent.isDirectory();
      if (isDir) {
        if (cur.depth < 6 && !FS_SKIP.has(ent.name)) stack.push({ dir: full, depth: cur.depth + 1 });
        if (ent.name.toLowerCase().includes(needle)) results.push({ name: ent.name, path: full, isDir: true, rel: path.relative(root, full) });
      } else {
        visited++;
        if (ent.name.toLowerCase().includes(needle)) results.push({ name: ent.name, path: full, isDir: false, rel: path.relative(root, full) });
      }
    }
  }
  results.sort((a, b) => Number(a.isDir) - Number(b.isDir) || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel));
  return results;
}

// ---------- HTTP helpers ----------
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 500_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

// ---------- HTTP server ----------
const server = http.createServer(async (req, res) => {
  state.lastActivity = Date.now();
  state.stats.requests++;

  // DNS-rebinding guard: only loopback Host headers are accepted.
  const hostHeader = String(req.headers.host || "").trim().toLowerCase();
  if (hostHeader) {
    const hostOnly = hostHeader.replace(/:\d+$/, "");
    if (hostOnly !== "127.0.0.1" && hostOnly !== "localhost") {
      return sendJson(res, 403, { ok: false, error: "invalid host" });
    }
  }
  // Browser requests are allowed only from same-origin pages served by this daemon.
  if (req.headers.origin) {
    const origin = String(req.headers.origin).trim().toLowerCase().replace(/\/+$/, "");
    if (!ALLOWED_ORIGINS.has(origin)) {
      return sendJson(res, 403, { ok: false, error: "cross-origin requests are not allowed" });
    }
  }

  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  const method = (req.method || "GET").toUpperCase();

  try {
    // ----- SSE: OpenCode events + speech state -----
    if (method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.write(": connected\n\n");
      writeSse(res, { source: "hello", type: "hello", data: { status: publicStatus(), speech: speechSnapshot() } });
      sseClients.add(res);
      const hb = setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch {}
      }, 15000);
      if (hb.unref) hb.unref();
      req.on("close", () => {
        clearInterval(hb);
        sseClients.delete(res);
      });
      return;
    }

    if (method === "GET" && (pathname === "/health" || pathname === "/status" || pathname === "/")) {
      return sendJson(res, 200, publicStatus());
    }
    if (method === "GET" && pathname === "/voices") {
      if (!engines.sapi.ready) await waitForSapi(2500);
      return sendJson(res, 200, {
        ok: true,
        engine: activeEngineEntry().key,
        ready: activeEngineEntry().engine.ready === true,
        voices: allVoices().map((v) => v.id),
        details: allVoices(),
        voice: cfg.voice || "",
        engines: publicStatus().engines,
      });
    }
    if (method === "GET" && pathname === "/fs/list") {
      try {
        const target = fsResolve(url.searchParams.get("path") || "", os.homedir());
        const entries = fsListDir(target);
        const parent = path.dirname(target);
        return sendJson(res, 200, { ok: true, path: target, parent: parent === target ? null : parent, entries });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: String(err?.message || err) });
      }
    }
    if (method === "GET" && pathname === "/fs/search") {
      try {
        const target = fsResolve(url.searchParams.get("dir") || "", os.homedir());
        const q = String(url.searchParams.get("q") || "").trim();
        const lim = Math.max(1, Math.min(50, Number(url.searchParams.get("limit")) || 20));
        const matches = fsSearchTree(target, q, lim);
        return sendJson(res, 200, { ok: true, dir: target, query: q, matches });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: String(err?.message || err) });
      }
    }
    if (method === "GET" && pathname.startsWith("/api/opencode")) {
      return (await handleBridge(res, method, pathname, {})) ? undefined : sendJson(res, 404, { ok: false, error: "not found" });
    }

    if (method === "POST") {
      const ctype = String(req.headers["content-type"] || "").toLowerCase();
      if (!ctype.startsWith("application/json")) {
        return sendJson(res, 415, { ok: false, error: "Content-Type must be application/json" });
      }
      const maxBytes = pathname === "/stt" ? 20_000_000 : 600_000;
      let body;
      try {
        body = await readJsonBody(req, maxBytes);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: String(err?.message || err) });
      }

      if (pathname === "/speak") {
        const result = enqueueSpeech(body);
        if (!body.text || typeof body.text !== "string") {
          return sendJson(res, 400, { ok: false, error: "text is required" });
        }
        return sendJson(res, 200, result);
      }
      if (pathname === "/stop") {
        const result = stopJobs({
          sessionID: typeof body.sessionID === "string" ? body.sessionID : undefined,
          reason: typeof body.reason === "string" ? body.reason : "api",
        });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (pathname === "/chime") {
        const kind = ["start", "end", "notify", "confirm"].includes(body.kind) ? body.kind : "notify";
        const played = playChime(kind);
        return sendJson(res, 200, { ok: true, kind, played });
      }
      if (pathname === "/fs/mkdir") {
        try {
          if (!body.path || typeof body.path !== "string") return sendJson(res, 400, { ok: false, error: "path is required" });
          const target = fsResolve(body.path, os.homedir());
          const existed = fs.existsSync(target);
          if (existed && !fs.statSync(target).isDirectory()) return sendJson(res, 400, { ok: false, error: "a file already exists at that path" });
          fs.mkdirSync(target, { recursive: true });
          log(`fs mkdir ${target}${existed ? " (existing)" : ""}`);
          return sendJson(res, 200, { ok: true, path: target, existed });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }
      if (pathname === "/call") {
        // Marks which session is in an active voice call. While a call is active only that
        // session speaks automatically; other sessions stay quiet (with Play buttons).
        const sid = typeof body.sessionID === "string" ? body.sessionID : "";
        const active = body.active === true || body.active === "true";
        if (active && sid) {
          if (state.callSessionID && state.callSessionID !== sid) {
            stopJobs({ sessionID: state.callSessionID, reason: "call-replaced" });
          }
          state.callSessionID = sid;
        } else if (!active && (!sid || state.callSessionID === sid)) {
          state.callSessionID = null;
        }
        log(`call ${active ? "active" : "ended"} session=${sid || "-"} callSession=${state.callSessionID || "-"}`);
        broadcastSpeech("speech.state");
        return sendJson(res, 200, { ok: true, callSessionID: state.callSessionID, speakMode: cfg.speakMode });
      }
      if (pathname === "/config") {
        const result = await updateConfig(body);
        return sendJson(res, result.ok ? 200 : 400, result.ok ? { ...result, status: publicStatus() } : result);
      }
      if (pathname === "/stt") {
        const b64 = typeof body.audioBase64 === "string" ? body.audioBase64 : "";
        if (!b64) return sendJson(res, 400, { ok: false, error: "audioBase64 is required" });
        const format = /^[a-z0-9]{1,5}$/i.test(String(body.format || "wav")) ? String(body.format || "wav").toLowerCase() : "wav";
        const buf = Buffer.from(b64, "base64");
        if (!buf.length) return sendJson(res, 400, { ok: false, error: "empty audio" });
        if (buf.length > 16 * 1024 * 1024) return sendJson(res, 413, { ok: false, error: "audio too large" });
        const tmpDir = path.join(dataDir(), "tmp");
        fs.mkdirSync(tmpDir, { recursive: true });
        const file = path.join(tmpDir, `stt-${Date.now()}-${state.nextId++}.${format}`);
        fs.writeFileSync(file, buf);
        const t0 = Date.now();
        try {
          const result = await transcribeWithHex(file, { timeoutMs: 120000 });
          sttInfo.available = true;
          sttInfo.error = null;
          const ms = Date.now() - t0;
          log(`stt ok chars=${result.text.length} bytes=${buf.length} in ${ms}ms${result.text ? ` text=${JSON.stringify(result.text.slice(0, 60))}` : " (empty)"}`);
          return sendJson(res, 200, { ok: true, engine: "hex", text: result.text, empty: result.text.length === 0, chars: result.text.length, ms });
        } catch (err) {
          sttInfo.available = false;
          sttInfo.error = String(err?.message || err).slice(0, 200);
          log(`stt error: ${err?.message || err}`);
          return sendJson(res, 502, { ok: false, error: String(err?.message || err) });
        } finally {
          try {
            fs.unlinkSync(file);
          } catch {}
        }
      }
      if (pathname.startsWith("/api/opencode")) {
        await handleBridge(res, method, pathname, body);
        return;
      }
      if (pathname === "/shutdown") {
        sendJson(res, 200, { ok: true, stopping: true });
        setTimeout(() => shutdown("api"), 50);
        return;
      }
    }
    return sendJson(res, 404, { ok: false, error: "not found" });
  } catch (err) {
    log(`request error ${method} ${pathname}: ${err?.stack || err}`);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: "internal error" });
    else {
      try {
        res.end();
      } catch {}
    }
  }
});

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    log(`port ${PORT} already in use - another daemon is running; exiting`);
    process.exit(0);
  }
  log(`server error: ${err?.stack || err}`);
  process.exit(1);
});

// ---------- engine wiring ----------
function wireEngine(key, eng) {
  eng.on("ready", () => {
    pump();
    broadcastSpeech("speech.state");
  });
  eng.on("started", (e) => {
    const job = state.current;
    if (job && job.id === Number(e.id) && job.engineKey === key) {
      job.voice = e.voice;
      job.spokeAt = Date.now();
      log(`#${job.id} started engine=${key} voice=${e.voice || "default"}`);
      broadcastSpeech("speech.started");
    }
  });
  eng.on("done", (e) => finishJob(Number(e.id), "done", undefined, key));
  eng.on("cancelled", (e) => finishJob(Number(e.id), "cancelled", state.current?.cancelReason, key));
  eng.on("jobError", (e) => {
    if (e.id == null) {
      log(`speech error: ${e.message}`);
      return;
    }
    finishJob(Number(e.id), "error", e.message, key);
  });
  eng.on("exit", (e) => {
    if (state.current && state.current.engineKey === key) {
      finishJob(state.current.id, "error", `speech engine exited (${e.reason})`, key);
    }
  });
}
for (const key of Object.keys(engines)) wireEngine(key, engines[key]);

// ---------- lifecycle ----------
const idleTimer = setInterval(() => {
  if (shuttingDown) return;
  if (cfg.idleExitMinutes <= 0) return;
  if (state.current || state.queue.length > 0 || sseClients.size > 0) return;
  if (Date.now() - state.lastActivity > cfg.idleExitMinutes * 60_000) shutdown("idle");
}, 30_000);
if (idleTimer.unref) idleTimer.unref();

const refreshTimer = setInterval(() => void refreshStt(), 60_000);
if (refreshTimer.unref) refreshTimer.unref();

function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`daemon stopping (${reason})`);
  clearInterval(idleTimer);
  clearInterval(refreshTimer);
  try {
    bridge.stop();
  } catch {}
  for (const res of sseClients) {
    try {
      res.end();
    } catch {}
  }
  sseClients.clear();
  stopJobs({ reason: "shutdown" });
  for (const key of Object.keys(engines)) {
    try {
      engines[key].dispose();
    } catch {}
  }
  try {
    server.close();
  } catch {}
  const t = setTimeout(() => process.exit(0), 350);
  if (t.unref) t.unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", (err) => log(`uncaughtException: ${err?.stack || err}`));
process.on("unhandledRejection", (err) => log(`unhandledRejection: ${err?.stack || err}`));

engines.sapi.start();
engines.piper.start();
void refreshStt();
bridge.start();
server.listen(PORT, HOST, () => {
  log(`daemon listening on http://${HOST}:${PORT} pid=${process.pid} engine=${activeEngineEntry().engine.kind} piper=${engines.piper.available ? "installed" : "absent"}`);
});
