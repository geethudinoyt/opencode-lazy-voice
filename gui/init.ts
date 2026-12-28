// Lazy — Jarvis-style voice copilot for OpenCode Desktop (window half).
//
// One click on "Call" enters *Lazy mode* (built on OpenCode's built-in Hex dictation):
//
//   Listening  → built-in Hex dictation writes live into the composer (orb + waveform animation)
//              → when you pause (or click "Send now") Lazy stops dictation, captures the words,
//                restores your own draft, and routes the request:
//                  • question about a session / project → answered locally by Lazy
//                    (status, last update, progress — reads sessions, timeline or server history)
//                  • "read the full reply" / "what did it say about X" → reads details on request
//                  • control: "Lazy, stop", "manual mode", "switch voice", "help", "model"
//                  • anything else → Lazy writes a structured prompt (goal + task + "Summary for Lazy")
//                    and queues it with delivery:"queue". The agent is NEVER steered, stopped or
//                    interrupted; queued work waits for the current turn to finish.
//              → Lazy answers / acknowledges with one short spoken line, then listens again.
//   Agent work → OpenCode keeps working with the session's current model. While it works you can
//                keep asking Lazy things or queue more instructions. When the run completes the
//                server half speaks ONE short summary (never the whole reply); listening pauses
//                just for that speech and restarts automatically.
//   Interrupt  → stops only Lazy's own speech and listens again. End / switching sessions /
//                "Lazy, stop" leaves the agent working.
//
// Outside a call, assistant replies follow the reply mode: Auto reads one concise summary aloud;
// Manual puts a Play reply button under every finished assistant reply (the Lazy panel has the
// same buttons and a record of Lazy conversations). Slash commands /lazy, /look and /brief use
// the same router and always answer with a toast, a panel entry and (when voice is on) speech.
//
// Everything is session-scoped: one session's voice, queue, stop and call never touch another.
import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

const DEFAULT_PORT = 47654;
const SILENCE_MS = 2200; // pause in new words after which Lazy handles the utterance
const MIN_LISTEN_MS = 650; // never auto-send in the first moments of listening
const IDLE_SILENCE_END_MS = 60000; // listening with no words at all → leave Lazy mode
const WAVE_BARS = 28;
const PANEL_TURNS = 40;
const VOICE_LEVEL_MIN = 0.035; // normalized RMS above which Lazy treats mic input as speech
const MAX_CAPTURE_MS = 22000; // transcribe a long continuous utterance instead of recording forever

const RAW = {
  amber: "#ffb454",
  amber2: "#ff9a3d",
  green: "#7fe3a5",
  blue: "#8fb8ff",
  coral: "#ff6b5e",
  coralSoft: "#ff9a90",
  amberSoft: "#ffd9a6",
  ink: "#eef3f8",
  muted: "#96a4b4",
  dim: "#687786",
  panel: "#0c1219",
  panel2: "#131c27",
  panel3: "#1a2533",
  line: "#2a3949",
  lineSoft: "#1f2b39",
  bubbleText: "#dbe4ee",
  userFill: "#241d13",
  userBorder: "#5c4824",
  botFill: "#141e2a",
  botBorder: "#273748",
  darkFill: "#1f1415",
  darkBorder: "#56302f",
};

function alphaHex(a) {
  const n = Math.max(0, Math.min(255, Math.round(Number(a) * 255)));
  return n.toString(16).padStart(2, "0");
}

function hex(c) {
  try {
    return ui.hex(c);
  } catch (e) {
    return c;
  }
}

function col(hex6, a) {
  return hex(a === undefined ? hex6 : hex6 + alphaHex(a));
}

function palette() {
  const out = {};
  for (const k of Object.keys(RAW)) out[k] = hex(RAW[k]);
  return out;
}

function accentRawFor(phase) {
  if (phase === "speaking") return RAW.green;
  if (phase === "handling") return RAW.amber2;
  return RAW.amber;
}

function iconBtnColor(COL, kind) {
  if (kind === "danger") return COL.coralSoft;
  if (kind === "primary") return hex("#1a1305");
  return COL.ink;
}

/** "Lazy, stop." → "end"; anything else is sent normally. */
function voiceIntent(raw) {
  const t = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[.!?,;:]+$/g, "")
    .replace(/\s+/g, " ");
  if (!t) return "send";
  const m = t.match(/^(?:(?:hey|ok|okay)\s+)?lazy[,!\s]+(.+)$/);
  if (!m) return "send";
  const rest = m[1].trim();
  if (/^(stop|cancel|hang up|end(?: the)?(?: call)?|quit|stop listening|that'?s all)$/.test(rest)) return "end";
  return "send";
}

export default plugin.defineWindow((ctx) => {
  const Http = ctx.GetService("Http");
  const Toast = ctx.GetService("Toast");
  const Commands = ctx.GetService("Commands");
  const Composer = ctx.GetService("Composer");
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
  const System = ctx.GetService("System");
  const App = ctx.GetService("App");
  let Layout = null;
  let Timeline = null;
  let Tabs = null;
  let Models = null;
  let StoreSvc = null;
  let Audio = null;
  try {
    Audio = ctx.GetService("Audio");
  } catch (e) {}
  try {
    Layout = ctx.GetService("Layout");
  } catch (e) {}
  try {
    Timeline = ctx.GetService("Timeline");
  } catch (e) {}
  try {
    Tabs = ctx.GetService("Tabs");
  } catch (e) {}
  try {
    Models = ctx.GetService("Models");
  } catch (e) {}
  try {
    StoreSvc = ctx.GetService("Store");
  } catch (e) {}
  let storeValue = null;
  try {
    if (StoreSvc && typeof StoreSvc.Value === "function") storeValue = StoreSvc.Value("lazy.memory.v2", null);
  } catch (e) {}

  const opts = ctx.options || {};
  const port = Number(opts.port || DEFAULT_PORT) || DEFAULT_PORT;
  const base = "http://127.0.0.1:" + port;

  const changed = ctx.CreateSignal(); // state changes: health, call phases, mode, voices, messages
  const tick = ctx.CreateSignal(); // animation frames while a call is active or speech is playing

  const state = {
    disposed: false,
    health: null, // last good daemon /health
    healthSig: "",
    call: null, // active call, see newCall()
    animT: 0,
    frame: 0,
    messages: new Map(), // `${sessionID}::${messageID}` -> { parts, full, fetching, failed }
    lazyLog: [], // Jarvis conversation shown in the Lazy panel ({ role, text, at })
    pendingPlay: null, // { sessionId, messageId, at } while a manual Play request is in flight
    memory: { preferredVoice: null, goals: [], projects: [], history: [] }, // cross-session memory via Store
    pendingDialog: null, // { kind, at, ... } confirmations / clarifications waiting for the next reply
    lastPick: null, // { kind: "listing" | "matches", dir, entries, at } for "attach number two"
    greetCount: 0,
  };

  function now() {
    try {
      return Number(System.Now()) || Date.now();
    } catch (e) {
      return Date.now();
    }
  }
  function reducedMotion() {
    try {
      return typeof App.ReducedMotion === "function" ? !!App.ReducedMotion() : false;
    } catch (e) {
      return false;
    }
  }
  function refresh() {
    if (state.disposed) return;
    try {
      changed.Fire();
    } catch (e) {}
  }
  function say(title, desc) {
    try {
      Toast.Info(title, desc);
    } catch (e) {}
  }
  function warn(title, desc) {
    try {
      Toast.Error(title, desc);
    } catch (e) {}
  }
  function announce(text) {
    try {
      if (typeof App.Announce === "function") App.Announce(text, "polite");
    } catch (e) {}
  }
  function safeText() {
    try {
      return String(Composer.Text() || "");
    } catch (e) {
      return "";
    }
  }
  function setComposerText(text) {
    try {
      if (typeof Composer.SetText === "function") Composer.SetText(text);
    } catch (e) {}
  }
  function modelName() {
    try {
      const m = typeof Composer.Model === "function" ? Composer.Model() : null;
      if (m) return String(m.name || m.modelId || "").trim();
    } catch (e) {}
    return "";
  }
  function modelShort() {
    const m = modelName();
    if (!m) return "current model";
    return m.length > 24 ? m.slice(0, 23) + "…" : m;
  }
  function modelTag() {
    const m = modelName();
    if (!m) return "current model";
    return m.length > 30 ? m.slice(0, 29) + "…" : m;
  }
  function trimText(text, max) {
    const t = String(text || "").replace(/\s+/g, " ").trim();
    if (t.length <= max) return t;
    return t.slice(0, Math.max(1, max - 1)).trimEnd() + "…";
  }

  // ---------- daemon REST ----------
  async function callDaemon(path, method, body, timeoutSec) {
    try {
      const res = await Http.FetchAsync({
        url: base + path,
        method: method || "GET",
        json: body === undefined ? undefined : body,
        timeout: timeoutSec || 8,
      });
      if (!res) return { ok: false, error: "No response", data: null };
      const data = res.json !== undefined ? res.json : undefined;
      if (!res.ok) {
        return { ok: false, status: res.status, error: (data && data.error) || res.error || "HTTP " + res.status, data: data || null };
      }
      return { ok: true, data: data || {} };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err), data: null };
    }
  }

  function healthSignature(h) {
    return [
      h.speaking ? 1 : 0,
      Number(h.queued || 0),
      h.enabled ? 1 : 0,
      h.speakMode || "auto",
      h.callSessionID || "",
      h.voice || "",
      h.engine || "",
      h.configuredVoice || "",
      h.current && h.current.id ? h.current.id : "",
      h.current && h.current.sessionID ? h.current.sessionID : "",
      h.current && h.current.messageID ? h.current.messageID : "",
      h.current && h.current.source ? h.current.source : "",
      Array.isArray(h.voices) ? h.voices.join(",") : "",
      JSON.stringify(h.sessionPrefs || {}),
      Array.isArray(h.queueSessionIDs) ? h.queueSessionIDs.join(",") : "",
      Array.isArray(h.queueMessageIDs) ? h.queueMessageIDs.join(",") : "",
    ].join("|");
  }

  async function refreshHealth() {
    const r = await callDaemon("/health", "GET");
    if (r.ok && r.data && r.data.ok === true && typeof r.data.speaking === "boolean") {
      const h = r.data;
      const sig = healthSignature(h);
      state.health = h;
      if (sig !== state.healthSig) {
        state.healthSig = sig;
        refresh();
      }
      return true;
    }
    if (state.health !== null || state.healthSig !== "offline") {
      state.health = null;
      state.healthSig = "offline";
      refresh();
    }
    return false;
  }

  async function postConfig(body) {
    const r = await callDaemon("/config", "POST", body);
    if (r.ok) {
      state.healthSig = "";
      await refreshHealth();
      refresh();
    }
    return r;
  }

  async function setCallState(sessionId, active) {
    if (!sessionId) return;
    await callDaemon("/call", "POST", { sessionID: sessionId, active: !!active });
    state.healthSig = "";
  }

  // ---------- speech / voice helpers ----------
  function speechFor(sessionId) {
    const h = state.health;
    if (!h) return { speakingHere: false, queuedHere: false, any: false };
    const cur = h.current;
    const speakingHere = !!(h.speaking && cur && sessionId && cur.sessionID === sessionId);
    const q = Array.isArray(h.queueSessionIDs) ? h.queueSessionIDs : [];
    const queuedHere = !!(sessionId && q.indexOf(sessionId) >= 0);
    return { speakingHere, queuedHere, any: !!(h.speaking || Number(h.queued || 0) > 0) };
  }

  function anySpeaking() {
    return !!(state.health && (state.health.speaking || Number(state.health.queued || 0) > 0));
  }

  function messageSpeech(sessionId, messageId) {
    const h = state.health;
    if (!h || !sessionId || !messageId) return { playing: false, queued: false, pending: false, active: false };
    const cur = h.current;
    const playing = !!(h.speaking && cur && cur.sessionID === sessionId && cur.messageID === messageId);
    const qm = Array.isArray(h.queueMessageIDs) ? h.queueMessageIDs : [];
    const qs = Array.isArray(h.queueSessionIDs) ? h.queueSessionIDs : [];
    let queued = false;
    for (let i = 0; i < qm.length; i++) if (qm[i] === messageId && qs[i] === sessionId) queued = true;
    const p = state.pendingPlay;
    const pending = !!(p && p.sessionId === sessionId && p.messageId === messageId && now() - p.at < 3000 && !playing && !queued);
    return { playing, queued, pending, active: playing || queued || pending };
  }

  function modeGlobal() {
    return state.health && state.health.speakMode === "manual" ? "manual" : "auto";
  }
  function sessionPref(sessionId) {
    const h = state.health;
    if (!h || !sessionId) return null;
    const prefs = h.sessionPrefs || {};
    return prefs[sessionId] || null;
  }
  function sessionMode(sessionId) {
    const p = sessionPref(sessionId);
    return p && p.speakMode ? p.speakMode : modeGlobal();
  }

  function sessionVoiceValue(sessionId) {
    const h = state.health;
    if (!h) return null;
    const p = sessionPref(sessionId);
    if (p && Object.prototype.hasOwnProperty.call(p, "voice")) return p.voice;
    return h.configuredVoice || "";
  }
  function voiceShort(v) {
    if (!v) return "System";
    if (v.indexOf("piper:") === 0) {
      const n = v.slice(6);
      return "Piper " + n.charAt(0).toUpperCase() + n.slice(1);
    }
    return v.replace(/^Microsoft\s+/i, "").replace(/\s+Desktop$/i, "");
  }
  function voiceLabelFor(sessionId) {
    if (!state.health) return "offline";
    return voiceShort(sessionVoiceValue(sessionId));
  }
  function voiceLabelForCall() {
    const call = state.call;
    if (!call) return "—";
    return voiceLabelFor(call.sessionId);
  }
  function voiceChoices() {
    const h = state.health;
    const list = [""];
    if (h && Array.isArray(h.voices)) {
      for (let i = 0; i < h.voices.length; i++) if (list.indexOf(h.voices[i]) < 0) list.push(h.voices[i]);
    }
    return list;
  }

  async function cycleVoiceFor(sessionId) {
    const sid = sessionId || (state.call && state.call.sessionId);
    if (!sid) {
      say("Open a session first", "Lazy picks voices per session.");
      return;
    }
    if (!state.health) {
      warn("Lazy daemon is offline", "Start it with `lazy daemon start` (port " + port + ").");
      return;
    }
    const choices = voiceChoices();
    if (choices.length <= 1) {
      warn("No voices reported", "The Lazy daemon didn't list any voices.");
      return;
    }
    const cur = sessionVoiceValue(sid);
    const idx = choices.indexOf(cur);
    const next = choices[(idx + 1) % choices.length];
    const r = await postConfig({ sessionID: sid, voice: next === "" ? "default" : next });
    if (r.ok) {
      setPreferredVoice(next);
      say("Voice for this session: " + voiceShort(next), next === "" ? "System default SAPI voice." : next.indexOf("piper:") === 0 ? "Piper neural voice, local." : "Windows SAPI voice.");
    } else {
      warn("Couldn't change this session's voice", r.error || "Lazy daemon isn't reachable.");
    }
  }
  function cycleSessionVoice() {
    return cycleVoiceFor(state.call ? state.call.sessionId : null);
  }

  async function stopSpeakingFor(sessionId, quiet) {
    const body = sessionId ? { sessionID: sessionId, reason: "desktop-stop" } : { reason: "desktop-stop" };
    const r = await callDaemon("/stop", "POST", body);
    if (r.ok) {
      state.healthSig = "";
      await refreshHealth();
      if (!quiet) say("Stopped speaking", "Lazy is quiet.");
      return true;
    }
    if (!quiet) warn("Lazy daemon isn't reachable", "Start it with `lazy daemon start` (port " + port + ").");
    return false;
  }

  async function toggleVoice() {
    const currentlyEnabled = !!(state.health && state.health.enabled !== false);
    const enable = !currentlyEnabled;
    const r = await postConfig({ enabled: enable });
    if (r.ok) {
      say(
        enable ? "Lazy voice on" : "Lazy voice off",
        enable ? "Replies are read aloud according to the reply mode." : "Automatic replies stay silent. Voice calls still speak, and Play buttons still work.",
      );
    } else {
      warn("Couldn't change voice mode", r.error || "Lazy daemon isn't reachable.");
    }
  }

  async function toggleMode() {
    const next = modeGlobal() === "auto" ? "manual" : "auto";
    const r = await postConfig({ speakMode: next });
    if (r.ok) {
      say(next === "manual" ? "Reply mode: Manual" : "Reply mode: Auto", next === "manual" ? "Click Play under any reply to hear it. Voice calls still speak automatically." : "Replies are read aloud automatically.");
    } else {
      warn("Couldn't change reply mode", r.error || "Lazy daemon isn't reachable.");
    }
  }

  // ---------- message text cache (for Play buttons) ----------
  function msgKey(sessionId, messageId) {
    return sessionId + "::" + messageId;
  }
  function msgRecord(sessionId, messageId) {
    const key = msgKey(sessionId, messageId);
    let rec = state.messages.get(key);
    if (!rec) {
      rec = { sessionId, messageId, parts: {}, full: "", fetching: null, failed: false };
      state.messages.set(key, rec);
    }
    return rec;
  }
  function joinParts(parts) {
    return Object.keys(parts)
      .map(Number)
      .sort(function (a, b) {
        return a - b;
      })
      .map(function (k) {
        return parts[k];
      })
      .join("\n\n")
      .trim();
  }
  function cachedMessageText(rec) {
    if (!rec) return "";
    if (rec.full) return rec.full;
    return joinParts(rec.parts || {});
  }
  function rememberMessageText(sessionId, messageId, text, ordinal) {
    if (!sessionId || !messageId || typeof text !== "string" || !text.trim()) return false;
    const rec = msgRecord(sessionId, messageId);
    const idx = Number.isFinite(Number(ordinal)) ? Number(ordinal) : 0;
    const next = String(text).trim();
    if (rec.parts[idx] === next) return false;
    rec.parts[idx] = next;
    rec.failed = false;
    if (state.messages.size > 400) {
      const first = state.messages.keys().next().value;
      if (first !== undefined) state.messages.delete(first);
    }
    return true;
  }

  function extractMessageText(payload) {
    const msg = payload && payload.data !== undefined ? payload.data : payload;
    if (!msg) return "";
    if (Array.isArray(msg.content)) {
      const text = msg.content
        .filter(function (p) {
          return p && p.type === "text" && typeof p.text === "string";
        })
        .map(function (p) {
          return p.text;
        })
        .join("\n\n")
        .trim();
      if (text) return text;
    }
    if (Array.isArray(msg.parts)) {
      const text = msg.parts
        .filter(function (p) {
          return p && p.type === "text" && typeof p.text === "string";
        })
        .map(function (p) {
          return p.text;
        })
        .join("\n\n")
        .trim();
      if (text) return text;
    }
    if (typeof msg.text === "string") return msg.text.trim();
    return "";
  }

  function timelineTurns(sessionId) {
    try {
      if (Timeline && typeof Timeline.Turns === "function") {
        const turns = Timeline.Turns(sessionId);
        if (Array.isArray(turns)) return turns;
      }
    } catch (e) {}
    return [];
  }
  function timelineTurnText(sessionId, messageId) {
    const turns = timelineTurns(sessionId);
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i];
      if (t && String(t.messageId) === String(messageId) && t.role === "assistant" && t.text) return String(t.text).trim();
    }
    return "";
  }

  async function fetchMessageText(sessionId, messageId) {
    const rec = msgRecord(sessionId, messageId);
    if (rec.fetching) return rec.fetching;
    rec.fetching = (async function () {
      try {
        if (!Server || typeof Server.RequestAsync !== "function") return "";
        const sid = encodeURIComponent(sessionId);
        const mid = encodeURIComponent(messageId);
        const paths = ["/api/session/" + sid + "/message/" + mid, "/session/" + sid + "/message/" + mid];
        for (let i = 0; i < paths.length; i++) {
          try {
            const res = await Server.RequestAsync("GET", paths[i]);
            if (res && res.ok !== false && (res.json !== undefined || res.text !== undefined)) {
              const text = extractMessageText(res.json !== undefined ? res.json : res.text);
              if (text) {
                rec.full = text;
                rec.failed = false;
                return text;
              }
              if (res.ok === true) rec.failed = true;
            }
          } catch (e) {}
        }
        rec.failed = true;
        return "";
      } catch (e) {
        rec.failed = true;
        return "";
      } finally {
        rec.fetching = null;
        refresh();
      }
    })();
    return rec.fetching;
  }

  async function resolveMessageText(sessionId, messageId) {
    const rec = msgRecord(sessionId, messageId);
    const cached = cachedMessageText(rec);
    if (cached) return cached;
    const fromTimeline = timelineTurnText(sessionId, messageId);
    if (fromTimeline) {
      rec.full = fromTimeline;
      return fromTimeline;
    }
    const fetched = await fetchMessageText(sessionId, messageId);
    if (fetched) return fetched;
    return timelineTurnText(sessionId, messageId);
  }

  async function playMessage(sessionId, messageId, overrideText) {
    if (!sessionId || !messageId) return false;
    if (!state.health) {
      warn("Lazy daemon is offline", "Start it with `lazy daemon start` (port " + port + ").");
      return false;
    }
    state.pendingPlay = { sessionId, messageId, at: now() };
    refresh();
    try {
      let text = typeof overrideText === "string" && overrideText.trim() ? overrideText.trim() : "";
      if (text) rememberMessageText(sessionId, messageId, text, 0);
      if (!text) text = await resolveMessageText(sessionId, messageId);
      if (!text || !text.trim()) {
        warn("Nothing to play yet", "Lazy couldn't find text for this reply.");
        return false;
      }
      // force + no auto: user explicitly asked for this reply; mode "session" replaces only
      // this session's speech and never disturbs other sessions.
      const r = await callDaemon("/speak", "POST", {
        text,
        sessionID: sessionId,
        messageID: messageId,
        source: "manual",
        mode: "session",
        force: true,
      });
      if (!r.ok) {
        warn("Couldn't play this reply", r.error || "Lazy daemon isn't reachable.");
        return false;
      }
      if (r.data && r.data.skipped && r.data.skipped !== "empty") {
        warn("Couldn't play this reply", "The Lazy daemon skipped it (" + r.data.skipped + ").");
        return false;
      }
      announce("Lazy is reading the reply.");
      return true;
    } finally {
      state.pendingPlay = null;
      state.healthSig = "";
      await refreshHealth();
      refresh();
    }
  }

  async function onMessagePlay(sessionId, messageId) {
    const s = messageSpeech(sessionId, messageId);
    if (s.playing || s.queued || s.pending) {
      await stopSpeakingFor(sessionId, false);
      return;
    }
    await playMessage(sessionId, messageId);
  }

  // ---------- chimes, cross-session memory, models, agents, filesystem, queue and session helpers ----------
  state.memory = loadMemory();

  async function chime(kind) {
    try {
      await callDaemon("/chime", "POST", { kind: kind || "notify" });
    } catch (e) {}
  }

  function sanitizeMemory(m) {
    const out = { preferredVoice: null, goals: [], projects: [], history: [] };
    if (!m || typeof m !== "object") return out;
    if (typeof m.preferredVoice === "string") out.preferredVoice = m.preferredVoice.slice(0, 80);
    if (Array.isArray(m.goals)) {
      for (const g of m.goals) {
        if (!g || typeof g.text !== "string" || !g.text.trim()) continue;
        out.goals.push({ text: g.text.slice(0, 500), title: String(g.title || "").slice(0, 140), at: Number(g.at) || 0, sessionId: String(g.sessionId || "") });
        if (out.goals.length >= 20) break;
      }
    }
    if (Array.isArray(m.projects)) {
      for (const p of m.projects) {
        if (!p || typeof p.directory !== "string" || !p.directory.trim()) continue;
        out.projects.push({ directory: p.directory.slice(0, 400), title: String(p.title || "").slice(0, 160), at: Number(p.at) || 0, count: Math.max(1, Number(p.count) || 1) });
        if (out.projects.length >= 12) break;
      }
    }
    if (Array.isArray(m.history)) {
      for (const h of m.history) {
        if (!h || typeof h.text !== "string") continue;
        out.history.push({ role: h.role === "user" ? "user" : "lazy", text: h.text.slice(0, 500), at: Number(h.at) || 0 });
        if (out.history.length >= 20) break;
      }
    }
    return out;
  }
  function loadMemory() {
    let raw = null;
    try {
      raw = storeValue ? storeValue.Get() : null;
    } catch (e) {}
    return sanitizeMemory(raw);
  }
  function persistMemory() {
    try {
      if (storeValue) storeValue.Set(sanitizeMemory(state.memory));
    } catch (e) {}
  }
  function rememberGoal(text, title, sessionId) {
    const t = String(text || "").trim();
    if (!t) return;
    state.memory.goals = [{ text: t, title: String(title || ""), at: now(), sessionId: String(sessionId || "") }].concat(state.memory.goals || []).slice(0, 20);
    persistMemory();
  }
  function rememberProject(directory, title) {
    const dir = String(directory || "").trim();
    if (!dir) return;
    const key = dir.replace(/[\\/]+$/, "").toLowerCase();
    const prev = (state.memory.projects || []).find(function (p) {
      return String(p.directory).replace(/[\\/]+$/, "").toLowerCase() === key;
    });
    const rest = (state.memory.projects || []).filter(function (p) {
      return p !== prev;
    });
    const entry = { directory: dir, title: String(title || (prev && prev.title) || "").slice(0, 160), at: now(), count: (prev ? prev.count || 1 : 0) + 1 };
    state.memory.projects = [entry].concat(rest).slice(0, 12);
    persistMemory();
  }
  function setPreferredVoice(value) {
    const v = typeof value === "string" ? value : "";
    if (state.memory.preferredVoice === v) return;
    state.memory.preferredVoice = v;
    persistMemory();
  }
  async function applyPreferredVoice(sessionId) {
    if (!sessionId) return false;
    const prefVoice = state.memory.preferredVoice;
    if (prefVoice === null || prefVoice === undefined) return false;
    const pref = sessionPref(sessionId);
    if (pref && Object.prototype.hasOwnProperty.call(pref, "voice")) return false;
    if ((sessionVoiceValue(sessionId) || "") === prefVoice) return false;
    const r = await postConfig({ sessionID: sessionId, voice: prefVoice === "" ? "default" : prefVoice });
    return !!r.ok;
  }

  function pendingDialogActive() {
    const pd = state.pendingDialog;
    if (!pd) return false;
    if (now() - (pd.at || 0) > 45000) {
      state.pendingDialog = null;
      refresh();
      return false;
    }
    return true;
  }
  async function setDialog(dialog) {
    state.pendingDialog = dialog || null;
    refresh();
    if (dialog) await chime("confirm");
  }
  function confirmYes(norm) {
    return /^(?:yes|yep|yeah|yup|confirm|confirmed|affirmative|sure|do it|go ahead|please do)\b/.test(norm) || /\bconfirm\b/.test(norm);
  }
  function confirmNo(norm) {
    return /^(?:no|nope|nah|cancel|forget it|never ?mind|leave it|keep it|stop|abort|don'?t|do not)\b/.test(norm);
  }
  const WHOLE_NO_RE = /^(?:no|nope|nah|cancel|forget it|never ?mind|leave it|keep it|stop|abort|don'?t|do not)(?:\s+(?:it|that|this|please))?$/;

  function modelCatalog() {
    try {
      if (Models && typeof Models.List === "function") {
        const list = Models.List();
        if (Array.isArray(list)) {
          return list.filter(function (m) {
            return m && m.providerId && m.modelId;
          });
        }
      }
    } catch (e) {}
    return [];
  }
  function modelLabelOf(m) {
    return String((m && (m.name || m.modelId)) || "").trim();
  }
  function scoreModel(query, m) {
    const q = String(query || "").toLowerCase().replace(/\bmodel\b/g, " ").replace(/\s+/g, " ").trim();
    if (!q) return 0;
    const cq = compactText(q);
    const fields = [m.name, m.modelId, m.providerId, m.providerName].map(function (x) {
      return String(x || "").toLowerCase();
    });
    let score = 0;
    for (const f of fields) {
      if (!f) continue;
      if (f === q) score += 20;
      if (compactText(f) === cq) score += 18;
      else if (cq.length >= 3 && compactText(f).indexOf(cq) >= 0) score += 10;
      const toks = q.split(/\s+/).filter(function (w) { return w.length >= 2; });
      for (const tok of toks) if (f.indexOf(tok) >= 0) score += 3;
    }
    return score;
  }
  function resolveModel(query) {
    const list = modelCatalog();
    const q = String(query || "").trim();
    if (!list.length) return { ok: false, error: "empty", matches: [] };
    const scored = list
      .map(function (m) { return { m: m, score: scoreModel(q, m) }; })
      .filter(function (x) { return x.score > 0; })
      .sort(function (a, b) { return b.score - a.score; });
    if (!scored.length) return { ok: false, error: "none", matches: list };
    return { ok: true, model: scored[0].m, others: scored.slice(1, 3).map(function (x) { return x.m; }) };
  }
  function currentModelInfo() {
    try {
      const m = typeof Composer.Model === "function" ? Composer.Model() : null;
      if (m) return { providerId: m.providerId || "", modelId: m.modelId || "", name: m.name || m.modelId || "current model" };
    } catch (e) {}
    return null;
  }
  function currentAgent() {
    try {
      if (typeof Composer.Agent === "function") {
        const a = Composer.Agent();
        if (a) return String(a);
      }
    } catch (e) {}
    return "";
  }
  async function fulfillSetModel(query) {
    const res = resolveModel(query);
    if (!res.ok) {
      if (res.error === "empty") return { speech: "I can't see the model catalog from here.", kind: "local" };
      const names = (res.matches || []).slice(0, 4).map(modelLabelOf).filter(Boolean);
      return { speech: "I couldn't find a model matching " + query + (names.length ? ". Available models include " + joinNames(names) + "." : "."), kind: "local" };
    }
    try {
      if (typeof Composer.SetModel !== "function") throw new Error("model switching isn't available here");
      Composer.SetModel(res.model.providerId, res.model.modelId);
    } catch (e) {
      return { speech: "I couldn't change the model: " + String((e && e.message) || e), kind: "local" };
    }
    const cur = currentModelInfo();
    const label = modelLabelOf(res.model);
    const provider = res.model.providerName || res.model.providerId || "";
    let out = "Switched to " + label + (provider ? " (" + provider + ")" : "") + ".";
    if (cur && cur.name && cur.name !== label) out += " The composer now shows " + cur.name + ".";
    return { speech: out, kind: "local", model: label };
  }
  async function fulfillSetAgent(name) {
    const wanted = String(name || "").toLowerCase().replace(/\b(?:agent|mode)\b/g, " ").replace(/\s+/g, " ").trim();
    const known = { build: "Build", plan: "Plan", general: "General", explore: "Explore" };
    if (!wanted) {
      const cur0 = currentAgent();
      return { speech: cur0 ? "You're in " + (known[cur0] || cur0) + " mode." : "I can't tell which agent mode is active.", kind: "local" };
    }
    let ok = false;
    try {
      if (typeof Composer.SetAgent === "function") {
        const tries = [wanted];
        const cap = wanted.charAt(0).toUpperCase() + wanted.slice(1);
        if (cap !== wanted) tries.push(cap);
        for (const cand of tries) {
          if (Composer.SetAgent(cand)) {
            ok = true;
            break;
          }
        }
      }
    } catch (e) {
      ok = false;
    }
    if (ok) return { speech: "Switched to " + (known[wanted] || wanted) + " mode.", kind: "local" };
    const cur = currentAgent();
    return { speech: "I couldn't switch to " + wanted + " mode." + (cur ? " You're in " + (known[cur] || cur) + " mode." : "") + " Try build or plan.", kind: "local" };
  }

  // ----- files: attach, browse, find -----
  function basenameOf(p) {
    return String(p || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || String(p || "");
  }
  function workspaceDir(sessionId) {
    try {
      const sid = sessionId || routedSessionId();
      const s = sid ? sessionById(sid) : null;
      if (s && s.directory) return String(s.directory);
    } catch (e) {}
    try {
      if (typeof Composer.Directory === "function") {
        const d = Composer.Directory();
        if (d) return String(d);
      }
    } catch (e) {}
    return "";
  }
  function guiExpandPath(raw, baseDir) {
    let p = String(raw == null ? "" : raw).trim().replace(/^["']|["']$/g, "").trim();
    const base = String(baseDir || "").replace(/[\\/]+$/, "");
    if (!p) return base || "~";
    const low = p.toLowerCase();
    const specials = {
      "my desktop": "~/Desktop",
      desktop: "~/Desktop",
      "my documents": "~/Documents",
      documents: "~/Documents",
      "my downloads": "~/Downloads",
      downloads: "~/Downloads",
      "my home": "~",
      "home folder": "~",
      home: "~",
      "this project": base || "~",
      "this folder": base || "~",
      "current project": base || "~",
      "current folder": base || "~",
      "this repo": base || "~",
      here: base || "~",
    };
    if (specials[low] !== undefined) return specials[low];
    if (p === "~" || p.startsWith("~/") || p.startsWith("~\\") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/")) return p;
    return base ? base + "/" + p : p;
  }
  function entryNames(entries, max) {
    const n = max || 6;
    const shown = entries.slice(0, n).map(function (e, i) {
      return i + 1 + ", " + e.name + (e.isDir ? " (folder)" : "");
    });
    return shown.join("; ") + (entries.length > n ? "; and " + (entries.length - n) + " more" : "");
  }
  async function daemonFsList(pathStr) {
    const r = await callDaemon("/fs/list?path=" + encodeURIComponent(pathStr || ""), "GET");
    if (r.ok && r.data && r.data.ok) return r.data;
    return { ok: false, error: (r.data && r.data.error) || r.error || "Couldn't read that folder." };
  }
  async function daemonFsSearch(dir, q) {
    const r = await callDaemon("/fs/search?dir=" + encodeURIComponent(dir || "") + "&q=" + encodeURIComponent(q || "") + "&limit=20", "GET");
    if (r.ok && r.data && r.data.ok) return r.data;
    return { ok: false, error: (r.data && r.data.error) || r.error || "Couldn't search that folder.", matches: [] };
  }
  async function daemonFsMkdir(pathStr) {
    const r = await callDaemon("/fs/mkdir", "POST", { path: pathStr });
    if (r.ok && r.data && r.data.ok) return r.data;
    return { ok: false, error: (r.data && r.data.error) || r.error || "Couldn't create that folder." };
  }
  function tryAttach(path) {
    if (!path || !Composer || typeof Composer.AttachFile !== "function") return null;
    try {
      const id = Composer.AttachFile({ path: String(path) });
      return id || null;
    } catch (e) {
      return null;
    }
  }
  async function fulfillAttachFile(query, ctx) {
    const ws = workspaceDir(ctx && ctx.sessionId);
    const raw = cleanInstruction(stripWake(query))
      .replace(/^(?:the\s+)?(?:file|folder)\s+/i, "")
      .replace(/^["']|["']$/g, "")
      .trim();
    if (!raw) return { speech: "Which file should I attach? Say, attach file, and the path.", kind: "local" };
    const expanded = guiExpandPath(raw, ws);
    const candidates = [];
    if (expanded && expanded !== raw) candidates.push(expanded);
    candidates.push(raw);
    if (ws) candidates.push(ws.replace(/[\\/]+$/, "") + "/" + raw);
    for (const cand of candidates) {
      const id = tryAttach(cand);
      if (id) return { speech: "Attached " + basenameOf(cand) + " to the prompt.", kind: "local" };
    }
    if (ws) {
      const found = await daemonFsSearch(ws, basenameOf(raw));
      if (found.ok && found.matches && found.matches.length) {
        const files = found.matches.filter(function (x) { return !x.isDir; });
        if (files.length === 1) {
          if (tryAttach(files[0].path)) return { speech: "Found and attached " + files[0].name + " to the prompt.", kind: "local" };
        }
        if (files.length > 1) {
          state.lastPick = { kind: "matches", dir: ws, entries: files, at: now() };
          refresh();
          return { speech: "I couldn't attach that exact path, but I found " + files.length + " files: " + entryNames(files, 4) + ". Say attach number one to add one.", kind: "local" };
        }
      }
    }
    return { speech: "I couldn't find a file called " + raw + " to attach.", kind: "local" };
  }
  async function fulfillBrowse(query, ctx) {
    const ws = workspaceDir(ctx && ctx.sessionId);
    let raw = cleanInstruction(stripWake(query || ""));
    raw = raw.replace(/^(?:in|inside|at|my|the)\s+/i, "").trim();
    let targetRaw = raw;
    if (state.lastPick && state.lastPick.kind === "listing" && raw) {
      const hit = state.lastPick.entries.find(function (e) {
        return e.isDir && e.name.toLowerCase() === raw.toLowerCase();
      });
      if (hit) targetRaw = hit.path;
    }
    const target = guiExpandPath(targetRaw || ws || "~", ws);
    const data = await daemonFsList(target);
    if (!data.ok) return { speech: "I couldn't open " + target + ": " + data.error, kind: "local" };
    state.lastPick = { kind: "listing", dir: data.path, entries: data.entries || [], at: now() };
    refresh();
    const entries = data.entries || [];
    const dirs = entries.filter(function (e) { return e.isDir; }).length;
    const files = entries.length - dirs;
    const base = basenameOf(data.path) || data.path;
    if (!entries.length) return { speech: base + " is empty.", kind: "local" };
    let out = base + " has " + dirs + " folder" + (dirs === 1 ? "" : "s") + " and " + files + " file" + (files === 1 ? "" : "s") + ". Numbers: " + entryNames(entries, 6) + ".";
    out += " Say attach number three, or browse a folder name.";
    return { speech: out, kind: "local" };
  }
  async function fulfillFindFiles(query, ctx) {
    const ws = workspaceDir(ctx && ctx.sessionId);
    let q = cleanInstruction(stripWake(query || ""));
    q = q.replace(/\s+in\s+(?:this|the current|my|the)?\s*(?:project|folder|workspace|repo)$/i, "").trim();
    if (!q) return { speech: "What file name should I look for?", kind: "local" };
    if (!ws) return { speech: "I don't know which folder to search yet.", kind: "local" };
    const data = await daemonFsSearch(ws, q);
    if (!data.ok) return { speech: "I couldn't search this project: " + data.error, kind: "local" };
    const matches = (data.matches || []).filter(function (m) { return !m.isDir; });
    if (!matches.length) return { speech: "I couldn't find any files matching " + q + " in this project.", kind: "local" };
    state.lastPick = { kind: "matches", dir: ws, entries: matches, at: now() };
    refresh();
    return { speech: "I found " + matches.length + " file" + (matches.length === 1 ? "" : "s") + ": " + entryNames(matches, 5) + ". Say attach number one to add one.", kind: "local" };
  }
  async function fulfillAttachPick(indexRaw) {
    const words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
    const key = String(indexRaw || "").toLowerCase();
    const n = /^\d+$/.test(key) ? Number(key) : words[key];
    if (!n || !state.lastPick || !state.lastPick.entries || !state.lastPick.entries.length) return { speech: "I don't have a list yet. Say browse this project, or find files named something, first.", kind: "local" };
    const entry = state.lastPick.entries[n - 1];
    if (!entry) return { speech: "There are only " + state.lastPick.entries.length + " entries in that list.", kind: "local" };
    if (entry.isDir) return { speech: entry.name + " is a folder. Say browse " + entry.name + " to look inside.", kind: "local" };
    const id = tryAttach(entry.path) || tryAttach(entry.rel);
    if (!id) return { speech: "I couldn't attach " + entry.name + ". It may be outside the workspace.", kind: "local" };
    return { speech: "Attached " + entry.name + " to the prompt.", kind: "local" };
  }

  // ----- sessions: switch, create, new project -----
  function routedObj() {
    try {
      return Sessions && typeof Sessions.Routed === "function" ? Sessions.Routed() || null : null;
    } catch (e) {
      return null;
    }
  }
  function openTabSession(sessionId) {
    if (!Tabs || typeof Tabs.Open !== "function") return false;
    try {
      Tabs.Open({ sessionId: String(sessionId), focus: true });
      return true;
    } catch (e) {
      return false;
    }
  }
  async function waitRoutedTo(sessionId, timeoutMs) {
    const id = String(sessionId);
    const loops = Math.max(1, Math.ceil((timeoutMs || 1500) / 60));
    for (let i = 0; i < loops; i++) {
      const r = routedObj();
      if (r && String(r.id) === id) return true;
      await task.wait(0.06);
    }
    return false;
  }
  async function teardownCallQuietly(call) {
    if (!call) return;
    if (state.call === call) state.call = null;
    refresh();
    await endCapture(call, true);
    try {
      await callDaemon("/stop", "POST", call.sessionId ? { sessionID: call.sessionId, reason: "session-switch" } : { reason: "session-switch" });
    } catch (e) {}
    if (call.sessionId) {
      try {
        await callDaemon("/call", "POST", { sessionID: call.sessionId, active: false });
      } catch (e) {}
    }
    state.healthSig = "";
    await refreshHealth();
  }
  async function startLazyInSession(session) {
    try {
      await startCall({ sessionId: String(session.id), directory: session.directory || "" });
    } catch (e) {}
    return !!(state.call && state.call.sessionId === String(session.id));
  }
  async function switchToSession(session, keepLazy) {
    const targetId = String(session.id);
    const wasCall = !!state.call;
    if (routedSessionId() === targetId) return { ok: true, already: true, lazyRestarted: wasCall };
    if (wasCall) await teardownCallQuietly(state.call);
    if (!openTabSession(targetId)) return { ok: false, error: "This window can't open sessions." };
    await waitRoutedTo(targetId, 1600);
    rememberProject(session.directory || "", session.title || "");
    let lazyRestarted = false;
    if (wasCall && keepLazy !== false) lazyRestarted = await startLazyInSession(session);
    refresh();
    return { ok: true, already: false, lazyRestarted: lazyRestarted };
  }
  async function createSessionOnServer(directory, title) {
    if (!Server || typeof Server.RequestAsync !== "function") return { ok: false, error: "The OpenCode server API isn't available." };
    const body = { title: title || "New session" };
    if (directory) body.location = { directory: directory };
    const paths = ["/api/session", "/session"];
    let lastErr = "The server didn't create a session.";
    for (let i = 0; i < paths.length; i++) {
      try {
        const res = await Server.RequestAsync("POST", paths[i], body);
        if (res && res.ok === true) {
          let payload = res.json;
          if (payload === undefined && typeof res.text === "string" && res.text) {
            try {
              payload = JSON.parse(res.text);
            } catch (e) {
              payload = null;
            }
          }
          const data = payload && payload.data !== undefined ? payload.data : payload;
          if (data && data.id) return { ok: true, session: { id: String(data.id), title: String(data.title || title || "New session"), directory: directory || "" } };
          lastErr = "The server returned no session id.";
        } else {
          if (res && (res.status === 404 || res.status === 405) && i === 0) continue;
          lastErr = (res && (res.error || (res.text && String(res.text).slice(0, 140)))) || "request failed";
        }
        break;
      } catch (e) {
        lastErr = String((e && e.message) || e);
      }
    }
    return { ok: false, error: lastErr };
  }
  async function fulfillNewSession(title) {
    const routed = routedObj();
    const sid = routed && routed.id ? String(routed.id) : routedSessionId();
    const s = sid ? sessionById(sid) : null;
    const directory = (s && s.directory) || workspaceDir(sid) || "";
    const t = cleanInstruction(title || "") || "New session";
    const wasCall = !!state.call;
    const created = await createSessionOnServer(directory, t);
    if (!created.ok) return { speech: "I couldn't create a new session: " + created.error, kind: "local" };
    const ns = created.session;
    if (wasCall) await teardownCallQuietly(state.call);
    const opened = openTabSession(ns.id);
    if (opened) await waitRoutedTo(ns.id, 1600);
    if (directory) rememberProject(directory, t);
    let lazyRestarted = false;
    let out = "Started a new session" + (t !== "New session" ? " called " + t : "") + (directory ? " in " + directory : "") + ".";
    if (!opened) out += " It was created, but this window couldn't switch to it automatically.";
    if (wasCall && opened) {
      lazyRestarted = await startLazyInSession({ id: ns.id, directory: directory, title: t });
      if (lazyRestarted) out += " Lazy mode is listening there.";
    }
    return { speech: out, kind: "switched", sessionId: ns.id, lazyRestarted: lazyRestarted };
  }
  async function fulfillNewProject(c) {
    const titleRaw = cleanInstruction(c && c.title ? c.title : "");
    let pathRaw = cleanInstruction(c && c.path ? c.path : "");
    if (!pathRaw) {
      await setDialog({ kind: "clarify-project", at: now(), title: titleRaw });
      const slug = titleRaw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "my-lab";
      return { speech: "Where should I create the project? Give me a folder path, like D:\\projects\\" + slug + ".", kind: "confirm" };
    }
    const base = workspaceDir(routedSessionId());
    const full = guiExpandPath(pathRaw, base);
    const mk = await daemonFsMkdir(full);
    if (!mk.ok) return { speech: "I couldn't create the folder " + full + ": " + mk.error, kind: "local" };
    const projectPath = String(mk.path || full);
    const title = titleRaw || basenameOf(projectPath) || "New project";
    const wasCall = !!state.call;
    const created = await createSessionOnServer(projectPath, title);
    if (!created.ok) return { speech: "I created the folder " + projectPath + ", but I couldn't start a session there: " + created.error, kind: "local" };
    const ns = created.session;
    if (wasCall) await teardownCallQuietly(state.call);
    const opened = openTabSession(ns.id);
    if (opened) await waitRoutedTo(ns.id, 1600);
    rememberProject(projectPath, title);
    let lazyRestarted = false;
    let out = "Created project folder " + projectPath + " and started a session called " + title + ".";
    if (!opened) out += " This window couldn't switch to it automatically.";
    if (wasCall && opened) {
      lazyRestarted = await startLazyInSession({ id: ns.id, directory: projectPath, title: title });
      if (lazyRestarted) out += " Lazy mode is listening there.";
    }
    return { speech: out, kind: "switched", sessionId: ns.id, lazyRestarted: lazyRestarted };
  }

  // ----- queue (OpenCode inbox) + confirmed interrupt -----
  async function fetchInboxItems(sessionId) {
    const sid = String(sessionId || routedSessionId() || "");
    if (!sid) return { ok: false, error: "No session is active.", items: [] };
    if (!Server || typeof Server.RequestAsync !== "function") return { ok: false, error: "The OpenCode server API isn't available.", items: [] };
    try {
      const res = await Server.RequestAsync("GET", "/api/session/" + encodeURIComponent(sid) + "/inbox");
      if (!res || res.ok === false) return { ok: false, error: (res && (res.error || res.text)) || "request failed", items: [] };
      let payload = res.json;
      if (payload === undefined && typeof res.text === "string" && res.text) {
        try {
          payload = JSON.parse(res.text);
        } catch (e) {
          payload = null;
        }
      }
      const data = payload && Array.isArray(payload.data) ? payload.data : Array.isArray(payload) ? payload : [];
      const items = data
        .map(function (it) {
          return { id: String((it && it.id) || ""), type: String((it && it.type) || ""), text: String((it && it.payload && it.payload.text) || ""), delivery: (it && it.delivery) || "" };
        })
        .filter(function (it) {
          return !!it.id;
        });
      return { ok: true, sessionId: sid, items: items };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), items: [] };
    }
  }
  async function doRemoveQueuedItem(pd) {
    try {
      const res = await Server.RequestAsync("DELETE", "/api/session/" + encodeURIComponent(pd.sessionId) + "/inbox/" + encodeURIComponent(pd.itemId));
      if (res && (res.ok === true || res.status === 204 || res.status === 200)) return { speech: "Removed that queued task.", kind: "local" };
      return { speech: "I couldn't remove that queued task: " + ((res && (res.error || res.text)) || "request failed"), kind: "local" };
    } catch (e) {
      return { speech: "I couldn't remove that queued task: " + String((e && e.message) || e), kind: "local" };
    }
  }
  async function doStopAgent(sessionId, title) {
    const sid = String(sessionId || routedSessionId() || "");
    if (!sid) return { speech: "No session is active.", kind: "local" };
    let ok = false;
    let err = "";
    try {
      if (Server && typeof Server.RequestAsync === "function") {
        const res = await Server.RequestAsync("POST", "/api/session/" + encodeURIComponent(sid) + "/interrupt", {});
        if (res && res.ok === true) ok = true;
        else err = (res && (res.error || res.text)) || "request failed";
      }
    } catch (e) {
      err = String((e && e.message) || e);
    }
    if (!ok) {
      try {
        ok = !!Commands.Run("prompt.stop");
      } catch (e) {}
    }
    if (ok) {
      if (state.call && state.call.sessionId === sid) {
        state.call.agentBusy = false;
        refresh();
      }
      return { speech: "Interrupted the agent's current run" + (title ? " in " + title : "") + ". Queued items are untouched.", kind: "local" };
    }
    return { speech: "I couldn't interrupt the agent" + (err ? ": " + err : "."), kind: "local" };
  }
  async function fulfillQueueList() {
    const r = await fetchInboxItems(routedSessionId());
    if (!r.ok) return { speech: "I couldn't read the queue: " + r.error, kind: "local" };
    const items = r.items.filter(function (it) { return it.type === "user" && it.text.trim(); });
    if (!items.length) return { speech: "The queue is empty — the agent has nothing waiting.", kind: "local" };
    const labels = items.slice(0, 5).map(function (it, i) {
      return i + 1 + ", " + gTruncate(it.text.replace(/\s+/g, " "), 70);
    });
    return { speech: "There are " + items.length + " queued item" + (items.length === 1 ? "" : "s") + ": " + labels.join("; ") + ". Say remove the last queued task to delete one — I'll ask you to confirm.", kind: "local" };
  }
  async function fulfillQueueRemove() {
    const r = await fetchInboxItems(routedSessionId());
    if (!r.ok) return { speech: "I couldn't read the queue: " + r.error, kind: "local" };
    const items = r.items.filter(function (it) { return it.type === "user" && it.text.trim(); });
    if (!items.length) return { speech: "Nothing is queued for the agent.", kind: "local" };
    const last = items[items.length - 1];
    await setDialog({ kind: "confirm-queue-remove", at: now(), sessionId: r.sessionId, itemId: last.id, text: last.text });
    return { speech: "The last queued task says: \"" + gTruncate(last.text.replace(/\s+/g, " "), 80) + "\". Say confirm to remove it, or no to keep it.", kind: "confirm" };
  }


  // ---------- Lazy conversation log / Jarvis routing ----------
  const SPEECH_GRACE_MS = 500;
  const SPEECH_WAIT_MS = 1800;
  const DICTATION_STOP_MS = 120;
  const MAX_LOG = 12;
  const MAX_READ_CHARS = 1400;

  function pushLog(role, text) {
    const t = String(text == null ? "" : text).trim();
    if (!t) return;
    state.lazyLog.push({ role: role === "user" ? "user" : "lazy", text: t.length > 800 ? t.slice(0, 799) + "…" : t, at: now() });
    if (state.lazyLog.length > MAX_LOG) state.lazyLog.splice(0, state.lazyLog.length - MAX_LOG);
    refresh();
  }

  function extractDictated(raw, base) {
    const r = String(raw == null ? "" : raw);
    const b = String(base == null ? "" : base);
    if (!b) return r;
    if (r.indexOf(b) === 0) return r.slice(b.length).replace(/^\s+/, "");
    if (r.length >= b.length && r.slice(r.length - b.length) === b) return r.slice(0, r.length - b.length).replace(/\s+$/, "");
    return r;
  }

  function stripWake(raw) {
    return String(raw == null ? "" : raw)
      .trim()
      .replace(/^(?:(?:hey|ok|okay|hi)\s+)?(?:lazy|jarvis)\b[\s,!.:;-]*/i, "")
      .trim();
  }
  function normalizeUtterance(raw) {
    return stripWake(raw).toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, " ").replace(/[.!?]+$/g, "").trim();
  }
  function cleanInstruction(raw) {
    return String(raw == null ? "" : raw)
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^(?:please\s+)/i, "")
      .replace(/[.!?]+$/, "")
      .trim();
  }

  // ----- tiny local summarisers (same behaviour as lib/summarize.mjs) -----
  function gCleanInline(text) {
    return String(text == null ? "" : text)
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]+>/g, " ")
      .replace(/(\*\*|__)(.*?)\1/g, "$2")
      .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=$|[\s).,!?:;])/g, "$1$2")
      .replace(/~~(.*?)~~/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
  }
  function gStrip(text) {
    const lines = String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let inCode = false;
    let para = [];
    const flush = function () {
      if (para.length) {
        out.push(gCleanInline(para.join(" ")));
        para = [];
      }
    };
    for (const raw of lines) {
      const line = raw.trim();
      if (/^```/.test(line) || /^~~~/.test(line)) {
        inCode = !inCode;
        flush();
        continue;
      }
      if (inCode) continue;
      if (!line) {
        flush();
        continue;
      }
      if (/^\|?\s*:?-{2,}/.test(line)) continue;
      const h = line.match(/^#{1,6}\s+(.*)$/);
      if (h) {
        flush();
        out.push(gCleanInline(h[1]));
        continue;
      }
      const b = line.match(/^\s*(?:[-*+•]|\d+[.)])\s+(.*)$/);
      if (b) {
        flush();
        const c = gCleanInline(b[1]);
        if (c) out.push(c);
        continue;
      }
      para.push(line.replace(/^\s*>\s?/, ""));
    }
    flush();
    return out;
  }
  function gMarker(text) {
    const lines = String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
    let found = "";
    let inCode = false;
    for (const line of lines) {
      if (/^\s*(```|~~~)/.test(line)) {
        inCode = !inCode;
        continue;
      }
      if (inCode) continue;
      const m = line.match(/^\s*(?:[-*>#]+\s*)?\*{0,2}(?:summary for lazy|lazy summary|summary)\*{0,2}\s*[:\-–—]\s*\*{0,2}\s*(.+)$/i);
      if (m) found = gCleanInline(m[1]);
    }
    return found;
  }
  function gTruncate(text, maxChars) {
    const t = String(text == null ? "" : text).trim();
    if (t.length <= maxChars) return t;
    const cut = t.slice(0, Math.max(1, maxChars - 1));
    const at = cut.lastIndexOf(" ");
    let out = (at > maxChars * 0.5 ? cut.slice(0, at) : cut).replace(/[\s,;:\-–—]+$/, "");
    if (out && !/[.!?…]$/.test(out)) out += "…";
    return out;
  }
  const G_OPENER = /^(?:sure|okay|ok|done|great|alright|all right|got it|will do|happy to help|i'?ll\b|i will\b|i am going to\b|i'?m going to\b|let me\b|first,?\s+i'?ll\b|now\s+i'?ll\b|looking\b|checking\b|running\b|i'?m checking\b|i'?ll check\b)/i;
  const G_TRIVIAL = /^(?:done|finished|completed|all set|ok|okay|sure|yes|no|great|thanks)[.!]*$/i;
  function guiSummarize(text, maxChars) {
    const max = maxChars || 240;
    const raw = String(text == null ? "" : text).trim();
    if (!raw) return "";
    const marker = gMarker(raw);
    if (marker) return gTruncate(marker, Math.max(max, 200));
    const sentences = [];
    for (const p of gStrip(raw)) {
      for (const s of p.split(/(?<=[.!?…])\s+/)) {
        const t = gCleanInline(s).replace(/^[\-–—:;,\s]+|[\s:;,\-–—]+$/g, "").trim();
        if (t) sentences.push(t);
      }
    }
    if (!sentences.length) return "";
    const meaningful = sentences.filter(function (s) {
      return !G_TRIVIAL.test(s) && !G_OPENER.test(s);
    });
    const pool = meaningful.length ? meaningful : sentences;
    const joined = pool.join(" ");
    if (joined.length <= max && pool.length <= 3) return joined;
    let out = "";
    let used = 0;
    for (const s of pool) {
      if (used >= 2) break;
      if (out && out.length + 1 + s.length > max) break;
      if (!out && s.length > max) {
        out = gTruncate(s, max);
        used++;
        break;
      }
      out = out ? out + " " + s : s;
      used++;
    }
    return out || gTruncate(pool[0], max);
  }
  function gProgress(text) {
    const raw = String(text == null ? "" : text);
    const re = /^\s*[-*+]\s*\[([ xX])\]\s+/gm;
    let total = 0;
    let done = 0;
    let m;
    while ((m = re.exec(raw))) {
      total++;
      if (m[1].toLowerCase() === "x") done++;
    }
    if (total >= 2) return { kind: "checklist", done: done, total: total, percent: Math.round((done / total) * 100) };
    const pre = /(?:^|[^\d])(\d{1,3})\s?%/g;
    let last = null;
    while ((m = pre.exec(raw))) {
      const n = Number(m[1]);
      if (n >= 0 && n <= 100) last = n;
    }
    if (last != null && /\b(?:complete|completed|completion|progress|done|finished|implemented|ready)\b/i.test(raw)) return { kind: "percent", percent: last };
    return null;
  }
  function gTitle(text) {
    const words = gCleanInline(text)
      .replace(/^(?:please\s+)?(?:can you\s+|could you\s+|would you\s+)?/i, "")
      .replace(/^(?:set\s+(?:a\s+|the\s+)?goal(?:\s+(?:to|for|of))?|make\s+it\s+(?:a\s+)?goal\s+to|goal\s*[:,]?)\s+/i, "")
      .split(/\s+/)
      .filter(Boolean);
    const slice = words.slice(0, 9).join(" ");
    if (!slice) return "Voice request";
    return slice.charAt(0).toUpperCase() + slice.slice(1) + (words.length > 9 ? "…" : "");
  }
  function gFullForSpeech(text) {
    let t = String(text == null ? "" : text);
    t = t.replace(/^\s*(?:[-*>#]+\s*)?\*{0,2}(?:summary for lazy|lazy summary)\*{0,2}\s*[:\-–—]\s*.*$/gim, " ");
    t = t.replace(/```[\s\S]*?```/g, " Code block omitted. ");
    const cleaned = gStrip(t).join(" ");
    return gTruncate(cleaned, MAX_READ_CHARS);
  }

  // ----- session lookup / status answers (answered locally, never sent to the agent) -----
  function routedSessionId() {
    try {
      const r = Sessions && typeof Sessions.Routed === "function" ? Sessions.Routed() : null;
      if (r && r.id) return String(r.id);
    } catch (e) {}
    return state.call && state.call.sessionId ? state.call.sessionId : "";
  }
  function listSessions() {
    const out = [];
    const seen = {};
    const add = function (arr) {
      if (!Array.isArray(arr)) return;
      for (const s of arr) {
        if (s && s.id && !seen[s.id]) {
          seen[s.id] = 1;
          out.push(s);
        }
      }
    };
    try {
      if (Sessions && typeof Sessions.List === "function") add(Sessions.List());
    } catch (e) {}
    try {
      if (Sessions && typeof Sessions.List === "function") add(Sessions.List({ server: "*" }));
    } catch (e) {}
    try {
      if (Sessions && typeof Sessions.Open === "function") add(Sessions.Open());
    } catch (e) {}
    return out;
  }
  function sessionById(sessionId) {
    if (!sessionId) return null;
    try {
      if (Sessions && typeof Sessions.Get === "function") {
        const s = Sessions.Get(String(sessionId));
        if (s) return s;
      }
    } catch (e) {}
    try {
      if (Sessions && typeof Sessions.Routed === "function") {
        const r = Sessions.Routed();
        if (r && String(r.id) === String(sessionId)) return r;
      }
    } catch (e) {}
    const list = listSessions();
    for (let i = 0; i < list.length; i++) if (String(list[i].id) === String(sessionId)) return list[i];
    return null;
  }
  function sessionBusy(sessionId) {
    if (!sessionId) return false;
    if (state.call && state.call.sessionId === String(sessionId) && state.call.agentBusy) return true;
    const s = sessionById(sessionId);
    if (!s) return false;
    const st = s.status;
    return !!(s.busy || st === "busy" || st === "waiting-permission" || st === "waiting-question");
  }
  function sessionStatusWord(s) {
    const st = s && s.status;
    if (st === "waiting-permission") return "waiting for your permission";
    if (st === "waiting-question") return "waiting for your answer to a question";
    if (st === "error") return "idle after an error";
    if ((s && s.busy) || st === "busy") return "still working on it";
    return "idle right now";
  }
  function byUpdatedDesc(a, b) {
    return (Number(b && b.updated) || 0) - (Number(a && a.updated) || 0);
  }
  function compactText(s) {
    return String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]/g, "");
  }
  function sessionScore(query, s) {
    if (!query) return 0;
    const q = String(query).toLowerCase().trim();
    const title = String(s.title || "").toLowerCase();
    const dir = String(s.directory || "").replace(/\\/g, "/").toLowerCase();
    const base = dir.split("/").filter(Boolean).pop() || "";
    const cq = compactText(q);
    let score = 0;
    if (cq.length >= 3) {
      if (compactText(title).indexOf(cq) >= 0) score += 12;
      if (compactText(base).indexOf(cq) >= 0) score += 14;
      else if (compactText(dir).indexOf(cq) >= 0) score += 8;
    }
    const toks = q.split(/\s+/).filter(function (w) {
      return w.length >= 2;
    });
    for (const tok of toks) {
      if (title.indexOf(tok) >= 0) score += 4;
      if (base.indexOf(tok) >= 0) score += 5;
      else if (dir.indexOf(tok) >= 0) score += 2;
      else if (tok.length >= 4 && (title.indexOf(tok.slice(0, 4)) >= 0 || base.indexOf(tok.slice(0, 4)) >= 0)) score += 1;
    }
    return score;
  }
  function findSessionForQuery(query, extraList) {
    const seenIds = {};
    const all = [];
    const merged = listSessions().concat(Array.isArray(extraList) ? extraList : []);
    for (const s of merged) {
      if (s && s.id && !seenIds[String(s.id)]) {
        seenIds[String(s.id)] = 1;
        all.push(s);
      }
    }
    all.sort(byUpdatedDesc);
    const q = String(query || "").trim();
    const rid = routedSessionId();
    if (!q) {
      const routed = rid ? sessionById(rid) : null;
      if (routed) return { session: routed, query: q, others: [] };
      if (rid) return { session: { id: rid, title: "This session", directory: "" }, query: q, others: all.slice(0, 4) };
      return { session: all[0] || null, query: q, others: all.slice(1, 4), fallback: true };
    }
    const scored = all
      .map(function (s) {
        return { s: s, score: sessionScore(q, s) };
      })
      .filter(function (x) {
        return x.score > 0;
      })
      .sort(function (a, b) {
        return b.score - a.score || byUpdatedDesc(a.s, b.s);
      });
    if (!scored.length) return { session: null, query: q, others: all.slice(0, 4) };
    if (scored.length > 1 && scored[0].score === scored[1].score && rid) {
      const idx = scored.findIndex(function (x) {
        return String(x.s.id) === String(rid);
      });
      if (idx > 0) scored.unshift(scored.splice(idx, 1)[0]);
    }
    return { session: scored[0].s, query: q, others: scored.slice(1, 3).map(function (x) { return x.s; }) };
  }
  function joinNames(names) {
    const list = names.filter(Boolean);
    if (!list.length) return "";
    if (list.length === 1) return list[0];
    if (list.length === 2) return list[0] + " and " + list[1];
    return list.slice(0, -1).join(", ") + ", and " + list[list.length - 1];
  }

  async function serverSessions() {
    if (!Server || typeof Server.RequestAsync !== "function") return [];
    try {
      const res = await Server.RequestAsync("GET", "/api/session?limit=100");
      if (!res || res.ok === false) return [];
      let payload = res.json;
      if (payload === undefined && typeof res.text === "string" && res.text) {
        try {
          payload = JSON.parse(res.text);
        } catch (e) {
          payload = null;
        }
      }
      const data = payload && Array.isArray(payload.data) ? payload.data : Array.isArray(payload) ? payload : [];
      return data
        .filter(function (s) {
          return s && s.id;
        })
        .map(function (s) {
          return {
            id: String(s.id),
            title: s.title || "Untitled session",
            directory: (s.location && s.location.directory) || s.directory || "",
            busy: false,
            status: s.outcome === "failed" ? "error" : undefined,
            agent: s.agent || "",
            modelId: (s.model && s.model.id) || s.modelId || "",
            updated: (s.time && s.time.updated) || s.updated || 0,
            messages: s.messages,
          };
        });
    } catch (e) {
      return [];
    }
  }
  async function serverMessages(sessionId, limit) {
    if (!sessionId || !Server || typeof Server.RequestAsync !== "function") return [];
    try {
      const enc = encodeURIComponent(String(sessionId));
      const res = await Server.RequestAsync("GET", "/api/session/" + enc + "/message?limit=" + (limit || 20) + "&order=desc");
      if (!res || res.ok === false) return [];
      let payload = res.json;
      if (payload === undefined && typeof res.text === "string" && res.text) {
        try {
          payload = JSON.parse(res.text);
        } catch (e) {
          payload = null;
        }
      }
      const data = payload && Array.isArray(payload.data) ? payload.data : Array.isArray(payload) ? payload : [];
      return data;
    } catch (e) {
      return [];
    }
  }
  async function gatherSessionTurns(sessionId) {
    const tl = timelineTurns(String(sessionId));
    if (tl.length) return { turns: tl, source: "timeline" };
    const msgs = await serverMessages(sessionId, 24);
    const out = [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const msg = msgs[i];
      if (!msg) continue;
      if (msg.type === "user") {
        const text = String(msg.text || "").trim();
        if (text) out.push({ role: "user", text: text, completed: true, id: msg.id });
        continue;
      }
      if (msg.type === "assistant") {
        const text = extractMessageText(msg);
        const parts = Array.isArray(msg.content) ? msg.content : [];
        const running = parts.some(function (p) {
          return p && p.type === "tool" && p.state && p.state.status === "running";
        });
        out.push({ role: "assistant", text: text, completed: !running, id: msg.id });
      }
    }
    return { turns: out, source: "server" };
  }
  async function describeSession(session) {
    const sid = String(session.id);
    const title = session.title || "This session";
    let out = title + " is " + sessionStatusWord(session) + ".";
    const gathered = await gatherSessionTurns(sid);
    const turns = gathered.turns || [];
    const assistantTurns = turns.filter(function (t) {
      return t && t.role === "assistant" && String(t.text || "").trim();
    });
    const last = assistantTurns[assistantTurns.length - 1];
    if (last) {
      const gist = guiSummarize(last.text, 190);
      if (gist) out += " Last update: " + gist;
      const pr = gProgress(last.text);
      if (pr) out += pr.kind === "checklist" ? " Latest checklist: " + pr.done + " of " + pr.total + " done." : " The latest update mentions " + pr.percent + " percent complete.";
    } else if (!turns.length) {
      out += " I don't see any messages in it yet.";
    }
    if (turns.length) {
      const userCount = turns.filter(function (t) {
        return t && t.role === "user";
      }).length;
      const done = assistantTurns.filter(function (t) {
        return t.completed !== false;
      }).length;
      out += " I can see " + userCount + " request" + (userCount === 1 ? "" : "s") + " and " + done + " repl" + (done === 1 ? "y" : "ies") + " so far.";
    }
    return gTruncate(out, 420);
  }
  async function latestAssistantText(sessionId) {
    const sid = String(sessionId || "");
    if (!sid) return "";
    if (state.call && state.call.sessionId === sid && state.call.lastAgentText) return state.call.lastAgentText;
    const tl = timelineTurns(sid);
    for (let i = tl.length - 1; i >= 0; i--) {
      const t = tl[i];
      if (t && t.role === "assistant" && String(t.text || "").trim()) return String(t.text);
    }
    const msgs = await serverMessages(sid, 8);
    for (const msg of msgs) {
      if (msg && msg.type === "assistant") {
        const text = extractMessageText(msg);
        if (text) return text;
      }
    }
    let last = "";
    state.messages.forEach(function (rec) {
      if (rec && rec.sessionId === sid) {
        const t = cachedMessageText(rec);
        if (t) last = t;
      }
    });
    return last;
  }

  // ----- utterance classification -----
  function isSessionQuery(t) {
    const mentionsSession = /\b(?:session|project|workspace|agent|opencode|open code)\b/.test(t);
    const statusWord = /\b(?:going on|happening|happened|status|progress|completed|complete|completion|done|finished|finish|update|summary|recap|where are we|how far|how much|doing|busy|working|idle)\b/.test(t);
    const startsInfo = /^(?:what|how|where|which|who|is|are|was|were|did|does|do|tell me|show me|give me|look at|look into|check(?: on)?|status|progress|update me|summari[sz]e|summary|report)\b/.test(t);
    const codeRef = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|json|md|css|html|sh|ps1)\b/.test(t) || /\b(?:file|function|class|code|line|bug|error|stack trace)\b/.test(t);
    if (/^(?:look at|look into|check(?: on)?|tell me about)\b/.test(t) && mentionsSession && !codeRef) return true;
    if (/^(?:look at|look into|check(?: on)?)\b/.test(t) && /\b(?:session|project)\b/.test(t) && /\b(?:tell me|how|what|progress|status|completed|going on|update|done)\b/.test(t)) return true;
    if (startsInfo && statusWord && (mentionsSession || /\b(?:this|that|it|there|current|our|you)\b/.test(t))) return true;
    if (statusWord && /\b(?:this|that|the|our|current)\s+(?:session|project|workspace)\b/.test(t)) return true;
    return false;
  }
  function sessionQueryFrom(t) {
    let q = " " + String(t || "") + " ";
    const patterns = [
      /\b(?:please|kindly)\b/g,
      /\b(?:can|could|would)\s+you\b/g,
      /\b(?:i want you to|i'd like you to|go and)\b/g,
      /\b(?:look|check|have a look)\s+(?:in to|into|in|at|on)\b/g,
      /\bcheck on\b/g,
      /\bcheck\b/g,
      /\b(?:tell|show|give)\s+me\b/g,
      /\b(?:an?\s+)?update\s+(?:on|about|for)\b/g,
      /\bupdate me on\b/g,
      /\bwhat(?:'s| is| are| was| were)\s+(?:going on|happening|happened|up)\b/g,
      /\bhow\s+much\s+(?:of\s+)?(?:it\s+|the\s+\w+\s+|this\s+\w+\s+)?(?:is\s+)?(?:completed?|complete|done|finished)\b/g,
      /\bhow(?:'s| is)\s+(?:it\s+)?(?:going|doing|coming along)\b/g,
      /\bhow\s+(?:is|are)\b/g,
      /\b(?:status|progress|summary|recap|state|completion)\s+(?:of|on|for)\b/g,
      /\b(?:summari[sz]e|summary|status|progress|update|recap|report|about)\b/g,
      /\b(?:that|the|this|current|our|your|my|recent|latest)\b/g,
      /\b(?:session|project|workspace|conversation|chat|task)\b/g,
      /\b(?:in|on|of|for|with|there|here|and|then|also|now|doing|busy|working|idle|completed?|done|finished|tell|me|how|what|where|much)\b/g,
    ];
    for (const re of patterns) q = q.replace(re, " ");
    return q.replace(/[^a-z0-9._\-\s]/g, " ").replace(/\s+/g, " ").trim();
  }
  function isVagueInstruction(t) {
    return /^(?:do (?:it|that|this|the thing|something)|handle (?:it|that|this)|fix (?:it|that|this)|change (?:it|that|this)|update (?:it|that|this)|make (?:it|that) (?:better|work|good|nice)|finish (?:it|that)|continue|go on|keep going|work on (?:it|that|this)|improve (?:it|that)|sort (?:it|that) out|take care of (?:it|that)|same thing|again|next)$/.test(t);
  }
  function stripSearchTail(q) {
    return cleanInstruction(String(q || "").replace(/\s+in\s+(?:this|the current|my|the)?\s*(?:project|folder|workspace|repo)$/i, "").trim());
  }
  function parseProjectRest(rest) {
    let s = String(rest || "").trim();
    let title = "";
    let p = "";
    let m = s.match(/^(?:called|named|titled)\s+(.+?)\s+(?:in|at)\s+(.+)$/i);
    if (m) {
      title = m[1];
      p = m[2];
    } else if ((m = s.match(/^(?:in|at)\s+(.+)$/i))) {
      p = m[1];
    } else if ((m = s.match(/^(?:called|named|titled)\s+(.+)$/i))) {
      title = m[1];
    } else if ((m = s.match(/^(.+?)\s+(?:in|at)\s+(.+)$/i))) {
      title = m[1];
      p = m[2];
    } else if (s) {
      title = s;
    }
    return { title: cleanInstruction(title), path: cleanInstruction(p) };
  }

  function classifyUtterance(raw) {
    const original = String(raw == null ? "" : raw).trim();
    const s = stripWake(original);
    const t = normalizeUtterance(original);
    if (!t) return { type: "greet" };
    if (/^(?:stop|stop listening|hang up|end(?: the)? call|quit|goodbye|bye|that's all|thats all|that's it|thats it|go to sleep|sleep)$/.test(t)) return { type: "end" };
    if (/^(?:yes|confirm|confirmed|affirmative|no|nope)$/.test(t)) return { type: "nothing-pending" };
    if (/^(?:cancel|cancel that|cancel it|abort|never ?mind)$/.test(t)) return { type: "help-cancel" };
    if (/^(?:help|what can you do|how do (?:i|you) (?:use you|work)|who are you|what are you)$/.test(t)) return { type: "help" };
    if (/^(?:hello|hi|hey|hiya|hey there|good (?:morning|afternoon|evening)|how are you|are you there|you there)$/.test(t)) return { type: "greet" };
    if (/^(?:(?:open|show)\s+(?:the\s+)?(?:lazy(?:\s+(?:panel|chat|sidebar))?|panel)|open\s+lazy)$/.test(t)) return { type: "open-panel" };
    if (/^(?:close|hide)\s+(?:the\s+)?(?:lazy(?:\s+(?:panel|chat|sidebar))?|panel)$/.test(t)) return { type: "close-panel" };
    if (/^(?:what(?:'s| is) (?:in |on )?(?:the )?queue|what(?:'s| is) queued|show (?:me )?(?:the )?queue|list (?:the )?queue|queue|any queued (?:tasks|prompts|items|work))$/.test(t)) return { type: "queue-list" };
    if (/^(?:(?:remove|delete|cancel|clear|drop)\s+(?:the\s+)?(?:last\s+|latest\s+)?(?:queued|queue)(?:\s+(?:task|prompt|item|message|work))?|remove the last queued(?: task| item| prompt)?|clear the queue|empty the queue)$/.test(t)) return { type: "queue-remove" };
    if (/^(?:cancel|stop|abort|interrupt|halt)\s+(?:the\s+)?(?:agent|current\s+(?:task|run|job|work)|running\s+(?:task|run|job|work)|turn|work)$/.test(t)) return { type: "agent-stop" };
    if (/^(?:what were my (?:recent |last )?goals|my goals|remembered goals|recent goals|what did i ask you to do|what did i ask for|what have i asked you to do|what have i asked for)$/.test(t)) return { type: "memory-goals" };
    if (/^(?:my projects|recent projects|remembered projects|what projects do you remember|what were my (?:recent )?projects)$/.test(t)) return { type: "memory-projects" };
    if (/^(?:what do you remember|what have you remembered|show me your memory|what do you remember about me)$/.test(t)) return { type: "memory-all" };
    if (/^(?:what|which) model(?: are you using| is this| is (?:this|the) session using)?$/.test(t) || t === "what are you running on") return { type: "model" };
    if (/^(?:list|show|what)\s+(?:the\s+|are(?: the| our| my)?\s+)?(?:available\s+)?models(?:\s+are available)?$/.test(t) || t === "models") return { type: "list-models" };
    let m = s.match(/^(?:please\s+)?(?:switch|change|set|use)\s+(?:the\s+)?model\s+(?:to\s+)?(.+)$/i);
    if (m && m[1].trim()) return { type: "set-model", query: cleanInstruction(m[1]) };
    m = s.match(/^(?:switch|change|go|move)\s+to\s+(?:the\s+)?model\s+(.+)$/i);
    if (m) return { type: "set-model", query: cleanInstruction(m[1]) };
    m = s.match(/^(?:use|switch to|change to|run on)\s+(?:the\s+)?(.+?)\s+model$/i);
    if (m) return { type: "set-model", query: cleanInstruction(m[1]) };
    m = s.match(/^model\s*[:,]?\s*(.+)$/i);
    if (m) return { type: "set-model", query: cleanInstruction(m[1]) };
    if (/^(?:what|which) (?:agent|mode)(?: am i in| is this| are you using| are we in| is active)?$/.test(t) || t === "current mode" || t === "current agent") return { type: "agent-info" };
    m = s.match(/^(?:switch to |use |enable |change to |go to |set (?:the )?(?:agent|mode) to |switch (?:the )?(?:agent|mode) to )?(plan|build|general|explore)(?: mode| agent)?$/i);
    if (m) return { type: "set-agent", name: m[1].toLowerCase() };
    m = s.match(/^(?:switch|change|set|use)\s+(?:the\s+)?(?:agent|mode)\s+(?:to\s+)?([a-zA-Z][\w-]*)$/i);
    if (m) return { type: "set-agent", name: m[1].toLowerCase() };
    if (/^(?:switch|next|change)(?: the| my)? voice$/.test(t) || t === "next voice") return { type: "voice-next" };
    let mm = t.match(/^(?:switch to |use |go |set (?:the )?)?(auto|automatic|manual)(?: mode| replies)?$/);
    if (mm && !/^(?:switch to|use|go to)\s+(?:auto|manual)\s+(?:model|agent)$/.test(t)) return { type: "set-mode", mode: /manual/.test(mm[1]) ? "manual" : "auto" };
    if (/^(?:list|show|what are(?: my)?)(?: the)? sessions|^(?:my )?sessions|recent sessions$/.test(t)) return { type: "list-sessions" };
    m = s.match(/^(?:create|start|make|new)\s+(?:a\s+)?(?:new\s+)?project\b(.*)$/i);
    if (m) {
      const parsed = parseProjectRest(m[1] || "");
      return { type: "new-project", path: parsed.path, title: parsed.title };
    }
    m = s.match(/^(?:start|create|make|open|begin)\s+(?:a\s+)?(?:new|another)\s+(?:session|chat|conversation)(?:\s+(?:called|named|titled)\s+(.+))?$/i);
    if (m) return { type: "new-session", title: cleanInstruction(m[1] || "") };
    m = s.match(/^new\s+(?:session|chat|conversation)(?:\s+(?:called|named|titled)\s+(.+))?$/i);
    if (m) return { type: "new-session", title: cleanInstruction(m[1] || "") };
    m = s.match(/^(?:switch to|open|go to|load)\s+(?:the\s+)?(.+?)\s+(?:session|project)$/i);
    if (m && !/^(?:lazy|new)$/i.test(m[1].trim())) return { type: "switch-session", query: cleanInstruction(m[1]) };
    m = s.match(/^(?:switch to|open|go to|load)\s+(?:the\s+)?(?:session|project)\s+(.+)$/i);
    if (m) return { type: "switch-session", query: cleanInstruction(m[1]) };
    m = s.match(/^(?:switch|change)\s+(?:the\s+)?session\s+(?:to\s+)?(.+)$/i);
    if (m) return { type: "switch-session", query: cleanInstruction(m[1]) };
    if (/^(?:browse|explore|open folder|list files?|show(?: me)?(?: the)? files?|ls|dir)(?:\s+.*)?$/i.test(s)) {
      m = s.match(/^(?:browse|explore|open folder|list files?|show(?: me)?(?: the)? files?|ls|dir)(?:\s+(.+))?$/i);
      let q = m ? m[1] || "" : "";
      q = q.replace(/\s+(?:folder|directory|dir)$/i, "").trim();
      return { type: "fs-list", query: cleanInstruction(q) };
    }
    m = s.match(/^(?:find|search(?: for)?|locate)\s+(?:a\s+)?files?\s+(?:named\s+|called\s+|matching\s+|for\s+)?(.+)$/i);
    if (m) return { type: "fs-search", query: stripSearchTail(m[1]) };
    m = s.match(/^(?:find|search(?: for)?|locate)\s+(?:named|called|matching)\s+(.+)$/i);
    if (m) return { type: "fs-search", query: stripSearchTail(m[1]) };
    m = s.match(/^(?:find|search(?: for)?|locate)\s+(.+?)\s+files?(?:\s+in\s+.*)?$/i);
    if (m) return { type: "fs-search", query: stripSearchTail(m[1]) };
    m = t.match(/^(?:attach|add|include|reference)\s+(?:file\s+|number\s+|#)?(\d+|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s+(?:from|of|in)\s+(?:that|the list))?$/);
    if (m) return { type: "attach-pick", n: m[1] };
    m = s.match(/^(?:attach|reference)\s+(?:the\s+)?(?:file\s+|folder\s+)?(.+?)(?:\s+(?:to|into|as)\s+(?:the\s+)?(?:prompt|context|chat|composer))?$/i);
    if (m) return { type: "attach-file", query: cleanInstruction(m[1]) };
    m = s.match(/^(?:include|add)\s+(?:the\s+)?(?:file|folder)\s+(.+?)(?:\s+(?:to|into|as)\s+(?:the\s+)?(?:prompt|context|chat|composer))?$/i);
    if (m) return { type: "attach-file", query: cleanInstruction(m[1]) };
    m = s.match(/^(?:include|add|attach)\s+(\S*[\\/]\S*|\S+\.\w{1,8})(?:\s+to\s+(?:the\s+)?(?:prompt|context|chat))?$/i);
    if (m) return { type: "attach-file", query: cleanInstruction(m[1]) };
    if (/^(?:read (?:it|that|this|the (?:full |whole )?(?:reply|answer|response)|the last (?:reply|answer|response))|read (?:it|that) again|repeat (?:it|that|the (?:last )?(?:reply|answer))|tell me (?:the )?details|give me (?:the )?details|full reply|full details|more details|the whole (?:reply|answer)|what did (?:it|the agent) say)$/.test(t)) return { type: "details" };
    m = t.match(/^(?:what|tell me what) (?:did |does )?(?:the agent|it|the model|the assistant) (?:say|said) about (.+)$/);
    if (m) return { type: "details", query: m[1] };
    if (/^(?:what is the agent doing|what's the agent doing|whats the agent doing|is the agent (?:done|finished|still working|busy)|is it (?:done|finished|still working)|what are you (?:working on|doing)|how's the agent doing)$/.test(t)) return { type: "session", query: "" };
    if (isSessionQuery(t)) return { type: "session", query: sessionQueryFrom(t) };
    if (/^(?:status|progress|update|summary|summarize|recap|what's going on|whats going on|what is going on|what's happening|whats happening|what happened|where are we|how's it going|how is it going|how much is (?:it |this |that )?(?:done|completed|complete)|how much (?:is )?(?:done|completed))$/.test(t)) return { type: "session", query: "" };
    if (/^(?:set (?:a |the )?goal|new goal|goal|make a plan|new task|task|brief (?:the agent)?|give (?:the agent )?a task)$/.test(t)) return { type: "clarify-task", goal: /\bgoal\b/.test(t) };
    const tellRe = /^(?:tell|ask|have|make)\s+(?:the\s+)?(?:agent|opencode|open code)\s+(?:to\s+)?(.+)$/i;
    const goalRe = /^(?:please\s+)?(?:set\s+(?:a\s+|the\s+)?goal(?:\s+(?:to|for|of))?|make\s+it\s+(?:a\s+)?goal\s+to|goal\s*[:,]?|set\s+(?:a\s+)?target\s+to)\s+(.+)$/i;
    m = t.match(tellRe);
    if (m) {
      const mo = s.match(tellRe);
      return { type: "agent", instruction: cleanInstruction(mo ? mo[1] : m[1]) || cleanInstruction(s), goal: false };
    }
    m = t.match(goalRe);
    if (m) {
      const mo = s.match(goalRe);
      return { type: "agent", instruction: cleanInstruction(mo ? mo[1] : m[1]), goal: true };
    }
    return { type: "agent", instruction: cleanInstruction(s) || original, goal: false };
  }

  function helpText() {
    return "At your service. I'm Lazy. Ask about a session — for example, look into the AnyOS project and tell me what's going on — or tell me what the agent should do. I can switch models and agent modes, attach files, browse folders, find files, open, switch and create sessions or projects, list and manage the queue, and read a reply in full. I never interrupt the agent unless you confirm it first. In Lazy mode, say Lazy, stop to hang up.";
  }

  function composeAgentPrompt(instruction, opts) {
    const goal = !!(opts && opts.goal);
    let clean = cleanInstruction(instruction) || "Continue";
    if (goal) clean = clean.replace(/^(?:please\s+)?(?:set\s+(?:a\s+|the\s+)?goal(?:\s+(?:to|for|of))?|make\s+it\s+(?:a\s+)?goal\s+to|goal\s*[:,]?)\s+/i, "").trim() || clean;
    const title = gTitle(clean);
    const lines = [
      "Lazy voice " + (goal ? "goal" : "request") + " — " + title,
      "",
      goal ? "Goal: " + clean : "Request: " + clean,
      "",
      goal
        ? "Treat this as the goal for the work. Plan it, carry it out end to end in this session, and verify the result."
        : "Carry this out in this session. If it is a larger piece of work, break it into steps and complete as much as you can. Verify what you change.",
      "",
      "Reply to the user normally, then finish your final reply with one plain-text line exactly like this (no markdown, 1 to 2 short sentences, at most 35 words):",
      "Summary for Lazy: <what you did and the result>",
    ];
    return { title: title, text: lines.join("\n") };
  }

  async function sendQueuedPrompt(sessionId, promptText) {
    if (!sessionId) return { ok: false, error: "No session is open." };
    if (!Server || typeof Server.RequestAsync !== "function") return { ok: false, error: "OpenCode's server API isn't available here." };
    const enc = encodeURIComponent(String(sessionId));
    const paths = ["/api/session/" + enc + "/prompt", "/session/" + enc + "/prompt"];
    let lastErr = "The agent didn't accept the prompt.";
    for (let i = 0; i < paths.length; i++) {
      try {
        const res = await Server.RequestAsync("POST", paths[i], { text: promptText, delivery: "queue" });
        if (res && res.ok === true) return { ok: true };
        if (res && (res.status === 404 || res.status === 405) && i === 0) continue;
        lastErr = (res && (res.error || (res.text && String(res.text).slice(0, 140)))) || "HTTP " + (res && res.status ? res.status : "?");
        break;
      } catch (e) {
        lastErr = String((e && e.message) || e);
      }
    }
    return { ok: false, error: lastErr };
  }

  async function routeUtterance(raw, ctx0) {
    const ctx = ctx0 || {};
    const original = String(raw == null ? "" : raw).trim();
    const t = normalizeUtterance(original);
    const stripped = stripWake(original);
    const pd = pendingDialogActive() ? state.pendingDialog : null;
    if (pd) {
      const confirmKind = pd.kind === "confirm-agent-stop" || pd.kind === "confirm-queue-remove";
      const wholeNo = WHOLE_NO_RE.test(t);
      const cancelNow = confirmKind ? confirmNo(t) || t === "" : wholeNo;
      if (cancelNow) {
        state.pendingDialog = null;
        refresh();
        return { speech: "Okay — I won't do that.", kind: "local" };
      }
      if (pd.kind === "confirm-agent-stop") {
        if (confirmYes(t)) {
          state.pendingDialog = null;
          refresh();
          return await doStopAgent(pd.sessionId, pd.title);
        }
        state.pendingDialog = null;
        refresh();
      } else if (pd.kind === "confirm-queue-remove") {
        if (confirmYes(t)) {
          state.pendingDialog = null;
          refresh();
          return await doRemoveQueuedItem(pd);
        }
        state.pendingDialog = null;
        refresh();
      } else if (pd.kind === "clarify-agent") {
        state.pendingDialog = null;
        refresh();
        if (t.length >= 2) return await fulfillUtterance({ type: "agent", instruction: cleanInstruction(stripped), goal: !!pd.goal }, original, ctx);
        return { speech: "Okay. What should the agent do?", kind: "local" };
      } else if (pd.kind === "clarify-project") {
        state.pendingDialog = null;
        refresh();
        return await fulfillUtterance({ type: "new-project", path: cleanInstruction(stripped), title: pd.title || "" }, original, ctx);
      }
    }
    const cls = classifyUtterance(original);
    return await fulfillUtterance(cls, original, ctx);
  }

  async function fulfillUtterance(cls, rawText, ctx0) {
    const c = cls || { type: "agent", instruction: String(rawText || "") };
    const ctx = ctx0 || {};
    const sid = ctx.sessionId || routedSessionId();
    if (c.type === "greet") {
      const lines = ["At your service.", "Yes? I'm listening.", "Lazy here — what do you need?"];
      const line = lines[state.greetCount++ % lines.length];
      return { speech: line, kind: "local" };
    }
    if (c.type === "help") return { speech: helpText(), kind: "local" };
    if (c.type === "nothing-pending") return { speech: "There's nothing waiting for confirmation right now.", kind: "local" };
    if (c.type === "help-cancel") return { speech: "Cancel what? Say 'cancel the agent' to interrupt the running task, or 'remove the last queued task' to drop one from the queue. I'll ask you to confirm first.", kind: "local" };
    if (c.type === "model") {
      const s = sessionById(sid);
      let mm = s && (s.modelId || s.model);
      if (mm && typeof mm === "object") mm = mm.name || mm.modelId || "";
      const cur = currentModelInfo();
      if (!mm && cur) mm = cur.name;
      if (!mm) mm = modelName();
      const agent = s && s.agent ? " with the " + s.agent + " agent" : "";
      return { speech: "This session is using " + (mm || "the current model") + agent + ".", kind: "local" };
    }
    if (c.type === "list-models") {
      const list = modelCatalog();
      if (!list.length) return { speech: "I can't see the model catalog from here.", kind: "local" };
      const seen = {};
      const names = [];
      for (const item of list) {
        const n = modelLabelOf(item);
        if (n && !seen[n]) {
          seen[n] = 1;
          names.push(n);
        }
      }
      return { speech: "I can see " + list.length + " models, including " + joinNames(names.slice(0, 5)) + ". Say switch to model and the name to change.", kind: "local" };
    }
    if (c.type === "set-model") return await fulfillSetModel(c.query || "");
    if (c.type === "agent-info") {
      const a = currentAgent();
      return { speech: a ? "You're in " + a.charAt(0).toUpperCase() + a.slice(1) + " mode." : "I can't tell which agent mode is active.", kind: "local" };
    }
    if (c.type === "set-agent") return await fulfillSetAgent(c.name || "");
    if (c.type === "open-panel") {
      try {
        if (Layout && typeof Layout.OpenPanel === "function") Layout.OpenPanel("lazy");
        else return { speech: "Panels aren't available in this window.", kind: "local" };
      } catch (e) {}
      return { speech: "Opening the Lazy panel.", kind: "local" };
    }
    if (c.type === "close-panel") {
      try {
        if (Layout && typeof Layout.ClosePanel === "function") Layout.ClosePanel("lazy");
        else return { speech: "I can't close panels in this window.", kind: "local" };
      } catch (e) {}
      return { speech: "Closed the Lazy panel.", kind: "local" };
    }
    if (c.type === "memory-goals") {
      const goals = state.memory.goals || [];
      if (!goals.length) return { speech: "I haven't remembered any goals yet. Give me one and I'll queue it for the agent.", kind: "local" };
      const labels = goals.slice(0, 3).map(function (g, i) {
        return i + 1 + ", " + gTruncate(g.title || g.text, 90);
      });
      return { speech: "Recently you asked for: " + labels.join("; ") + ".", kind: "local" };
    }
    if (c.type === "memory-projects") {
      const projects = state.memory.projects || [];
      if (!projects.length) return { speech: "I haven't remembered any projects yet. Create one or switch sessions and I'll keep it.", kind: "local" };
      const labels = projects.slice(0, 4).map(function (p, i) {
        return i + 1 + ", " + (p.title || basenameOf(p.directory)) + " in " + p.directory;
      });
      return { speech: "Projects I remember: " + labels.join("; ") + ".", kind: "local" };
    }
    if (c.type === "memory-all") {
      const bits = [];
      if (state.memory.preferredVoice !== null && state.memory.preferredVoice !== undefined) bits.push("your preferred voice is " + voiceShort(state.memory.preferredVoice));
      if ((state.memory.goals || []).length) bits.push((state.memory.goals || []).length + " remembered goal" + (state.memory.goals.length === 1 ? "" : "s"));
      if ((state.memory.projects || []).length) bits.push((state.memory.projects || []).length + " remembered project" + (state.memory.projects.length === 1 ? "" : "s"));
      return { speech: bits.length ? "I remember: " + joinNames(bits) + "." : "I haven't remembered anything yet.", kind: "local" };
    }
    if (c.type === "voice-next") {
      await cycleVoiceFor(sid);
      return { speech: "Voice for this session is now " + voiceLabelFor(sid) + ". I'll remember that as your preferred voice.", kind: "local" };
    }
    if (c.type === "set-mode") {
      const r = await postConfig({ speakMode: c.mode === "manual" ? "manual" : "auto" });
      if (!r.ok) return { speech: "I couldn't change the reply mode: " + (r.error || "the daemon isn't reachable") + ".", kind: "local" };
      return { speech: c.mode === "manual" ? "Reply mode is manual. Finished replies get a Play button; calls still speak." : "Reply mode is automatic. Finished replies are summarized aloud.", kind: "local" };
    }
    if (c.type === "queue-list") return await fulfillQueueList();
    if (c.type === "queue-remove") return await fulfillQueueRemove();
    if (c.type === "agent-stop") {
      const s = sessionById(sid);
      await setDialog({ kind: "confirm-agent-stop", at: now(), sessionId: sid, title: (s && s.title) || "" });
      return { speech: "That will interrupt the agent's current run" + (s && s.title ? " in " + s.title : "") + ". Say \"confirm cancel\" to stop it, or \"no\" to leave it working.", kind: "confirm" };
    }
    if (c.type === "list-sessions") {
      const all = listSessions().slice().sort(byUpdatedDesc).slice(0, 6);
      if (!all.length) return { speech: "I don't see any sessions.", kind: "local" };
      const labels = all.map(function (s, i) {
        return i + 1 + ", " + (s.title || s.id);
      });
      return { speech: "Recent sessions: " + labels.join("; ") + ".", kind: "local" };
    }
    if (c.type === "switch-session") {
      const q = c.query || "";
      let match = findSessionForQuery(q);
      if (q) {
        const extra = await serverSessions();
        if (extra.length) {
          const merged = findSessionForQuery(q, extra);
          if (merged.session && (!match.session || sessionScore(q, merged.session) > sessionScore(q, match.session))) match = merged;
        }
      }
      if (!match.session) {
        const names = (match.others || []).slice(0, 4).map(function (s) { return s.title || s.id; });
        return { speech: "I couldn't find a session matching " + (q || "that") + "." + (names.length ? " Recent sessions are " + joinNames(names) + "." : ""), kind: "local" };
      }
      const target = match.session;
      const res = await switchToSession(target, true);
      if (!res.ok) return { speech: "I couldn't switch sessions: " + res.error, kind: "local" };
      let speech = res.already ? "You're already in " + (target.title || target.id) + "." : "Switched to " + (target.title || target.id) + ".";
      if (res.lazyRestarted) speech += " Lazy mode is listening there.";
      return { speech: speech, kind: "switched", sessionId: String(target.id), lazyRestarted: !!res.lazyRestarted };
    }
    if (c.type === "new-session") return await fulfillNewSession(c.title || "");
    if (c.type === "new-project") return await fulfillNewProject(c);
    if (c.type === "fs-list") return await fulfillBrowse(c.query || "", ctx);
    if (c.type === "fs-search") return await fulfillFindFiles(c.query || "", ctx);
    if (c.type === "attach-file") return await fulfillAttachFile(c.query || "", ctx);
    if (c.type === "attach-pick") return await fulfillAttachPick(c.n || "");
    if (c.type === "details") {
      const full = await latestAssistantText(sid);
      if (!full) return { speech: "I don't have a reply from the agent yet.", kind: "local" };
      const spoken = gFullForSpeech(full);
      if (!c.query) return { speech: spoken || "I don't have a reply from the agent yet.", kind: "local" };
      const q = String(c.query).replace(/[^a-z0-9\s]/gi, " ").trim();
      const toks = q.toLowerCase().split(/\s+/).filter(function (w) { return w.length > 2; });
      const sentences = spoken.split(/(?<=[.!?])\s+/);
      const hits = sentences.filter(function (s) {
        const low = s.toLowerCase();
        return toks.some(function (tok) { return low.indexOf(tok) >= 0; });
      });
      if (hits.length) return { speech: "The agent said: " + gTruncate(hits.slice(0, 2).join(" "), 380), kind: "local" };
      return { speech: "I couldn't find " + q + " in the last reply. Say read the full reply to hear all of it.", kind: "local" };
    }
    if (c.type === "session") {
      let match = findSessionForQuery(c.query || "");
      if (c.query) {
        const extra = await serverSessions();
        if (extra.length) {
          const merged = findSessionForQuery(c.query, extra);
          if (merged.session && (!match.session || sessionScore(c.query, merged.session) > sessionScore(c.query, match.session))) match = merged;
        }
      }
      if (!match.session) {
        const names = match.others.map(function (s) { return s.title || s.id; }).filter(Boolean);
        if (names.length) return { speech: "I couldn't find a session matching " + (match.query || "that") + ". Recent sessions are " + joinNames(names) + ".", kind: "local" };
        return { speech: "I couldn't find a session matching " + (match.query || "that") + ", and no sessions are loaded here.", kind: "local" };
      }
      const desc = await describeSession(match.session);
      return { speech: desc, kind: "local" };
    }
    if (c.type === "clarify-task") {
      await setDialog({ kind: "clarify-agent", at: now(), goal: !!c.goal });
      return { speech: c.goal ? "What should the goal be?" : "What should the agent do? Give me a few words.", kind: "confirm" };
    }
    if (c.type === "end") return { speech: "Okay.", kind: "end" };
    // Default: write a proper prompt for the agent and queue it. Never steer or interrupt.
    if (!c.goal && isVagueInstruction(normalizeUtterance(c.instruction || ""))) {
      await setDialog({ kind: "clarify-agent", at: now(), goal: false });
      return { speech: "I can help with that — what exactly should the agent do?", kind: "confirm" };
    }
    const prompt = composeAgentPrompt(c.instruction, { goal: !!c.goal });
    const sent = await sendQueuedPrompt(sid, prompt.text);
    if (!sent.ok) return { speech: "I couldn't send that to the agent: " + sent.error, kind: "local", failed: true };
    rememberGoal(prompt.text, prompt.title, sid);
    return { speech: (c.goal ? "Goal queued for the agent. " : "Queued for the agent. ") + "I'll summarize when it's done.", kind: "agent", title: prompt.title, promptText: prompt.text, sessionId: sid };
  }

  // ---------- call state machine (Lazy mode: always listening, never interrupts the agent) ----------
  function newCall(sessionId, directory) {
    return {
      sessionId: sessionId || null,
      directory: directory || "",
      phase: "listening", // listening | handling | speaking
      startedAt: now(),
      phaseAt: now(),
      draftText: "",
      heard: false,
      pendingText: "",
      dictationOn: false, // true while microphone capture is active
      captureHandle: null,
      captureRecording: false,
      captureGen: 0,
      captureStartedAt: 0,
      level: 0,
      lastVoiceAt: 0,
      speechStartAt: 0,
      finishing: false,
      agentBusy: false,
      lastUserText: "",
      lastReply: "",
      lastAgentText: "",
      lastQueued: "",
      speechKind: "lazy",
      speechSeen: false,
      speechAt: 0,
      speechDoneAt: 0,
    };
  }

  function setCallPhase(call, phase) {
    call.phase = phase;
    call.phaseAt = now();
    refresh();
  }

  // ---------- microphone capture (OpenCode Audio service + local Hex via daemon /stt) ----------
  // Package plugins may not call the host's prompt.dictate command, so Lazy uses the public,
  // supervised microphone capture API (capability "microphone") and transcribes each utterance
  // locally through the daemon's /stt endpoint (Hex CLI). The composer draft is never touched.
  const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  function encodeBase64(u8) {
    let out = "";
    const len = u8.length;
    for (let i = 0; i < len; i += 3) {
      const b0 = u8[i];
      const b1 = i + 1 < len ? u8[i + 1] : 0;
      const b2 = i + 2 < len ? u8[i + 2] : 0;
      out += B64_CHARS.charAt(b0 >> 2);
      out += B64_CHARS.charAt(((b0 & 3) << 4) | (b1 >> 4));
      out += i + 1 < len ? B64_CHARS.charAt(((b1 & 15) << 2) | (b2 >> 6)) : "=";
      out += i + 2 < len ? B64_CHARS.charAt(b2 & 63) : "=";
    }
    return out;
  }
  function toBytes(x) {
    if (!x) return null;
    if (x instanceof Uint8Array) return x;
    try {
      if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView && ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset || 0, x.byteLength || x.length || 0);
      if (Array.isArray(x)) return Uint8Array.from(x);
      if (typeof x.length === "number") {
        const a = new Uint8Array(x.length);
        for (let i = 0; i < x.length; i++) a[i] = Number(x[i]) & 255;
        return a;
      }
    } catch (e) {}
    return null;
  }
  function captureAvailable() {
    return !!(Audio && typeof Audio.StartCaptureAsync === "function");
  }
  async function startCapture(call) {
    if (!call || state.call !== call) return false;
    if (!captureAvailable()) return false;
    call.captureGen = (call.captureGen || 0) + 1;
    const gen = call.captureGen;
    let handle = null;
    try {
      handle = await Audio.StartCaptureAsync({ format: "wav", channels: 1, sampleRate: 16000, maxSeconds: 30 });
    } catch (e) {
      handle = null;
    }
    if (!handle) return false;
    if (state.call !== call || call.captureGen !== gen || call.phase !== "listening") {
      try {
        handle.Cancel();
      } catch (e) {}
      return false;
    }
    call.captureHandle = handle;
    call.captureRecording = true;
    call.dictationOn = true;
    call.captureStartedAt = now();
    call.lastVoiceAt = 0;
    call.speechStartAt = 0;
    call.level = 0;
    try {
      if (handle.Level && typeof handle.Level.Connect === "function") {
        handle.Level.Connect(function (level) {
          onCaptureLevel(call, gen, level);
        });
      }
    } catch (e) {}
    refresh();
    return true;
  }
  function onCaptureLevel(call, gen, rawLevel) {
    if (!call || state.call !== call || call.captureGen !== gen || !call.captureRecording || call.phase !== "listening") return;
    const lvl = Number(rawLevel) || 0;
    call.level = lvl;
    if (lvl >= VOICE_LEVEL_MIN) {
      call.lastVoiceAt = now();
      if (!call.heard) {
        call.heard = true;
        call.speechStartAt = call.lastVoiceAt;
        refresh();
      }
    }
  }
  async function endCapture(call, discard) {
    if (!call) return null;
    const handle = call.captureHandle;
    call.captureHandle = null;
    call.captureRecording = false;
    call.dictationOn = false;
    call.captureGen = (call.captureGen || 0) + 1;
    call.level = 0;
    if (!handle) return null;
    if (discard) {
      try {
        handle.Cancel();
      } catch (e) {}
      return null;
    }
    try {
      const bytes = await handle.StopAsync();
      return toBytes(bytes);
    } catch (e) {
      return null;
    }
  }
  async function transcribeAudio(bytes) {
    if (!bytes || !bytes.length) return { ok: true, text: "" };
    const r = await callDaemon("/stt", "POST", { audioBase64: encodeBase64(bytes), format: "wav" }, 45);
    if (r.ok && r.data && r.data.ok) return { ok: true, text: String(r.data.text || "").trim() };
    return { ok: false, text: "", error: (r.data && r.data.error) || r.error || "transcription failed" };
  }

  function armListening(call) {
    call.phase = "listening";
    call.phaseAt = now();
    call.draftText = "";
    call.heard = false;
    call.level = 0;
    call.lastVoiceAt = 0;
    call.speechStartAt = 0;
    call.finishing = false;
    call.pendingText = "";
    call.speechSeen = false;
    call.speechDoneAt = 0;
    refresh();
  }

  function pauseDictation(call) {
    if (!call) return;
    const handle = call.captureHandle;
    call.captureHandle = null;
    call.captureRecording = false;
    call.dictationOn = false;
    call.captureGen = (call.captureGen || 0) + 1;
    call.level = 0;
    if (handle) {
      try {
        handle.Cancel();
      } catch (e) {}
    }
  }

  async function resumeCaptureOrEnd(call) {
    if (!call || state.call !== call) return;
    const ok = await startCapture(call);
    if (ok || state.call !== call) return;
    warn("Listening stopped", "Lazy couldn't restart the microphone, so Lazy mode ended. The agent keeps working.");
    state.call = null;
    refresh();
    await setCallState(call.sessionId, false);
  }

  async function startCall(props) {
    if (state.call) return;
    let sessionId = props && props.sessionId ? String(props.sessionId) : null;
    if (!sessionId) {
      try {
        const routed = Sessions && typeof Sessions.Routed === "function" ? Sessions.Routed() : null;
        if (routed && routed.id) sessionId = String(routed.id);
      } catch (e) {}
    }
    const directory = props && props.directory ? String(props.directory) : "";
    if (!captureAvailable()) {
      warn("Voice call can't start", "Microphone capture isn't available in this OpenCode window. Update OpenCode Desktop and enable the Lazy plugin's microphone permission.");
      return;
    }
    // Only stop this session's own speech — other sessions keep playing undisturbed.
    if (sessionId) {
      const sp = speechFor(sessionId);
      if (sp.speakingHere || sp.queuedHere) await stopSpeakingFor(sessionId, true);
    }
    const next = newCall(sessionId, directory);
    state.call = next;
    next.agentBusy = sessionBusy(sessionId);
    armListening(next);
    const ok = await startCapture(next);
    if (!ok) {
      if (state.call === next) state.call = null;
      refresh();
      warn("Voice call can't start", "Lazy couldn't start the microphone. Check that a microphone is connected and that Windows microphone access is allowed for OpenCode.");
      return;
    }
    await setCallState(sessionId, true);
    await applyPreferredVoice(sessionId);
    await refreshHealth();
    refresh();
    void chime("start");
    say("Lazy is listening", "Ask about a session, switch models or modes, attach files, or give the agent an instruction. Say “Lazy, stop” to hang up.");
    announce("Lazy is listening.");
  }

  async function endCall(reason, quiet) {
    const call = state.call;
    if (!call) return;
    state.call = null;
    refresh();
    // Stop microphone capture and discard any half-heard audio. The composer draft was never touched.
    await endCapture(call, true);
    // Stop only this session's Lazy speech. Never call prompt.stop: the agent keeps working.
    try {
      await callDaemon("/stop", "POST", call.sessionId ? { sessionID: call.sessionId, reason: "call-ended" } : { reason: "call-ended" });
    } catch (e) {}
    if (call.sessionId) {
      try {
        await callDaemon("/call", "POST", { sessionID: call.sessionId, active: false });
      } catch (e) {}
    }
    state.healthSig = "";
    await refreshHealth();
    void chime("end");
    if (!quiet) {
      if (reason === "switched-session") say("Call ended", "You switched sessions, so Lazy hung up. The transcript stays in the first session and the agent keeps working.");
      else if (reason === "no-speech") say("Call ended", "Nothing was heard for a while, so Lazy hung up.");
      else if (reason === "voice-stop") say("Call ended", "Lazy stopped because you asked. The agent keeps working.");
      else say("Call ended", "The agent keeps working — Lazy only stopped listening.");
    }
    announce("Call ended.");
    refresh();
  }

  async function speakForCall(call, text, kind) {
    call.speechKind = kind || "lazy";
    call.speechSeen = false;
    call.speechAt = now();
    call.speechDoneAt = 0;
    setCallPhase(call, "speaking");
    if (!text || !state.health) return false;
    const r = await callDaemon("/speak", "POST", {
      text: text,
      sessionID: call.sessionId,
      source: kind === "summary" ? "agent-summary" : "assistant",
      mode: "session",
      force: true,
    });
    if (!r.ok) return false;
    state.healthSig = "";
    await refreshHealth();
    const sp = speechFor(call.sessionId);
    if (sp.speakingHere || sp.queuedHere) {
      call.speechSeen = true;
      refresh();
    }
    return call.speechSeen;
  }

  function pauseListeningForAgent(call, kind) {
    if (!call || call.phase !== "listening") return false;
    // Discard whatever was half-heard so Lazy's own speech/agent summary is never transcribed.
    pauseDictation(call);
    call.draftText = "";
    call.heard = false;
    call.pendingText = "";
    call.speechKind = kind || "summary";
    call.speechSeen = false;
    call.speechAt = now();
    call.speechDoneAt = 0;
    setCallPhase(call, "speaking");
    void chime("notify");
    return true;
  }

  function resumeListening(call) {
    if (state.call !== call || call.phase === "listening" || call.phase === "handling") return;
    armListening(call);
    task.spawn(function () {
      return resumeCaptureOrEnd(call);
    });
  }

  async function resumeAfterEmpty(call) {
    if (!call || state.call !== call) return;
    armListening(call);
    await resumeCaptureOrEnd(call);
  }

  async function finishUtterance(source, overrideText) {
    const call = state.call;
    if (!call || call.phase !== "listening" || call.finishing) return;
    const hasOverride = typeof overrideText === "string";
    let transcript = hasOverride ? String(overrideText || "").trim() : "";
    call.finishing = true;
    call.phase = "handling";
    call.phaseAt = now();
    refresh();
    if (!hasOverride) {
      // Stop the microphone capture, send the WAV to the local daemon (Hex CLI), and use its text.
      const audio = await endCapture(call, false);
      if (state.call !== call) return;
      if (!audio || !audio.length) {
        call.finishing = false;
        await resumeAfterEmpty(call);
        return;
      }
      const stt = await transcribeAudio(audio);
      if (state.call !== call) return;
      call.finishing = false;
      if (!stt.ok) {
        warn("Dictation stopped", "Lazy couldn't transcribe your speech (" + (stt.error || "Hex unavailable") + "). Resuming listening.");
        await resumeAfterEmpty(call);
        return;
      }
      transcript = stt.text;
    }
    call.finishing = false;
    call.draftText = "";
    call.heard = false;
    call.pendingText = "";
    if (!transcript) {
      say("Nothing heard yet", "Lazy didn't catch any words - still listening.");
      await resumeAfterEmpty(call);
      return;
    }
    call.lastUserText = transcript;
    call.lastReply = "";
    call.lastQueued = "";
    refresh();
    const cls = pendingDialogActive() ? null : classifyUtterance(transcript);
    if (cls && cls.type === "end") {
      await endCall("voice-stop");
      return;
    }
    if (cls && cls.type === "session" && cls.query) {
      const match = findSessionForQuery(cls.query);
      if (match.session) call.lastSessionId = String(match.session.id);
    }
    const res = await routeUtterance(transcript, { sessionId: call.sessionId, source: "voice" });
    if (state.call !== call) {
      // The request switched session (or created one). Speak the response in the new Lazy mode.
      pushLog("user", transcript);
      pushLog("lazy", res.speech);
      const nc = state.call;
      if (nc && res.speech) {
        pauseDictation(nc);
        const spoke2 = await speakForCall(nc, res.speech, "lazy");
        if (!spoke2) {
          await task.wait(0.2);
          if (state.call === nc && nc.phase === "speaking" && !nc.speechSeen) resumeListening(nc);
        }
      }
      return;
    }
    pushLog("user", transcript);
    pushLog("lazy", res.speech);
    call.lastReply = res.speech;
    if (res.kind === "agent") {
      call.lastQueued = res.title || "";
      call.agentBusy = true;
    }
    refresh();
    const spoke = await speakForCall(call, res.speech, "lazy");
    if (!spoke) {
      await task.wait(0.2);
      if (state.call === call && call.phase === "speaking" && !call.speechSeen) resumeListening(call);
    }
  }

  async function interruptSpeaking() {
    const call = state.call;
    if (!call || call.phase !== "speaking") return;
    // Stop only Lazy's own speech; the agent is never interrupted.
    try {
      await callDaemon("/stop", "POST", call.sessionId ? { sessionID: call.sessionId, reason: "barge-in" } : { reason: "barge-in" });
    } catch (e) {}
    state.healthSig = "";
    await refreshHealth();
    call.speechSeen = false;
    call.speechDoneAt = 0;
    resumeListening(call);
    say("Go ahead", "Lazy stopped — the agent keeps working.");
    announce("Lazy is listening.");
  }

  // ---------- host signals ----------
  // Lazy no longer reads or writes the composer while listening; the user's draft stays theirs.
  function onTextChanged() {}

  function onServerEvent(ev) {
    if (!ev) return;
    const data = ev.data || {};
    const type = String(ev.type || "");
    const sid = data.sessionID || data.sessionId || null;
    // Cache every finished assistant text part for Play buttons and Lazy's summaries.
    if (type === "session.text.ended" && sid && data.assistantMessageID && typeof data.text === "string") {
      if (rememberMessageText(String(sid), String(data.assistantMessageID), data.text, data.ordinal ?? 0)) refresh();
    }
    const call = state.call;
    if (!call) return;
    if (call.sessionId && sid && String(sid) !== call.sessionId) return;
    if (type === "session.execution.started") {
      call.agentBusy = true;
      refresh();
      return;
    }
    if (type === "session.text.delta") {
      if (call.phase === "listening" && call.draftText.trim()) refresh();
      return;
    }
    if (type === "session.text.ended") {
      if (typeof data.text === "string" && data.text.trim()) {
        const part = data.text.trim();
        call.lastAgentText = call.lastAgentText && call.lastAgentText.indexOf(part) < 0 ? call.lastAgentText + "\n\n" + part : part;
        call.lastReply = call.lastAgentText;
        refresh();
      }
      return;
    }
    if (type === "session.execution.succeeded" || type === "session.execution.failed") {
      call.agentBusy = false;
      // The server half is about to speak one short summary. Pause listening first so the
      // microphone never transcribes Lazy's own voice.
      if (call.phase === "listening") pauseListeningForAgent(call, "summary");
      else refresh();
      return;
    }
    if (type === "session.execution.interrupted") {
      call.agentBusy = false;
      refresh();
    }
  }

  // ---------- per-frame logic ----------
  async function poll() {
    const call = state.call;
    if (!call) return;
    const t = now();

    // End the call if the window routed to another session.
    if (call.sessionId) {
      try {
        const routed = Sessions && typeof Sessions.Routed === "function" ? Sessions.Routed() : null;
        const rid = routed && routed.id ? String(routed.id) : null;
        if (rid && rid !== call.sessionId) {
          await endCall("switched-session");
          return;
        }
      } catch (e) {}
    }

    if (call.phase === "listening") {
      // Something is speaking in this session (for example the agent's summary): pause first.
      const sp0 = speechFor(call.sessionId);
      if (sp0.speakingHere || sp0.queuedHere) {
        pauseListeningForAgent(call, "summary");
        call.speechSeen = true;
        call.speechAt = t;
        call.speechDoneAt = 0;
        return;
      }
      // Finish the utterance once the voice has been quiet for SILENCE_MS (never before MIN_LISTEN_MS).
      if (call.heard && call.captureRecording && call.lastVoiceAt && t - call.phaseAt >= MIN_LISTEN_MS && t - call.lastVoiceAt >= SILENCE_MS) {
        await finishUtterance("silence");
        return;
      }
      // Safety: transcribe a very long continuous utterance instead of recording forever.
      if (call.captureRecording && call.captureStartedAt && t - call.captureStartedAt >= MAX_CAPTURE_MS) {
        if (call.heard) {
          await finishUtterance("max");
        } else {
          // Quiet for a whole capture window: rotate the buffer without resetting the idle timer.
          pauseDictation(call);
          call.captureStartedAt = 0;
          await startCapture(call);
        }
        return;
      }
      if (!call.heard && t - call.phaseAt >= IDLE_SILENCE_END_MS) {
        await endCall("no-speech");
        return;
      }
      return;
    }

    if (call.phase === "handling") return;

    // speaking: wait until this session's speech queue is empty, then listen again.
    const sp = speechFor(call.sessionId);
    if (sp.speakingHere || sp.queuedHere) {
      call.speechSeen = true;
      call.speechDoneAt = 0;
      return;
    }
    if (call.speechSeen) {
      if (!call.speechDoneAt) call.speechDoneAt = t;
      if (t - call.speechDoneAt < SPEECH_GRACE_MS) return;
    } else if (t - call.speechAt < SPEECH_WAIT_MS) {
      return;
    }
    resumeListening(call);
  }

  // ---------- slash commands: /lazy, /look, /brief (always answer the user) ----------
  async function speakResponseForCurrentContext(sessionId, text) {
    if (!text) return false;
    const call = state.call;
    if (call && call.sessionId === String(sessionId || "") && (call.phase === "listening" || call.phase === "handling")) {
      pauseDictation(call);
      return await speakForCall(call, text, "lazy");
    }
    if (!state.health || state.health.enabled === false) return false;
    const r = await callDaemon("/speak", "POST", {
      text: text,
      sessionID: sessionId || null,
      source: "assistant",
      mode: sessionId ? "session" : "queue",
      force: true,
    });
    if (r.ok) {
      state.healthSig = "";
      await refreshHealth();
      return true;
    }
    return false;
  }

  async function respondToUser(sessionId, userText, replyText, opts) {
    const reply = String(replyText || "").trim();
    if (userText) pushLog("user", userText);
    if (reply) pushLog("lazy", reply);
    if (reply) say("Lazy", trimText(reply, 230));
    try {
      if (typeof App.Announce === "function") App.Announce(trimText(reply, 180), "polite");
    } catch (e) {}
    let spoke = false;
    const speakSid = opts && opts.speakSessionId !== undefined ? opts.speakSessionId : sessionId;
    if (reply && (!opts || opts.speak !== false)) spoke = await speakResponseForCurrentContext(speakSid, reply);
    refresh();
    return { ok: true, reply: reply, spoke: spoke };
  }

  async function respondResult(sid, display, res) {
    const r = res || {};
    return await respondToUser(sid, display, r.speech || "", { speakSessionId: r.sessionId || sid });
  }

  async function buildStatusText(sessionId) {
    const h = state.health;
    const s = sessionById(sessionId);
    let out = "";
    if (h) out += "Voice " + (h.enabled === false ? "off" : "on") + ", reply mode " + modeGlobal() + ". ";
    else out += "The voice daemon is offline. ";
    if (s) out += (s.title || "This session") + " is " + sessionStatusWord(s) + ". ";
    else if (sessionId) out += "This session is " + (sessionBusy(sessionId) ? "still working" : "idle") + ". ";
    const cur = currentModelInfo();
    if (cur) out += "Model " + cur.name + ". ";
    const ag = currentAgent();
    if (ag) out += "Agent " + ag + ". ";
    if (h) out += "Session voice: " + voiceLabelFor(sessionId) + ".";
    return out.trim();
  }

  async function slashLook(query, sid, displayText) {
    const q = String(query || "").trim();
    const res = await fulfillUtterance({ type: "session", query: q }, q, { sessionId: sid, source: "slash" });
    return await respondToUser(sid, displayText || ("/look" + (q ? " " + q : "")), res.speech);
  }

  async function slashBrief(text, sid, displayText, opts) {
    const instruction = String(text || "").trim();
    if (!instruction) return await respondToUser(sid, displayText || "/brief", "Give me a goal or a task after /brief, for example: /brief set a goal to add reconnect tests and run the suite.");
    const res = await fulfillUtterance({ type: "agent", instruction: instruction, goal: !(opts && opts.goal === false) }, instruction, { sessionId: sid, source: "slash" });
    return await respondResult(sid, displayText || ("/brief " + instruction), res);
  }

  async function runNaturalRequest(text, sid, displayText) {
    const clean = String(text || "").trim();
    if (!clean) return await respondToUser(sid, displayText || "", helpText(), { speak: false });
    const res = await routeUtterance(clean, { sessionId: sid, source: "slash" });
    if (res && res.kind === "end") {
      if (state.call) {
        await endCall("voice-stop");
        return await respondToUser(sid, displayText || clean, "Okay — hanging up.", { speak: false });
      }
      return await respondToUser(sid, displayText || clean, "Nothing to hang up. I'm here if you need me.", { speak: false });
    }
    return await respondResult(sid, displayText || clean, res);
  }

  async function slashLazy(input, sid) {
    const raw = String(input == null ? "" : input).trim();
    if (!raw) return await respondToUser(sid, "/lazy", helpText());
    const m = raw.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    const cmd = (m ? m[1] : "").toLowerCase();
    const rest = (m && m[2] ? m[2] : "").trim();
    const display = "/lazy " + raw;
    if (cmd === "help") return await respondToUser(sid, display, helpText());
    if (cmd === "on" || cmd === "off" || cmd === "toggle") {
      let enable = cmd === "on";
      if (cmd === "toggle") enable = !(state.health && state.health.enabled !== false);
      const r = await postConfig({ enabled: enable });
      return await respondToUser(sid, display, r.ok ? (enable ? "Voice on. Automatic replies are read aloud according to the reply mode." : "Voice off. Automatic replies stay silent; calls and Play buttons still speak.") : "I couldn't change voice: " + (r.error || "the daemon isn't reachable") + ".");
    }
    if (cmd === "auto" || cmd === "manual") return await slashMode(cmd, sid, display);
    if (cmd === "mode") {
      if (!rest) return await respondToUser(sid, display, "Reply mode is " + modeGlobal() + ".");
      const want = rest.toLowerCase();
      if (want !== "auto" && want !== "manual") return await respondToUser(sid, display, "Use /lazy mode auto or /lazy mode manual.");
      return await slashMode(want, sid, display);
    }
    if (cmd === "status") return await respondToUser(sid, display, await buildStatusText(sid));
    if (cmd === "stop") {
      await stopSpeakingFor(state.call ? state.call.sessionId : null, true);
      return await respondToUser(sid, display, "Stopped speaking.", { speak: false });
    }
    if (cmd === "look") return await slashLook(rest, sid, display);
    if (cmd === "confirm" || cmd === "yes" || cmd === "no" || cmd === "nope") {
      const res = await routeUtterance(cmd === "no" || cmd === "nope" ? "no" : "confirm", { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "cancel") {
      const res = await routeUtterance(rest ? "cancel " + rest : "cancel", { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "queue") {
      const isRemove = /^(?:remove|delete|cancel|clear|drop)\b/i.test(rest);
      const res = await fulfillUtterance({ type: isRemove ? "queue-remove" : "queue-list" }, rest, { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "models" || cmd === "model") {
      const res = rest ? await fulfillUtterance({ type: "set-model", query: rest }, rest, { sessionId: sid, source: "slash" }) : await fulfillUtterance({ type: cmd === "models" ? "list-models" : "model" }, raw, { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "agent") {
      const res = rest ? await fulfillUtterance({ type: "set-agent", name: rest }, rest, { sessionId: sid, source: "slash" }) : await fulfillUtterance({ type: "agent-info" }, raw, { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "plan" || cmd === "build" || cmd === "general" || cmd === "explore") {
      const res = await fulfillUtterance({ type: "set-agent", name: cmd }, cmd, { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "attach") {
      const res = await fulfillUtterance({ type: "attach-file", query: rest }, rest, { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "browse" || cmd === "ls") {
      const res = await fulfillUtterance({ type: "fs-list", query: rest }, rest, { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "find" || cmd === "search") {
      const res = await fulfillUtterance({ type: "fs-search", query: rest }, rest, { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "sessions") {
      const res = await fulfillUtterance({ type: "list-sessions" }, raw, { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "session") {
      const res = await fulfillUtterance({ type: "switch-session", query: rest }, rest, { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "new") {
      if (/^project\b/i.test(rest)) {
        const res = await routeUtterance("new " + rest, { sessionId: sid, source: "slash" });
        return await respondResult(sid, display, res);
      }
      const title = rest.replace(/^(?:a\s+)?(?:new\s+)?(?:session|chat)\b/i, "").replace(/^(?:called|named|titled)\s+/i, "").trim();
      const res = await fulfillUtterance({ type: "new-session", title: title }, rest, { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "project") {
      if (!rest) {
        const res = await fulfillUtterance({ type: "new-project", path: "", title: "" }, raw, { sessionId: sid, source: "slash" });
        return await respondResult(sid, display, res);
      }
      if (/^(?:called|named|titled|in|at)\b/i.test(rest) || /\s+(?:in|at)\s+/i.test(rest)) {
        const res = await routeUtterance("new project " + rest, { sessionId: sid, source: "slash" });
        return await respondResult(sid, display, res);
      }
      const res = await fulfillUtterance({ type: "new-project", path: rest, title: "" }, rest, { sessionId: sid, source: "slash" });
      return await respondResult(sid, display, res);
    }
    if (cmd === "goal" || cmd === "do" || cmd === "brief" || cmd === "task") return await slashBrief(rest, sid, display, { goal: cmd === "goal" || /^goal\b/i.test(rest) });
    if (cmd === "voice") {
      if (!rest) return await respondToUser(sid, display, "Voice for this session is " + voiceLabelFor(sid) + ". Say switch voice, or type /lazy voice next.", { speak: false });
      if (/^(?:next|cycle)$/i.test(rest)) {
        await cycleVoiceFor(sid);
        return await respondToUser(sid, display, "Voice for this session is now " + voiceLabelFor(sid) + ".");
      }
      const r = await postConfig({ sessionID: sid, voice: rest });
      if (r.ok) setPreferredVoice(sessionVoiceValue(sid) || "");
      return await respondToUser(sid, display, r.ok ? "Voice for this session is now " + voiceLabelFor(sid) + "." : "I couldn't set that voice: " + (r.error || "unknown voice") + ".");
    }
    if (cmd === "ask") return await runNaturalRequest(rest || raw, sid, display);
    return await runNaturalRequest(raw, sid, display);
  }

  async function slashMode(mode, sid, display) {
    const r = await postConfig({ speakMode: mode === "manual" ? "manual" : "auto" });
    if (!r.ok) return await respondToUser(sid, display, "I couldn't change the reply mode: " + (r.error || "the daemon isn't reachable") + ".");
    return await respondToUser(sid, display, mode === "manual" ? "Reply mode is manual. Finished replies get a Play button; calls still speak." : "Reply mode is automatic. Finished replies are summarized aloud.");
  }

  async function runSlash(kind, input) {
    const sid = routedSessionId();
    if (kind === "look") return await slashLook(input, sid);
    if (kind === "brief") return await slashBrief(input, sid);
    return await slashLazy(input, sid);
  }

  // ---------- animation ----------
  function animTick() {
    if (state.disposed) return;
    state.frame += 1;
    const active = !!state.call || anySpeaking();
    if (!active) return;
    if (reducedMotion()) {
      if (state.frame % 20 === 0) try { tick.Fire(); } catch (e) {}
      return;
    }
    state.animT = now() / 1000;
    try {
      tick.Fire();
    } catch (e) {}
  }

  // ---------- visual helpers ----------
  function fmtElapsed(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
  }

  function waveHeights(t, phase, heard, reduced) {
    const out = [];
    for (let i = 0; i < WAVE_BARS; i++) {
      const x = WAVE_BARS > 1 ? i / (WAVE_BARS - 1) : 0.5;
      const bell = 0.35 + 0.65 * Math.sin(Math.PI * x);
      let v;
      if (reduced) {
        v = phase === "handling" ? 0.3 + 0.18 * Math.sin(x * 7) : 0.45 + 0.3 * Math.sin(x * Math.PI);
      } else if (phase === "speaking") {
        v = 0.2 + 0.72 * Math.abs(Math.sin(x * 11 + t * 6.4) * Math.cos(x * 4.3 - t * 2.3)) * bell;
      } else if (phase === "listening") {
        v = heard ? 0.28 + 0.55 * Math.abs(Math.sin(x * 9 + t * 5.2)) * bell : 0.22 + 0.34 * (0.5 + 0.5 * Math.sin(x * 8 + t * 2.8)) * bell;
      } else {
        v = 0.2 + 0.28 * (0.5 + 0.5 * Math.sin(x * 9 - t * 3.4));
      }
      out.push(Math.max(3, Math.min(24, Math.round(3 + 21 * v))));
    }
    return out;
  }

  /** Pulsing, Jarvis-like orb: halo, ripple rings, rotating orbit dots, pulsing core. */
  function renderOrb(t, accentRaw, reduced, size, keyPrefix, opts) {
    const c = (a) => col(accentRaw, a);
    const accent = hex(accentRaw);
    const calm = !!(opts && opts.calm);
    const children = [];
    children.push(
      ui.box({
        key: keyPrefix + "-halo",
        w: size,
        h: size,
        radius: size / 2,
        gradient: [c(0.42), c(0)],
        radial: size / 2,
        opacity: reduced ? 0.55 : 0.65 + 0.35 * (0.5 + 0.5 * Math.sin(t * 3.4)),
      }),
    );
    if (!calm) {
      for (let k = 0; k < 2; k++) {
        const p = reduced ? 0.3 : (t * 0.72 + k * 0.5) % 1;
        const ringSize = Math.round(size * 0.64);
        children.push(
          ui.box({
            key: keyPrefix + "-ring-" + k,
            w: ringSize,
            h: ringSize,
            radius: ringSize / 2,
            border: accent,
            borderWidth: 1.5,
            opacity: reduced ? 0.3 : Math.max(0, 0.6 * (1 - p)),
            scale: reduced ? 0.85 : 0.72 + 0.62 * p,
          }),
        );
      }
    }
    // Thin rotating orbit with three satellite dots.
    children.push(
      ui.box({
        key: keyPrefix + "-orbit",
        w: Math.round(size * 0.76),
        h: Math.round(size * 0.76),
        radius: Math.round(size * 0.38),
        border: c(0.32),
        borderWidth: 1,
        rotate: reduced || calm ? 0 : (t * 46) % 360,
      }),
    );
    if (!reduced) {
      const orbitR = size * 0.38;
      for (let k = 0; k < 3; k++) {
        const ang = t * 1.9 + (k * Math.PI * 2) / 3;
        children.push(
          ui.box({
            key: keyPrefix + "-dot-" + k,
            w: k === 0 ? 5 : 4,
            h: k === 0 ? 5 : 4,
            radius: 3,
            fill: accent,
            opacity: k === 0 ? 0.95 : 0.55,
            offset: { x: Math.cos(ang) * orbitR, y: Math.sin(ang) * orbitR },
          }),
        );
      }
    }
    const pulse = reduced || calm ? 1 : 0.5 + 0.5 * Math.sin(t * 4.6);
    children.push(
      ui.box({
        key: keyPrefix + "-core-halo",
        w: Math.round(size * 0.52),
        h: Math.round(size * 0.52),
        radius: Math.round(size * 0.26),
        fill: accent,
        opacity: 0.24,
        scale: reduced ? 1 : 0.92 + 0.12 * pulse,
      }),
    );
    children.push(
      ui.box({
        key: keyPrefix + "-core",
        w: Math.round(size * 0.32),
        h: Math.round(size * 0.32),
        radius: Math.round(size * 0.16),
        fill: accent,
        gradient: [hex("#fff3dd"), accent],
        angle: 145,
        scale: reduced || calm ? 1 : 0.92 + 0.16 * pulse,
      }),
    );
    return ui.box({ key: keyPrefix + "-orb", w: size, h: size, center: true }, children);
  }

  function iconNode(name, size, color, key) {
    return ui.icon(name, { key, size, color });
  }

  /** Box button with a single centered row of children. */
  function actionButton(view, o) {
    const inner = [];
    if (o.icon) inner.push(iconNode(o.icon, o.iconSize || 13, o.labelColor, o.key + "-icon"));
    inner.push(ui.text(o.label, { key: o.key + "-text", size: o.labelSize || 11.5, weight: "semibold", color: o.labelColor, noWrap: true }));
    return ui.box(
      {
        key: o.key,
        role: "button",
        focusable: true,
        label: o.aria || o.label,
        help: o.help || o.label,
        cursor: o.disabled ? "default" : "pointer",
        h: o.h || 30,
        px: o.px || 12,
        center: true,
        radius: o.radius || 10,
        fill: o.fill,
        hover: o.disabled ? undefined : o.hover,
        border: o.border,
        borderWidth: 1,
        opacity: o.disabled ? 0.55 : 1,
        disabled: !!o.disabled,
        pressScale: 0.96,
        onPress: o.disabled
          ? undefined
          : view.Handler(function () {
              task.spawn(o.onPress);
            }),
      },
      [ui.row({ key: o.key + "-row", align: "center", gap: o.gap === undefined ? 5 : o.gap }, inner)],
    );
  }

  function chipButton(view, o) {
    return ui.box(
      {
        key: o.key,
        role: "button",
        focusable: true,
        label: o.aria || o.label,
        help: o.help || o.label,
        cursor: "pointer",
        h: 23,
        px: 9,
        center: true,
        radius: 12,
        fill: o.active ? col(o.accentRaw || RAW.amber, 0.16) : o.fill,
        border: o.active ? col(o.accentRaw || RAW.amber, 0.55) : o.border,
        borderWidth: 1,
        pressScale: 0.97,
        onPress: view.Handler(function () {
          task.spawn(o.onPress);
        }),
      },
      [
        ui.row({ key: o.key + "-row", align: "center", gap: 4 }, [
          o.icon ? iconNode(o.icon, 11, o.iconColor || o.textColor, o.key + "-icon") : null,
          ui.text(o.label, { key: o.key + "-text", size: 10.5, mono: true, color: o.textColor, noWrap: true }),
        ].filter(Boolean)),
      ],
    );
  }

  function renderSteps(call, accentRaw, COL, t, reduced) {
    const idx = call.phase === "handling" ? 1 : call.phase === "speaking" ? 2 : 0;
    const labels = ["Listen", "Route", "Speak"];
    const rows = [];
    for (let i = 0; i < labels.length; i++) {
      const on = i === idx;
      const done = i < idx;
      rows.push(
        ui.row({ key: "lazy-step-" + i, grow: 1, align: "center", gap: 5 }, [
          ui.box({
            key: "lazy-step-dot-" + i,
            w: 5,
            h: 5,
            radius: 3,
            fill: on ? hex(accentRaw) : done ? col(accentRaw, 0.55) : COL.line,
            opacity: on && !reduced ? 0.55 + 0.45 * Math.abs(Math.sin(t * 3.2)) : 1,
          }),
          ui.text(labels[i], {
            key: "lazy-step-label-" + i,
            size: 9,
            weight: "semibold",
            tracking: 0.8,
            color: on ? hex(accentRaw) : done ? COL.muted : COL.dim,
            noWrap: true,
          }),
        ]),
      );
    }
    return ui.row({ key: "lazy-steps", align: "center", gap: 8, mt: 0 }, rows);
  }

  // ---------- call HUD (composer.before, bottom-right) ----------
  function hudCopy(call) {
    const offline = !state.health;
    const model = modelShort();
    if (call.phase === "listening") {
      if (call.heard && !reducedMotion()) {
        const remain = Math.max(1, Math.ceil((SILENCE_MS - (now() - call.lastVoiceAt)) / 1000));
        return { title: "Listening to you…", sub: "Got it — pause and I'll handle it, or click Send now.", hint: "Auto-send in " + remain + "s", color: RAW.amber };
      }
      const waiting = state.pendingDialog
        ? state.pendingDialog.kind === "clarify-agent" || state.pendingDialog.kind === "clarify-project"
          ? "Waiting for your answer"
          : "Say confirm or no"
        : "";
      return {
        title: "Listening to you…",
        sub: call.agentBusy ? "The agent is working — ask me anything or queue another instruction." : "Ask about a session, or ask me to switch models, modes, files or sessions.",
        hint: waiting || (call.agentBusy ? "Agent working" : "Listening to you"),
        color: RAW.amber,
      };
    }
    if (call.phase === "handling") {
      return { title: "Working on it…", sub: "Lazy is answering or queuing your request — the agent is never interrupted.", hint: "One moment", color: RAW.amber2 };
    }
    const summary = call.speechKind === "summary";
    return {
      title: offline ? "Replying…" : summary ? "Agent update…" : "Lazy speaking…",
      sub: offline ? "Lazy daemon is offline — the agent keeps working." : summary ? "Reading the agent's summary. Interrupt to cut in — it keeps working." : "Answering you. Interrupt to cut in — the agent keeps working.",
      hint: "Interrupt to talk again",
      color: offline ? RAW.blue : RAW.green,
    };
  }

  function renderHudChat(call, accentRaw, COL, t, reduced) {
    const nodes = [];
    const live = String(call.draftText || "").trim();
    const userText = live || call.lastUserText || "";
    if (userText || call.phase === "listening") {
      nodes.push(
        ui.row({ key: "lazy-user-row", justify: "end" }, [
          ui.box(
            {
              key: "lazy-user-bubble",
              maxW: 300,
              px: 10,
              py: 6,
              radius: 12,
              corners: [12, 12, 4, 12],
              fill: COL.userFill,
              border: COL.userBorder,
              borderWidth: 1,
            },
            [
              ui.text(userText || "Say something — ask about a session or give the agent a task.", {
                key: "lazy-user-text",
                size: 12.5,
                lineHeight: 17,
                color: userText ? COL.ink : COL.dim,
                maxLines: 2,
                wrap: true,
              }),
            ],
          ),
        ]),
      );
    }
    const reply = String(call.lastReply || "").trim();
    if (reply || call.phase === "handling") {
      let inner;
      if (reply) {
        inner = ui.text(trimText(reply, 250), {
          key: "lazy-bot-text",
          size: 12.5,
          lineHeight: 17,
          color: COL.bubbleText,
          maxLines: 2,
          wrap: true,
        });
      } else {
        const dots = [];
        for (let k = 0; k < 3; k++) {
          dots.push(
            ui.box({
              key: "lazy-thinking-dot-" + k,
              w: 5,
              h: 5,
              radius: 3,
              fill: hex(accentRaw),
              opacity: reduced ? 0.75 : 0.3 + 0.7 * (0.5 + 0.5 * Math.sin(t * 6 - k * 0.9)),
            }),
          );
        }
        inner = ui.row({ key: "lazy-thinking-row", align: "center", gap: 8 }, [
          ui.row({ key: "lazy-thinking-dots", align: "center", gap: 4 }, dots),
          ui.text("Lazy is working on it…", { key: "lazy-thinking-text", size: 12, color: COL.muted, noWrap: true }),
        ]);
      }
      nodes.push(
        ui.row({ key: "lazy-bot-row", align: "end", gap: 6 }, [
          ui.box({ key: "lazy-bot-dot", w: 6, h: 6, radius: 3, fill: hex(accentRaw), mb: 5, opacity: reduced ? 0.9 : 0.6 + 0.4 * Math.abs(Math.sin(t * 3)) }),
          ui.box(
            {
              key: "lazy-bot-bubble",
              maxW: 300,
              px: 10,
              py: 6,
              radius: 12,
              corners: [12, 12, 12, 4],
              fill: COL.botFill,
              border: call.phase === "speaking" ? col(accentRaw, 0.5) : COL.botBorder,
              borderWidth: 1,
            },
            [inner],
          ),
        ]),
      );
    }
    if (!nodes.length) return null;
    return ui.col({ key: "lazy-hud-chat", gap: 6 }, nodes);
  }

  function renderHud(view, props, call) {
    const COL = palette();
    const copy = hudCopy(call);
    const accentRaw = copy.color;
    const accent = hex(accentRaw);
    const reduced = reducedMotion();
    const t = state.animT;
    const nowMs = now();
    const heights = waveHeights(t, call.phase, call.heard, reduced);

    const header = ui.row({ key: "lazy-head", align: "center", gap: 10 }, [
      renderOrb(t, accentRaw, reduced, 46, "lazy-hud", { calm: call.phase === "handling" || call.phase === "speaking" }),
      ui.col({ key: "lazy-titles", grow: 1, minW: 0, gap: 1 }, [
        ui.text("LAZY · " + modelShort().toUpperCase(), {
          key: "lazy-eyebrow",
          size: 8.5,
          weight: "semibold",
          tracking: 1.1,
          color: accent,
          noWrap: true,
          truncate: true,
        }),
        ui.row({ key: "lazy-title-row", align: "center", gap: 6 }, [
          ui.box({
            key: "lazy-live-dot",
            w: 7,
            h: 7,
            radius: 4,
            fill: accent,
            opacity: reduced ? 0.9 : 0.55 + 0.45 * Math.abs(Math.sin(t * 3.2)),
          }),
          ui.text(copy.title, { key: "lazy-title", size: 14.5, weight: "bold", color: COL.ink, noWrap: true }),
        ]),
        ui.text(copy.sub, { key: "lazy-sub", size: 11.5, color: COL.muted, lineHeight: 15, maxLines: 2 }),
      ]),
      ui.col({ key: "lazy-clock", align: "end", gap: 0 }, [
        ui.text(fmtElapsed(nowMs - call.startedAt), { key: "lazy-timer", size: 13, mono: true, tabular: true, color: COL.ink, noWrap: true }),
        ui.text("IN CALL", { key: "lazy-call-label", size: 8, weight: "semibold", color: COL.dim, tracking: 1.1, noWrap: true }),
      ]),
    ]);

    const chat = renderHudChat(call, accentRaw, COL, t, reduced);

    const bars = [];
    for (let i = 0; i < WAVE_BARS; i++) {
      const bh = heights[i];
      bars.push(
        ui.box({
          key: "lazy-wave-" + i,
          w: 3,
          h: bh,
          radius: 1.5,
          fill: accent,
          opacity: 0.45 + 0.55 * (bh / 24),
        }),
      );
    }

    let actionLabel = "Send now";
    let actionHelp = "Send what you said to Lazy right now";
    let actionPrimary = true;
    let actionIcon = "lazy-send";
    let actionDisabled = false;
    let action = function () {
      return finishUtterance("hud");
    };
    if (call.phase === "handling") {
      actionLabel = "Working…";
      actionHelp = "Lazy is working on your request";
      actionPrimary = false;
      actionIcon = "lazy-send";
      actionDisabled = true;
      action = function () {};
    } else if (call.phase === "speaking") {
      actionLabel = "Interrupt";
      actionHelp = "Stop Lazy speaking and listen again — the agent keeps working";
      actionPrimary = false;
      actionIcon = "lazy-stop";
      action = interruptSpeaking;
    }

    const controls = ui.row({ key: "lazy-controls", align: "center", gap: 8 }, [
      ui.row({ key: "lazy-wave", grow: 1, minW: 0, h: 26, gap: 2, align: "center" }, bars),
      actionButton(view, {
        key: "lazy-action",
        label: actionLabel,
        help: actionHelp,
        icon: actionIcon,
        labelColor: actionPrimary ? hex("#1a1305") : COL.ink,
        fill: actionPrimary ? accent : COL.panel2,
        hover: actionPrimary ? undefined : COL.panel3,
        border: actionPrimary ? accent : COL.line,
        disabled: actionDisabled,
        h: 30,
        px: 11,
        onPress: action,
      }),
      actionButton(view, {
        key: "lazy-end",
        label: "End",
        help: "End Lazy mode and stop Lazy speaking — the agent keeps working",
        icon: "lazy-stop",
        labelColor: COL.coralSoft,
        fill: COL.darkFill,
        hover: hex("#2a1919"),
        border: COL.darkBorder,
        h: 30,
        px: 10,
        onPress: function () {
          return endCall("user");
        },
      }),
    ]);

    const mode = modeGlobal();
    const info = ui.row({ key: "lazy-info", align: "center", gap: 6, justify: "between" }, [
      ui.row({ key: "lazy-chips", align: "center", gap: 5 }, [
        chipButton(view, {
          key: "lazy-voice-chip",
          label: "Voice: " + voiceLabelForCall(),
          aria: "Change the voice for this session",
          help: "Click to cycle this session's voice (system, SAPI, Piper)",
          fill: COL.panel2,
          border: COL.lineSoft,
          textColor: COL.muted,
          onPress: cycleSessionVoice,
        }),
        chipButton(view, {
          key: "lazy-mode-chip",
          label: "Mode: " + (mode === "manual" ? "Manual" : "Auto"),
          aria: "Toggle automatic or manual replies",
          help: "Auto reads replies aloud. Manual puts a Play button under each reply. Click to switch.",
          fill: COL.panel2,
          border: COL.lineSoft,
          textColor: mode === "manual" ? COL.amberSoft : COL.muted,
          icon: mode === "manual" ? "lazy-manual" : "lazy-auto",
          iconColor: mode === "manual" ? COL.amber : COL.green,
          accentRaw: mode === "manual" ? RAW.amber : RAW.green,
          active: mode === "manual",
          onPress: toggleMode,
        }),
      ]),
      ui.text(copy.hint, { key: "lazy-hint", size: 10.5, color: COL.dim, noWrap: true, truncate: true }),
    ]);

    const children = [header];
    if (chat) children.push(chat);
    children.push(renderSteps(call, accentRaw, COL, t, reduced));
    children.push(controls);
    children.push(info);

    return ui.col(
      {
        key: "lazy-call-hud",
        pin: { right: 18, bottom: 150 },
        w: 372,
        enter: "fade scale slide-up",
        exit: "fade scale",
        gradient: [hex("#151f2c"), hex("#0b1118")],
        angle: 180,
        border: COL.line,
        borderWidth: 1,
        radius: 18,
        shadow: "floating",
        clip: 18,
        p: 12,
        gap: 9,
        color: COL.ink,
      },
      children,
    );
  }

  // ---------- message footer / panel action row ----------
  function renderMessageActions(view, sessionId, messageId, opts) {
    const COL = palette();
    const st = messageSpeech(sessionId, messageId);
    const mode = sessionMode(sessionId);
    const active = st.active;
    const label = active ? "Stop" : mode === "manual" ? "Play reply" : "Replay";
    const icon = active ? "lazy-stop" : "lazy-play";
    const statusText = active
      ? st.playing
        ? "Reading this reply aloud"
        : st.queued
          ? "Queued to play"
          : "Starting…"
      : mode === "manual"
        ? "Manual mode"
        : "Auto mode";
    const aria = active ? "Stop reading this reply" : mode === "manual" ? "Play this reply aloud" : "Replay this reply aloud";
    const rowChildren = [
      actionButton(view, {
        key: "lazy-msg-btn",
        label,
        aria,
        help: active ? "Stop reading this reply." : "Read this reply aloud with this session's voice.",
        icon,
        labelColor: active ? COL.coralSoft : COL.ink,
        iconSize: 12,
        fill: active ? COL.darkFill : COL.panel2,
        hover: active ? hex("#2a1919") : COL.panel3,
        border: active ? COL.darkBorder : COL.line,
        h: 26,
        px: 10,
        radius: 13,
        labelSize: 11.5,
        gap: 5,
        onPress: function () {
          return onMessagePlay(sessionId, messageId);
        },
      }),
    ];
    if ((!opts || opts.status !== false) && (!opts || !opts.quiet || active)) {
      rowChildren.push(
        ui.text(statusText, {
          key: "lazy-msg-status",
          size: 10.5,
          color: active ? COL.coralSoft : COL.dim,
          noWrap: true,
          truncate: true,
        }),
      );
    }
    return ui.row(
      {
        key: opts && opts.key ? opts.key : "lazy-msg-actions",
        align: "center",
        gap: 8,
        mt: opts && opts.mt !== undefined ? opts.mt : 5,
        mb: opts && opts.mb !== undefined ? opts.mb : 2,
      },
      rowChildren,
    );
  }

  // ---------- Lazy side panel (ChatGPT-style chat + controls) ----------
  function turnsSignature(turns) {
    const n = turns.length;
    const a = n ? turns[n - 1] : null;
    const b = n > 1 ? turns[n - 2] : null;
    return [n, a ? a.id + ":" + (a.completed ? 1 : 0) + ":" + String(a.text || "").length : "", b ? b.id + ":" + String(b.text || "").length : ""].join("|");
  }

  function panelStatus(call, offline, sid) {
    if (call) {
      if (call.phase === "listening") return { title: "Listening to you…", sub: call.heard ? "Pause to send, or click Send now." : call.agentBusy ? "Agent working — ask Lazy or queue another instruction." : "Ask about a session, or ask Lazy to switch models, modes, files or sessions.", raw: RAW.amber };
      if (call.phase === "handling") return { title: "Working on it…", sub: "Lazy is answering or queuing your request.", raw: RAW.amber2 };
      return { title: offline ? "Replying…" : call.speechKind === "summary" ? "Agent update…" : "Lazy speaking…", sub: "Interrupt cuts in — the agent keeps working.", raw: RAW.green };
    }
    if (sessionBusy(sid)) return { title: "Agent working…", sub: "The agent is busy. Start Lazy mode to ask questions or queue another instruction — never interrupted.", raw: RAW.blue };
    if (offline) return { title: "Daemon offline", sub: "Start it with `lazy daemon start` to hear replies.", raw: RAW.coral };
    if (anySpeaking()) {
      const cur = state.health && state.health.current;
      return { title: "Speaking…", sub: cur && cur.source === "manual" ? "Lazy is playing a reply you picked." : "Lazy is reading a reply aloud.", raw: RAW.green };
    }
    return { title: "Ready", sub: "Talk with your voice, use /lazy, /look, /brief, or click Play under any reply.", raw: RAW.amber };
  }

  function renderPanel(view, props, turns) {
    const COL = palette();
    const sid = props && props.sessionId ? String(props.sessionId) : "";
    const t = state.animT;
    const reduced = reducedMotion();
    const offline = !state.health;
    const call = state.call && (!sid || state.call.sessionId === sid) ? state.call : null;
    const mode = sessionMode(sid);
    const globalMode = modeGlobal();
    const status = panelStatus(call, offline, sid);
    const accentRaw = status.raw;
    const accent = hex(accentRaw);
    const voice = voiceLabelFor(sid);

    // --- hero card ---
    const heroChildren = [];
    heroChildren.push(
      ui.row({ key: "lazy-panel-head", align: "center", gap: 10 }, [
        renderOrb(t, accentRaw, reduced, 42, "lazy-panel-orb", { calm: !!call && (call.phase === "handling" || call.phase === "speaking") }),
        ui.col({ key: "lazy-panel-titles", grow: 1, minW: 0, gap: 1 }, [
          ui.row({ key: "lazy-panel-name-row", align: "center", gap: 7 }, [
            ui.text("Lazy", { key: "lazy-panel-name", size: 17, weight: "bold", color: COL.ink, noWrap: true }),
            ui.text("VOICE COPILOT", { key: "lazy-panel-kicker", size: 8.5, weight: "semibold", tracking: 1.1, color: COL.dim, noWrap: true }),
          ]),
          ui.row({ key: "lazy-panel-status-row", align: "center", gap: 6 }, [
            ui.box({
              key: "lazy-panel-status-dot",
              w: 6,
              h: 6,
              radius: 3,
              fill: accent,
              opacity: reduced ? 0.9 : 0.55 + 0.45 * Math.abs(Math.sin(t * 3)),
            }),
            ui.text(status.title, { key: "lazy-panel-status", size: 12, weight: "semibold", color: accent, noWrap: true }),
          ]),
          ui.text(status.sub, { key: "lazy-panel-sub", size: 11.5, color: COL.muted, lineHeight: 15, maxLines: 2 }),
        ]),
      ]),
    );
    // model + voice badges
    heroChildren.push(
      ui.row({ key: "lazy-panel-badges", align: "center", gap: 6, wrap: true }, [
        chipButton(view, {
          key: "lazy-panel-model",
          label: modelTag(),
          aria: "Current model: " + modelName() || "current model",
          help: "Lazy writes prompts for this session's model and shows what the agent is doing.",
          icon: "lazy-spark",
          fill: COL.panel2,
          border: COL.lineSoft,
          textColor: COL.muted,
          iconColor: COL.blue,
          onPress: function () {
            say("Model: " + (modelName() || "current session model"), "Lazy's voice prompts run in this session, so the agent answers with the model selected here.");
          },
        }),
        chipButton(view, {
          key: "lazy-panel-voice",
          label: "Voice: " + voice,
          aria: "Cycle this session's voice",
          help: "Click to cycle this session's voice (system, SAPI, Piper).",
          icon: "lazy-speaker",
          fill: COL.panel2,
          border: COL.lineSoft,
          textColor: COL.muted,
          iconColor: COL.amber,
          onPress: function () {
            return cycleVoiceFor(sid);
          },
        }),
        chipButton(view, {
          key: "lazy-panel-enabled",
          label: offline ? "Offline" : state.health && state.health.enabled === false ? "Voice off" : "Voice on",
          aria: "Toggle automatic voice on or off",
          help: "Voice on/off for automatic replies. Calls and Play buttons still speak when off.",
          icon: state.health && state.health.enabled === false ? "lazy-speaker-off" : "lazy-speaker",
          fill: COL.panel2,
          border: COL.lineSoft,
          textColor: offline ? COL.coralSoft : state.health && state.health.enabled === false ? COL.muted : COL.green,
          iconColor: offline ? COL.coralSoft : state.health && state.health.enabled === false ? COL.dim : COL.green,
          onPress: function () {
            if (anySpeaking() && !call) return stopSpeakingFor(null, false);
            return toggleVoice();
          },
        }),
      ]),
    );
    // call + mode controls
    const callLabel = !call ? (state.call ? "Call busy" : sessionBusy(sid) ? "Talk to Lazy" : "Start call") : call.phase === "listening" ? "Send now" : call.phase === "handling" ? "Working…" : "Interrupt";
    const callIcon = !call ? "lazy-mic" : call.phase === "listening" ? "lazy-send" : call.phase === "handling" ? "lazy-send" : "lazy-stop";
    const callDisabled = !!call && call.phase === "handling";
    const callColor = callDisabled ? COL.muted : hex("#1a1305");
    const segBtn = function (id, label) {
      const selected = (globalMode === "auto") === (id === "auto");
      return ui.box(
        {
          key: "lazy-mode-" + id,
          role: "button",
          focusable: true,
          label: (id === "manual" ? "Manual" : "Auto") + " replies",
          help: id === "manual" ? "Manual: a Play button appears under each reply." : "Auto: replies are read aloud automatically.",
          cursor: globalMode === id ? "default" : "pointer",
          h: 28,
          px: 12,
          center: true,
          radius: 8,
          fill: selected ? (id === "manual" ? col(RAW.amber, 0.2) : col(RAW.green, 0.16)) : COL.panel2,
          border: selected ? (id === "manual" ? col(RAW.amber, 0.6) : col(RAW.green, 0.5)) : COL.lineSoft,
          borderWidth: 1,
          pressScale: 0.97,
          onPress: view.Handler(function () {
            task.spawn(function () {
              if (globalMode === id) return;
              return toggleMode();
            });
          }),
        },
        [ui.row({ key: "lazy-mode-row-" + id, align: "center", gap: 5 }, [iconNode(id === "manual" ? "lazy-manual" : "lazy-auto", 12, selected ? (id === "manual" ? COL.amber : COL.green) : COL.dim, "lazy-mode-icon-" + id), ui.text(label, { key: "lazy-mode-text-" + id, size: 11.5, weight: "semibold", color: selected ? COL.ink : COL.muted, noWrap: true })])],
      );
    };
    heroChildren.push(
      ui.row({ key: "lazy-panel-controls", align: "center", gap: 8, wrap: true }, [
        actionButton(view, {
          key: "lazy-panel-call",
          label: callLabel,
          help: !call ? "Start Lazy mode: talk to Lazy hands-free without interrupting the agent" : call.phase === "listening" ? "Send what you said to Lazy now" : call.phase === "handling" ? "Working…" : "Stop Lazy speaking and listen again — the agent keeps working",
          icon: callIcon,
          labelColor: callDisabled ? COL.muted : callColor,
          iconSize: 14,
          fill: callDisabled ? COL.panel2 : accent,
          border: callDisabled ? COL.line : accent,
          disabled: callDisabled,
          h: 34,
          px: 14,
          radius: 10,
          labelSize: 12.5,
          gap: 6,
          onPress: function () {
            return onCallPill({ sessionId: sid, directory: props && props.directory ? props.directory : "" });
          },
        }),
        call
          ? actionButton(view, {
              key: "lazy-panel-end",
              label: "End",
              help: "End Lazy mode and stop Lazy speaking — the agent keeps working",
              icon: "lazy-stop",
              labelColor: COL.coralSoft,
              fill: COL.darkFill,
              hover: hex("#2a1919"),
              border: COL.darkBorder,
              h: 34,
              px: 12,
              radius: 10,
              labelSize: 12.5,
              onPress: function () {
                return endCall("user");
              },
            })
          : null,
        ui.box({ key: "lazy-panel-spacer", grow: 1, h: 1 }),
        ui.row({ key: "lazy-panel-mode-seg", align: "center", gap: 4, h: 34, p: 3, radius: 11, fill: COL.panel, border: COL.line, borderWidth: 1 }, [segBtn("auto", "Auto"), segBtn("manual", "Manual")]),
      ].filter(Boolean)),
    );
    // mini waveform when a call is active
    if (call) {
      const heights = waveHeights(t, call.phase, call.heard, reduced);
      const bars = [];
      for (let i = 0; i < WAVE_BARS; i++) {
        const bh = heights[i];
        bars.push(
          ui.box({
            key: "lazy-panel-wave-" + i,
            w: 3,
            h: bh,
            radius: 1.5,
            fill: accent,
            opacity: 0.45 + 0.55 * (bh / 24),
          }),
        );
      }
      heroChildren.push(ui.row({ key: "lazy-panel-wave", align: "center", gap: 2, h: 26 }, bars));
    }

    const hero = ui.col(
      {
        key: "lazy-panel-hero",
        gradient: [hex("#182331"), hex("#0e151e")],
        angle: 165,
        border: COL.line,
        borderWidth: 1,
        radius: 16,
        p: 12,
        gap: 10,
      },
      heroChildren,
    );

    // --- chat feed ---
    const feedChildren = [];
    const shown = turns.filter(function (x) {
      return x && (x.role === "user" || x.role === "assistant") && String(x.text || "").trim();
    });
    const trimmed = shown.slice(-PANEL_TURNS);
    if (state.lazyLog.length) {
      feedChildren.push(ui.text("LAZY CONVERSATION", { key: "lazy-log-head", size: 9, weight: "semibold", tracking: 1.1, color: COL.dim, noWrap: true }));
      const recentLog = state.lazyLog.slice(-10);
      for (let li = 0; li < recentLog.length; li++) {
        const entry = recentLog[li];
        const isUser = entry.role === "user";
        const txt = String(entry.text || "").trim();
        if (!txt) continue;
        if (isUser) {
          feedChildren.push(
            ui.row({ key: "lazy-log-" + li, justify: "end" }, [
              ui.box(
                {
                  key: "lazy-log-bubble-" + li,
                  maxW: 300,
                  px: 11,
                  py: 7,
                  radius: 13,
                  corners: [13, 13, 5, 13],
                  fill: COL.userFill,
                  border: COL.userBorder,
                  borderWidth: 1,
                },
                [ui.text(trimText(txt, 360), { key: "lazy-log-text-" + li, size: 12.5, lineHeight: 18, color: COL.ink, maxLines: 6, wrap: true })],
              ),
            ]),
          );
        } else {
          feedChildren.push(
            ui.row({ key: "lazy-log-" + li, justify: "start", align: "start", gap: 7 }, [
              ui.box({ key: "lazy-log-dot-" + li, w: 7, h: 7, radius: 4, fill: hex(accentRaw), mt: 4 }),
              ui.col({ key: "lazy-log-main-" + li, maxW: 318, gap: 3 }, [
                ui.box(
                  {
                    key: "lazy-log-bubble-" + li,
                    px: 11,
                    py: 7,
                    radius: 13,
                    corners: [13, 13, 13, 5],
                    fill: COL.botFill,
                    border: COL.botBorder,
                    borderWidth: 1,
                    gap: 3,
                  },
                  [
                    ui.text("LAZY", { key: "lazy-log-who-" + li, size: 8.5, weight: "semibold", tracking: 1.1, color: COL.dim, noWrap: true }),
                    ui.text(trimText(txt, 700), { key: "lazy-log-text-" + li, size: 12.5, lineHeight: 18, color: COL.bubbleText, maxLines: 10, wrap: true }),
                  ],
                ),
              ]),
            ]),
          );
        }
      }
      if (trimmed.length) feedChildren.push(ui.text("THIS SESSION", { key: "lazy-session-head", size: 9, weight: "semibold", tracking: 1.1, color: COL.dim, noWrap: true }));
    }
    if (!trimmed.length && !state.lazyLog.length) {
      feedChildren.push(
        ui.col({ key: "lazy-panel-empty", grow: 1, center: true, gap: 10, py: 26, px: 14 }, [
          renderOrb(t, RAW.amber, reduced, 72, "lazy-panel-empty", { calm: true }),
          ui.text("Talk to this session like Jarvis.", { key: "lazy-empty-title", size: 15, weight: "bold", color: COL.ink, textAlign: "center", wrap: true }),
          ui.text("Click Start call and just talk, or type /lazy, /look or /brief. Lazy answers questions about sessions itself, writes prompts for the agent, queues them without ever interrupting, and reads only a short summary back.", {
            key: "lazy-empty-sub",
            size: 12,
            color: COL.muted,
            lineHeight: 17,
            textAlign: "center",
            maxLines: 6,
            wrap: true,
          }),
        ]),
      );
    } else if (trimmed.length) {
      for (let i = 0; i < trimmed.length; i++) {
        const turn = trimmed[i];
        const text = String(turn.text || "").trim();
        const isUser = turn.role === "user";
        const mid = String(turn.messageId || "");
        const jump = function () {
          try {
            if (Timeline && typeof Timeline.ScrollToMessage === "function" && sid && mid) {
              Timeline.ScrollToMessage(sid, mid, { highlight: true });
            }
          } catch (e) {}
        };
        if (isUser) {
          feedChildren.push(
            ui.row({ key: "lazy-turn-" + turn.id, justify: "end" }, [
              ui.box(
                {
                  key: "lazy-turn-bubble-" + turn.id,
                  maxW: 300,
                  px: 11,
                  py: 7,
                  radius: 13,
                  corners: [13, 13, 5, 13],
                  fill: COL.userFill,
                  hover: hex("#2c2317"),
                  border: COL.userBorder,
                  borderWidth: 1,
                  cursor: "pointer",
                  role: "button",
                  label: "Jump to your message",
                  help: "Jump to this message in the session timeline",
                  onPress: view.Handler(function () {
                    jump();
                  }),
                },
                [ui.text(trimText(text, 420), { key: "lazy-turn-text-" + turn.id, size: 12.5, lineHeight: 18, color: COL.ink, maxLines: 8, wrap: true })],
              ),
            ]),
          );
        } else {
          const playing = mid ? messageSpeech(sid, mid).active : false;
          const bubbleChildren = [
            ui.text("LAZY", { key: "lazy-turn-who-" + turn.id, size: 8.5, weight: "semibold", tracking: 1.1, color: playing ? COL.green : COL.dim, noWrap: true }),
            ui.text(trimText(text, 900), { key: "lazy-turn-text-" + turn.id, size: 12.5, lineHeight: 18, color: COL.bubbleText, maxLines: 12, wrap: true }),
          ];
          feedChildren.push(
            ui.row({ key: "lazy-turn-" + turn.id, justify: "start", align: "start", gap: 7 }, [
              ui.box({ key: "lazy-turn-dot-" + turn.id, w: 7, h: 7, radius: 4, fill: playing ? COL.green : hex(accentRaw), mt: 4 }),
              ui.col({ key: "lazy-turn-main-" + turn.id, maxW: 318, gap: 3 }, [
                ui.box(
                  {
                    key: "lazy-turn-bubble-" + turn.id,
                    px: 11,
                    py: 7,
                    radius: 13,
                    corners: [13, 13, 13, 5],
                    fill: COL.botFill,
                    border: playing ? col(RAW.green, 0.5) : COL.botBorder,
                    borderWidth: 1,
                    gap: 3,
                  },
                  bubbleChildren,
                ),
                mid
                  ? renderMessageActions(view, sid, mid, { key: "lazy-turn-actions-" + turn.id, mt: 0, mb: 2, quiet: true })
                  : ui.text(turn.completed === false ? "Still replying…" : "", { key: "lazy-turn-pending-" + turn.id, size: 10.5, color: COL.dim }),
              ]),
            ]),
          );
        }
      }
    }

    const feed = ui.col(
      {
        key: "lazy-panel-feed",
        grow: 1,
        minH: 80,
        scrollY: true,
        stickBottom: true,
        gap: 10,
        p: 2,
        pr: 4,
      },
      feedChildren,
    );

    const footer = ui.row({ key: "lazy-panel-foot", align: "center", gap: 8, justify: "between" }, [
      ui.text("Built-in Hex dictation · local voices · no cloud", { key: "lazy-panel-foot-text", size: 10, color: COL.dim, noWrap: true, truncate: true }),
      ui.text("Lazy queues — never interrupts the agent", { key: "lazy-panel-foot-model", size: 10, color: COL.dim, noWrap: true }),
    ]);

    const panelChildren = [hero, feed, footer];

    return ui.col({ key: "lazy-panel", grow: 1, minH: 0, gap: 10, p: 12 }, panelChildren);
  }

  // ---------- pills ----------
  function callPill() {
    changed.Version();
    const call = state.call;
    if (!call) {
      return {
        label: "Call",
        icon: "lazy-mic",
        tone: anySpeaking() ? "warning" : undefined,
        title: "Enter Lazy mode — Hex listens, Lazy answers or queues work for the agent without interrupting it",
      };
    }
    if (call.phase === "listening") {
      return { label: "Send now", icon: "lazy-send", tone: "accent", title: "Send what you said to Lazy now (or simply pause and it sends itself)" };
    }
    if (call.phase === "handling") {
      return { label: "Working…", icon: "lazy-orb", tone: "accent", title: "Lazy is answering or queuing your request" };
    }
    return { label: "Interrupt", icon: "lazy-stop", tone: "warning", title: "Stop Lazy speaking and listen again — the agent keeps working" };
  }

  function modePill() {
    changed.Version();
    const m = modeGlobal();
    if (!state.health) {
      return { label: "Mode: —", icon: "lazy-auto", title: "Lazy daemon offline — reply mode unavailable" };
    }
    if (m === "manual") {
      return { label: "Manual", icon: "lazy-manual", title: "Manual replies: each finished answer gets a Play button. Click to switch to Auto." };
    }
    return { label: "Auto", icon: "lazy-auto", tone: "success", title: "Auto replies: answers are read aloud automatically. Click to switch to Manual (Play buttons)." };
  }

  function stopTargetBusy() {
    const call = state.call;
    if (call) {
      const sp = speechFor(call.sessionId);
      return !!(sp.speakingHere || sp.queuedHere);
    }
    return anySpeaking();
  }

  function voicePill() {
    changed.Version();
    if (state.health && stopTargetBusy()) {
      return { label: "Stop voice", icon: "lazy-stop", tone: "danger", title: "Lazy is speaking — click to stop" };
    }
    if (state.health === null) {
      return { label: "Voice offline", icon: "lazy-speaker-off", tone: "warning", title: "Lazy daemon isn't running on 127.0.0.1:" + port };
    }
    return state.health.enabled === false
      ? { label: "Voice off", icon: "lazy-speaker-off", title: "Automatic replies are off — click to turn them on. Calls and Play buttons still speak." }
      : { label: "Voice on", icon: "lazy-speaker", tone: "success", title: "Lazy reads replies aloud according to the reply mode — click to turn automatic voice off" };
  }

  async function onCallPill(props) {
    const call = state.call;
    const pid = props && props.sessionId ? String(props.sessionId) : null;
    if (call && pid && call.sessionId && pid !== call.sessionId) {
      await endCall("switched-session", true);
      await startCall(props);
      return;
    }
    if (!call) {
      await startCall(props);
      return;
    }
    if (call.phase === "listening") {
      await finishUtterance("pill");
      return;
    }
    if (call.phase === "handling") {
      say("One moment", "Lazy is working on your request.");
      return;
    }
    await interruptSpeaking();
  }

  async function onVoicePill() {
    const call = state.call;
    if (stopTargetBusy()) {
      if (call && call.phase === "speaking") {
        // Stop Lazy's speech and listen again right away (the agent keeps working).
        try {
          await callDaemon("/stop", "POST", { sessionID: call.sessionId, reason: "desktop-stop" });
        } catch (e) {}
        state.healthSig = "";
        await refreshHealth();
        call.speechSeen = false;
        call.speechDoneAt = 0;
        resumeListening(call);
        say("Stopped speaking", "Lazy is quiet and listening again. The agent keeps working.");
        return;
      }
      await stopSpeakingFor(call ? call.sessionId : null, false);
      return;
    }
    await toggleVoice();
  }

  // ---------- contributions ----------
  ctx.AddComposerPill({
    id: "call",
    order: 10,
    show: function () {
      return callPill();
    },
    run: function (props) {
      task.spawn(function () {
        return onCallPill(props);
      });
    },
  });

  ctx.AddComposerPill({
    id: "mode",
    order: 11,
    show: function () {
      return modePill();
    },
    run: function () {
      task.spawn(toggleMode);
    },
  });

  ctx.AddComposerPill({
    id: "voice",
    order: 12,
    show: function () {
      return voicePill();
    },
    run: function () {
      task.spawn(onVoicePill);
    },
  });

  ctx.AddSlot({
    id: "call-hud",
    at: "composer.before",
    order: 100,
    render: function (view, props) {
      const v = changed.Version();
      const tv = tick.Version();
      const call = state.call;
      if (!call) return null;
      const routedId = props && props.sessionId ? String(props.sessionId) : null;
      if (routedId && call.sessionId && routedId !== call.sessionId) return null;
      const version = [
        v,
        tv,
        call.phase,
        call.sessionId || "",
        call.heard ? 1 : 0,
        call.agentBusy ? 1 : 0,
        call.dictationOn ? 1 : 0,
        call.speechKind || "",
        call.lastQueued || "",
        (call.draftText || "").length,
        (call.lastReply || "").length,
        (call.lastUserText || "").length,
        modeGlobal(),
        voiceLabelForCall(),
        state.health ? "on" : "off",
      ].join("|");
      return view.Memo("lazy-call-hud", version, function () {
        return renderHud(view, props, call);
      });
    },
  });

  ctx.AddSlot({
    id: "message-actions",
    at: "session.message.footer",
    order: 30,
    render: function (view, props) {
      if (!props || !props.sessionId || !props.messageId) return null;
      if (props.completed === false) return null;
      const sid = String(props.sessionId);
      const mid = String(props.messageId);
      const st = messageSpeech(sid, mid);
      const version = [changed.Version(), sessionMode(sid), st.playing ? 1 : 0, st.queued ? 1 : 0, st.pending ? 1 : 0, state.health ? "on" : "off"].join("|");
      return view.Memo("lazy-msg-actions", version, function () {
        return renderMessageActions(view, sid, mid);
      });
    },
  });

  ctx.AddPanel({
    id: "lazy",
    title: "Lazy",
    description: "Voice copilot — talk, /lazy, /look, /brief, replay replies, switch auto/manual.",
    icon: "lazy-orb",
    order: 20,
    width: 380,
    mobile: { kind: "tab", title: "Lazy", icon: "lazy-orb", order: 20 },
    render: function (view, props) {
      const v = changed.Version();
      const tv = tick.Version();
      const sid = props && props.sessionId ? String(props.sessionId) : "";
      const turns = timelineTurns(sid);
      const call = state.call && (!sid || state.call.sessionId === sid) ? state.call : null;
      const version = [
        v,
        tv,
        sid,
        turnsSignature(turns),
        call ? call.phase + ":" + (call.draftText || "").length + ":" + (call.lastReply || "").length + ":" + (call.lastAgentText || "").length + ":" + (call.agentBusy ? 1 : 0) + ":" + (call.lastUserText || "").length : "idle",
        sessionBusy(sid) ? 1 : 0,
        state.lazyLog.length,
        state.lazyLog.length ? String(state.lazyLog[state.lazyLog.length - 1].text || "").length : 0,
        modeGlobal(),
        voiceLabelFor(sid),
        state.health ? "on" : "off",
        state.health && state.health.enabled === false ? "off" : "on",
        modelName(),
      ].join("|");
      return view.Memo("lazy-panel", version, function () {
        return renderPanel(view, props, turns);
      });
    },
  });

  ctx.AddMenuItem({
    menu: "session.message",
    id: "read-aloud",
    title: "Lazy: Read aloud",
    order: 50,
    when: function (messageId, context) {
      return !!(context && context.role === "assistant" && typeof context.text === "string" && context.text.trim());
    },
    run: function (messageId, context) {
      const ctxObj = context || {};
      const sid = ctxObj.sessionId ? String(ctxObj.sessionId) : state.call && state.call.sessionId ? String(state.call.sessionId) : "";
      const mid = ctxObj.messageId ? String(ctxObj.messageId) : String(messageId || "");
      const text = typeof ctxObj.text === "string" ? ctxObj.text.trim() : "";
      if (!sid || !mid) return;
      task.spawn(function () {
        return playMessage(sid, mid, text);
      });
    },
  });

  ctx.AddCommand({
    id: "jarvis-ask",
    title: "Lazy: Ask Lazy — question or task (/lazy)",
    description: "Talk to Lazy: ask about the current session or another one, read the last reply, or give an instruction that Lazy turns into a queued prompt for the agent. Never interrupts the agent.",
    keywords: "lazy jarvis ask talk question session progress goal queue agent slash",
    group: "Lazy",
    slash: { name: "lazy", arguments: true },
    run: function (input) {
      return runSlash("lazy", input);
    },
  });

  ctx.AddCommand({
    id: "jarvis-look",
    title: "Lazy: Look up a session or project (/look)",
    description: "Summarize the current session or one you name — status, last update, progress signals. Answered locally without touching the agent.",
    keywords: "lazy jarvis look session project progress status completed summary slash",
    group: "Lazy",
    slash: { name: "look", arguments: true },
    run: function (input) {
      return runSlash("look", input);
    },
  });

  ctx.AddCommand({
    id: "jarvis-brief",
    title: "Lazy: Brief the agent — goal or task (/brief)",
    description: "Lazy writes a structured goal/task prompt (with a 'Summary for Lazy' instruction) and queues it to the current agent. It waits behind current work and never interrupts.",
    keywords: "lazy jarvis brief goal task do queue agent prompt slash",
    group: "Lazy",
    slash: { name: "brief", arguments: true },
    run: function (input) {
      return runSlash("brief", input);
    },
  });

  ctx.AddCommand({
    id: "call",
    title: "Lazy: Voice call — Lazy mode (start / send now / interrupt)",
    description: "One click or the hotkey enters Lazy mode: built-in Hex dictation listens; Lazy answers questions, switches models/modes/files/sessions, queues prompts for the agent, and speaks only summaries. The agent is never interrupted on its own.",
    keywords: "lazy voice call talk hands-free hex dictate microphone conversation jarvis",
    group: "Lazy",
    bind: "mod+alt+l",
    run: function () {
      task.spawn(function () {
        return onCallPill(null);
      });
    },
  });

  ctx.AddCommand({
    id: "end-call",
    title: "Lazy: End Lazy mode (hang up)",
    description: "Stop listening and stop Lazy speaking for this session. The agent keeps working — End never interrupts it.",
    keywords: "lazy voice call hang up end stop lazy mode",
    group: "Lazy",
    run: function () {
      task.spawn(function () {
        return endCall("command");
      });
    },
  });

  ctx.AddCommand({
    id: "toggle-mode",
    title: "Lazy: Toggle Auto / Manual replies",
    description: "Auto reads replies aloud; Manual puts a Play button under every finished reply.",
    keywords: "lazy reply mode auto manual play button read aloud",
    group: "Lazy",
    run: function () {
      task.spawn(toggleMode);
    },
  });

  ctx.AddCommand({
    id: "toggle-voice",
    title: "Lazy: Toggle automatic voice",
    description: "Turn automatic spoken replies on or off. Calls and Play buttons still speak.",
    keywords: "lazy voice mute unmute read aloud tts speech",
    group: "Lazy",
    run: function () {
      task.spawn(toggleVoice);
    },
  });

  ctx.AddCommand({
    id: "stop-voice",
    title: "Lazy: Stop speaking",
    description: "Stop the current spoken reply immediately.",
    keywords: "lazy voice stop quiet silence",
    group: "Lazy",
    run: function () {
      task.spawn(function () {
        return stopSpeakingFor(null, false);
      });
    },
  });

  ctx.AddCommand({
    id: "cycle-voice",
    title: "Lazy: Cycle voice for this session",
    description: "Give the current session its own voice (system, Windows SAPI or Piper neural).",
    keywords: "lazy voice session piper sapi change",
    group: "Lazy",
    run: function () {
      task.spawn(cycleSessionVoice);
    },
  });

  ctx.AddCommand({
    id: "open-chat",
    title: "Lazy: Open Lazy chat",
    description: "Open the Lazy side panel: ChatGPT-style chat of this session, Play buttons, reply mode and voice controls.",
    keywords: "lazy panel chat voice copilot open ui",
    group: "Lazy",
    run: function () {
      try {
        if (Layout && typeof Layout.OpenPanel === "function") Layout.OpenPanel("lazy");
        else say("Lazy", "Panels aren't available in this window.");
      } catch (e) {}
    },
  });

  // ---------- subscriptions & loops ----------
  try {
    if (Composer.TextChanged && Composer.TextChanged.Connect) Composer.TextChanged.Connect(onTextChanged);
  } catch (e) {}
  try {
    if (Server && typeof Server.OnEvent === "function") {
      const sig = Server.OnEvent("session.");
      if (sig && sig.Connect) sig.Connect(onServerEvent);
    }
  } catch (e) {}
  try {
    if (Timeline && Timeline.Changed && Timeline.Changed.Connect) Timeline.Changed.Connect(refresh);
  } catch (e) {}
  try {
    if (Sessions && Sessions.Changed && Sessions.Changed.Connect) Sessions.Changed.Connect(refresh);
  } catch (e) {}
  try {
    if (App && App.ReducedMotionChanged && App.ReducedMotionChanged.Connect) App.ReducedMotionChanged.Connect(refresh);
  } catch (e) {}
  try {
    if (Sessions && Sessions.RoutedChanged && Sessions.RoutedChanged.Connect) {
      Sessions.RoutedChanged.Connect(function () {
        const call = state.call;
        if (!call || !call.sessionId) return;
        try {
          const routed = Sessions.Routed();
          const rid = routed && routed.id ? String(routed.id) : null;
          if (rid && rid !== call.sessionId) task.spawn(function () { return endCall("switched-session"); });
        } catch (e) {}
      });
    }
  } catch (e) {}

  // Animation loop on the host's cooperative task clock. Do NOT use setInterval/setTimeout:
  // the OpenCode plugin runtime only provides `task.wait` / `task.delay`, and touching a
  // missing global here used to abort setup before the plugin could show its pills.
  task.spawn(async function () {
    while (!state.disposed) {
      try {
        animTick();
      } catch (e) {}
      await task.wait(0.05);
    }
  });

  try {
    ctx.Disposing.Connect(function () {
      state.disposed = true;
      // Clean up an active call so the daemon doesn't keep forcing that session's speech.
      const call = state.call;
      if (call && call.sessionId) {
        try {
          void callDaemon("/call", "POST", { sessionID: call.sessionId, active: false });
        } catch (e) {}
      }
    });
  } catch (e) {}

  task.spawn(async function () {
    let tickCount = 0;
    while (!state.disposed) {
      await refreshHealth();
      await poll();
      tickCount++;
      const active = !!state.call;
      await task.wait(active ? 0.25 : 0.7);
      if (!active) await task.wait(0.4);
    }
  });
});
