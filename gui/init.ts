// Lazy — voice copilot for OpenCode Desktop (window half).
//
// A ChatGPT/Jarvis-style voice layer built on OpenCode's *built-in Hex dictation*:
//
//   Call → built-in Hex dictation listens and writes live into the composer (orb + waveform animation)
//        → when you pause (or click "Send now") Lazy calls `prompt.submit`;
//          OpenCode's dictation-aware submit finishes the transcript and sends it
//        → OpenCode works with the session's current model
//        → Lazy reads the reply with this session's voice (calls always speak automatically)
//        → when the reply has been spoken, dictation starts again automatically
//        → "Interrupt" cuts in; "End" or "Lazy, stop" hangs up.
//
// Outside a call, assistant replies follow the reply mode:
//   - Auto:   replies are read aloud automatically (per-session FIFO queue)
//   - Manual: every finished assistant reply gets a Play button in the timeline footer
//
// Extra surfaces:
//   - Composer pills: Call (contextual), Auto/Manual, Voice on/off
//   - "Lazy" side panel: ChatGPT-style chat of this session with per-reply Play buttons,
//     current model badge, mode + voice controls and the call orb
//   - Timeline message footer: Play reply / Replay / Stop under every assistant reply
//   - Context-menu action: Lazy: Read aloud
//
// Everything is session-scoped: one session's voice, queue, stop and call never touch another.
import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

const DEFAULT_PORT = 47654;
const SILENCE_MS = 2200; // pause in new words after which the turn is sent
const MIN_LISTEN_MS = 650; // never auto-send in the first moments of listening
const GRACE_AFTER_EXECUTION_MS = 800; // let TTS start after execution ends before listening again
const SEND_FALLBACK_MS = 2200; // prompt.submit didn't produce a submit → fallback
const IDLE_SILENCE_END_MS = 60000; // listening with no words at all → end the call
const WAVE_BARS = 28;
const PANEL_TURNS = 40;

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
  if (phase === "thinking") return RAW.blue;
  if (phase === "speaking") return RAW.green;
  if (phase === "sending") return RAW.amber2;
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
  try {
    Layout = ctx.GetService("Layout");
  } catch (e) {}
  try {
    Timeline = ctx.GetService("Timeline");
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
    pendingPlay: null, // { sessionId, messageId, at } while a manual Play request is in flight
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
  async function callDaemon(path, method, body) {
    try {
      const res = await Http.FetchAsync({
        url: base + path,
        method: method || "GET",
        json: body === undefined ? undefined : body,
        timeout: 8,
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

  // ---------- call state machine ----------
  function newCall(sessionId, directory) {
    return {
      sessionId: sessionId || null,
      directory: directory || "",
      phase: "listening", // listening | sending | thinking | speaking
      startedAt: now(),
      phaseAt: now(),
      lastTextAt: now(),
      baseText: "",
      lastSeenText: "",
      draftText: "",
      heard: false,
      turnActive: false,
      gotText: false,
      sentAt: 0,
      executionDoneAt: 0,
      fallbackTried: false,
      fallbackAt: 0,
      sendAttempts: 0,
      lastUserText: "",
      lastReply: "",
    };
  }

  function setPhase(call, phase) {
    call.phase = phase;
    call.phaseAt = now();
    refresh();
  }

  function armListening(call) {
    call.phase = "listening";
    call.phaseAt = now();
    call.lastTextAt = now();
    call.baseText = safeText();
    call.lastSeenText = call.baseText;
    call.draftText = call.baseText;
    call.heard = false;
    call.turnActive = false;
    call.gotText = false;
    call.fallbackTried = false;
    call.fallbackAt = 0;
    call.sendAttempts = 0;
    call.executionDoneAt = 0;
    refresh();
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
    // Only stop this session's speech — other sessions keep playing undisturbed.
    if (sessionId && speechFor(sessionId).any && (speechFor(sessionId).speakingHere || speechFor(sessionId).queuedHere)) {
      await stopSpeakingFor(sessionId, true);
    }
    const ok = Commands.Run("prompt.dictate");
    if (!ok) {
      warn("Voice call can't start", "OpenCode's built-in Hex dictation is unavailable. Check that Hex is running and dictation is enabled.");
      return;
    }
    state.call = newCall(sessionId, directory);
    armListening(state.call);
    await setCallState(sessionId, true);
    await refreshHealth();
    refresh();
    say("Lazy is listening", "Speak naturally — pause and Lazy sends it. Say “Lazy, stop” or click End to hang up.");
    announce("Lazy is listening.");
  }

  async function endCall(reason, quiet) {
    const call = state.call;
    if (!call) return;
    const wasPhase = call.phase;
    const turnActive = call.turnActive;
    const sid = call.sessionId;
    state.call = null;
    refresh();
    // If Hex dictation is listening, stop it (built-in toggle: finishes without sending).
    // During "sending" the built-in submit already finishes dictation, so don't toggle it again.
    if (wasPhase === "listening") {
      try {
        Commands.Run("prompt.dictate");
      } catch (e) {}
    }
    // Stop Lazy speech for this session only (never other sessions' audio).
    try {
      await callDaemon("/stop", "POST", sid ? { sessionID: sid, reason: "call-ended" } : { reason: "call-ended" });
    } catch (e) {}
    if (sid) {
      try {
        await callDaemon("/call", "POST", { sessionID: sid, active: false });
      } catch (e) {}
    }
    // If OpenCode is still working on this turn, interrupt it.
    if (turnActive && wasPhase !== "sending") {
      try {
        Commands.Run("prompt.stop");
      } catch (e) {}
    }
    state.healthSig = "";
    await refreshHealth();
    if (!quiet) {
      if (reason === "switched-session") say("Call ended", "You switched sessions, so Lazy hung up. The transcript stays in the first session.");
      else if (reason === "no-speech") say("Call ended", "Nothing was heard for a while, so Lazy hung up.");
      else if (reason === "voice-stop") say("Call ended", "Lazy stopped because you asked.");
      else say("Call ended", "Transcript and replies stay in the session.");
    }
    announce("Call ended.");
    refresh();
  }

  async function sendNow(source) {
    const call = state.call;
    if (!call || call.phase !== "listening") return;
    const text = safeText();
    if (!text.trim()) {
      say("Nothing to send yet", source === "silence" ? "Hex is still listening." : "Say something first — Hex is still listening.");
      return;
    }
    if (voiceIntent(text) === "end") {
      await endCall("voice-stop");
      setComposerText("");
      refresh();
      return;
    }
    call.turnActive = true;
    call.fallbackTried = false;
    call.fallbackAt = 0;
    call.sendAttempts = 1;
    call.lastUserText = text.trim();
    call.lastReply = "";
    setPhase(call, "sending");
    // OpenCode's submit path is dictation-aware: while dictation listens, `prompt.submit`
    // finishes the transcript and sends it together (the same as pressing Enter).
    let ok = false;
    try {
      ok = Commands.Run("prompt.submit");
    } catch (e) {}
    if (!ok && call.sendAttempts <= 1) {
      call.sendAttempts = 2;
      try {
        Commands.Run("prompt.dictate"); // stop dictation; words land in the draft
        call.fallbackTried = true;
        call.fallbackAt = now();
      } catch (e) {}
    }
  }

  async function interruptAndTalk() {
    const call = state.call;
    if (!call || (call.phase !== "thinking" && call.phase !== "speaking")) return;
    try {
      await callDaemon("/stop", "POST", call.sessionId ? { sessionID: call.sessionId, reason: "barge-in" } : { reason: "barge-in" });
    } catch (e) {}
    if (call.turnActive) {
      try {
        Commands.Run("prompt.stop");
      } catch (e) {}
    }
    call.turnActive = false;
    call.executionDoneAt = now();
    state.healthSig = "";
    await refreshHealth();
    await task.wait(0.12);
    const ok = Commands.Run("prompt.dictate");
    if (!ok) {
      warn("Couldn't restart dictation", "OpenCode's built-in Hex dictation didn't start.");
      await endCall("dictate-failed", true);
      return;
    }
    armListening(call);
    say("Go ahead", "Lazy stopped — say what you want next.");
    announce("Lazy is listening.");
  }

  function autoListen() {
    const call = state.call;
    if (!call) return;
    const ok = Commands.Run("prompt.dictate");
    if (!ok) {
      warn("Dictation stopped", "OpenCode's Hex dictation didn't restart, so the call ended.");
      state.call = null;
      task.spawn(function () {
        return setCallState(call.sessionId, false);
      });
      refresh();
      return;
    }
    armListening(call);
  }

  // ---------- host signals ----------
  function onTextChanged(text) {
    const call = state.call;
    if (!call || call.phase !== "listening") return;
    const t = String(text == null ? "" : text);
    call.lastSeenText = t;
    call.draftText = t;
    call.lastTextAt = now();
    if (t !== call.baseText) call.heard = true;
    refresh();
  }

  function onSubmitted(ev) {
    const call = state.call;
    if (!call) return;
    const evSid = ev && (ev.sessionId || ev.sessionID) ? String(ev.sessionId || ev.sessionID) : null;
    if (evSid && call.sessionId && evSid !== call.sessionId) return; // another session's prompt
    if (call.phase === "listening" || call.phase === "sending") {
      call.turnActive = true;
      call.gotText = false;
      call.sentAt = now();
      call.executionDoneAt = 0;
      call.fallbackTried = false;
      if (!call.lastUserText) call.lastUserText = call.draftText.trim();
      setPhase(call, "thinking");
    }
  }

  function onServerEvent(ev) {
    if (!ev) return;
    const data = ev.data || {};
    const type = String(ev.type || "");
    const sid = data.sessionID || data.sessionId || null;
    // Cache every finished assistant text part for Play / Replay buttons (all sessions).
    if (type === "session.text.ended" && sid && data.assistantMessageID && typeof data.text === "string") {
      if (rememberMessageText(String(sid), String(data.assistantMessageID), data.text, data.ordinal ?? 0)) refresh();
    }
    const call = state.call;
    if (!call) return;
    if (call.sessionId && sid && String(sid) !== call.sessionId) return;
    if (type === "session.execution.started") {
      if (call.phase === "thinking" || call.phase === "speaking") {
        call.turnActive = true;
        refresh();
      }
      return;
    }
    if (type === "session.text.delta" || type === "session.text.ended") {
      if (type === "session.text.ended" && typeof data.text === "string" && data.text.trim()) {
        const part = data.text.trim();
        call.lastReply = call.lastReply && call.lastReply.indexOf(part) < 0 ? call.lastReply + "\n" + part : part;
      }
      if (call.phase === "thinking" || call.phase === "speaking") {
        call.gotText = true;
        if (call.phase === "thinking") setPhase(call, "speaking");
        else refresh();
      }
      return;
    }
    if (type === "session.execution.succeeded" || type === "session.execution.failed") {
      if (call.phase === "thinking" || call.phase === "speaking" || call.phase === "sending") {
        call.turnActive = false;
        call.executionDoneAt = now();
        refresh();
      }
      return;
    }
    if (type === "session.execution.interrupted") {
      if (call.phase === "thinking" || call.phase === "speaking" || call.phase === "sending") {
        call.turnActive = false;
        call.executionDoneAt = now();
        refresh();
      }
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

    const sp = speechFor(call.sessionId);

    if (call.phase === "listening") {
      // Poll is also a backup for TextChanged (and updates heard when Hex streams words).
      const text = safeText();
      if (text !== call.lastSeenText) {
        call.lastSeenText = text;
        call.draftText = text;
        call.lastTextAt = t;
      }
      if (text !== call.baseText) call.heard = true;
      if (call.heard && text.trim().length > 0 && t - call.phaseAt >= MIN_LISTEN_MS && t - call.lastTextAt >= SILENCE_MS) {
        await sendNow("silence");
        return;
      }
      if (!call.heard && t - call.phaseAt >= IDLE_SILENCE_END_MS) {
        await endCall("no-speech");
        return;
      }
      return;
    }

    if (call.phase === "sending") {
      const waited = t - call.phaseAt;
      if (waited >= SEND_FALLBACK_MS) {
        const text = safeText();
        if (!text.trim()) {
          // The composer cleared without a Submitted signal: treat the prompt as sent.
          call.turnActive = true;
          call.sentAt = t;
          call.executionDoneAt = 0;
          setPhase(call, "thinking");
          return;
        }
        if (call.sendAttempts >= 5) {
          warn("Couldn't send the prompt", "OpenCode didn't accept the submit. Click End and try again.");
          await endCall("send-failed", true);
          return;
        }
        if (!call.fallbackTried) {
          call.fallbackTried = true;
          call.fallbackAt = t;
          call.sendAttempts += 1;
          try {
            Commands.Run("prompt.dictate"); // stop dictation so the words land in the draft
          } catch (e) {}
        } else if (t - call.fallbackAt >= 650) {
          call.fallbackAt = t;
          call.sendAttempts += 1;
          try {
            Commands.Run("prompt.submit");
          } catch (e) {}
        }
      }
      return;
    }

    // thinking | speaking
    if (sp.speakingHere || sp.queuedHere) {
      if (call.phase === "thinking") {
        setPhase(call, "speaking");
        return;
      }
      // Still speaking: wait until this session's queue drains.
      return;
    }
    if (call.turnActive) return; // OpenCode still working / more text parts may come
    if (!call.executionDoneAt) {
      // Defensive: no execution event arrived, but the reply finished and audio is idle.
      if (call.gotText && t - call.sentAt > 2500) call.executionDoneAt = t;
      else return;
    }
    const doneFor = t - call.executionDoneAt;
    if (doneFor >= GRACE_AFTER_EXECUTION_MS && !sp.speakingHere && !sp.queuedHere) {
      autoListen();
    }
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
        v = phase === "thinking" || phase === "sending" ? 0.3 + 0.18 * Math.sin(x * 7) : 0.45 + 0.3 * Math.sin(x * Math.PI);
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
    const idx = call.phase === "thinking" ? 1 : call.phase === "speaking" ? 2 : 0;
    const labels = ["Listen", "Think", "Speak"];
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
      if (call.heard && call.draftText.trim() && !reducedMotion()) {
        const remain = Math.max(1, Math.ceil((SILENCE_MS - (now() - call.lastTextAt)) / 1000));
        return { title: "Listening…", sub: "Got it — pause and I'll send it, or click Send now.", hint: "Auto-send in " + remain + "s", color: RAW.amber };
      }
      return {
        title: "Listening…",
        sub: "Speak naturally — Hex is writing your words.",
        hint: offline ? "Daemon offline" : "Built-in Hex dictation",
        color: RAW.amber,
      };
    }
    if (call.phase === "sending") {
      return { title: "Sending…", sub: "Handing your words to " + model + "…", hint: "One moment", color: RAW.amber2 };
    }
    if (call.phase === "thinking") {
      return {
        title: "Thinking…",
        sub: offline ? "OpenCode is working on it. Lazy daemon is offline — start it to hear the answer." : model + " is working on it — reading context and running tools.",
        hint: "Interrupt to talk over it",
        color: RAW.blue,
      };
    }
    return {
      title: offline ? "Replying…" : "Speaking…",
      sub: offline ? "Lazy daemon is offline — start it to hear the reply." : "Lazy is reading the reply aloud. Interrupt to cut in.",
      hint: "Interrupt to talk over it",
      color: offline ? RAW.blue : RAW.green,
    };
  }

  function renderHudChat(call, accentRaw, COL, t, reduced) {
    const nodes = [];
    const live = String(call.draftText || "").trim();
    const userText = call.phase === "listening" ? live : call.lastUserText || live;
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
              ui.text(userText || "Say something — Hex writes it here.", {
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
    if (reply || call.phase === "thinking" || call.phase === "sending") {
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
          ui.text("Working on it…", { key: "lazy-thinking-text", size: 12, color: COL.muted, noWrap: true }),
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
      renderOrb(t, accentRaw, reduced, 46, "lazy-hud", { calm: call.phase === "thinking" || call.phase === "sending" }),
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
    let actionHelp = "Send what you said right now";
    let actionPrimary = true;
    let actionIcon = "lazy-send";
    let actionDisabled = false;
    let action = function () {
      return sendNow("hud");
    };
    if (call.phase === "sending") {
      actionLabel = "Sending…";
      actionHelp = "Finishing your words and sending";
      actionPrimary = false;
      actionIcon = "lazy-send";
      actionDisabled = true;
      action = function () {};
    } else if (call.phase === "thinking" || call.phase === "speaking") {
      actionLabel = "Interrupt";
      actionHelp = "Stop Lazy and talk over it";
      actionPrimary = false;
      actionIcon = "lazy-stop";
      action = interruptAndTalk;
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
        help: "End the call and stop Lazy speaking",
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

  function panelStatus(call, offline) {
    if (call) {
      if (call.phase === "listening") return { title: "Listening…", sub: call.heard && call.draftText.trim() ? "Pause to send, or click Send now." : "Speak naturally — Hex writes into the composer.", raw: RAW.amber };
      if (call.phase === "sending") return { title: "Sending…", sub: "Handing your words to " + modelShort() + "…", raw: RAW.amber2 };
      if (call.phase === "thinking") return { title: "Thinking…", sub: modelShort() + " is working on it.", raw: RAW.blue };
      return { title: offline ? "Replying…" : "Speaking…", sub: "Lazy is reading the reply aloud.", raw: RAW.green };
    }
    if (offline) return { title: "Daemon offline", sub: "Start it with `lazy daemon start` to hear replies.", raw: RAW.coral };
    if (anySpeaking()) {
      const cur = state.health && state.health.current;
      return { title: "Speaking…", sub: cur && cur.source === "manual" ? "Lazy is playing a reply you picked." : "Lazy is reading a reply aloud.", raw: RAW.green };
    }
    return { title: "Ready", sub: "Talk with your voice or click Play under any reply.", raw: RAW.amber };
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
    const status = panelStatus(call, offline);
    const accentRaw = status.raw;
    const accent = hex(accentRaw);
    const voice = voiceLabelFor(sid);

    // --- hero card ---
    const heroChildren = [];
    heroChildren.push(
      ui.row({ key: "lazy-panel-head", align: "center", gap: 10 }, [
        renderOrb(t, accentRaw, reduced, 42, "lazy-panel-orb", { calm: !!call && (call.phase === "thinking" || call.phase === "sending") }),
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
          help: "Lazy uses the model selected in the composer for this session.",
          icon: "lazy-spark",
          fill: COL.panel2,
          border: COL.lineSoft,
          textColor: COL.muted,
          iconColor: COL.blue,
          onPress: function () {
            say("Model: " + (modelName() || "current session model"), "Lazy talks through this session's composer, so it always uses the model selected here.");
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
    const callLabel = !call ? (state.call ? "Call busy" : "Start call") : call.phase === "listening" ? "Send now" : call.phase === "sending" ? "Sending…" : "Interrupt";
    const callIcon = !call ? "lazy-mic" : call.phase === "listening" ? "lazy-send" : call.phase === "sending" ? "lazy-send" : "lazy-stop";
    const callDisabled = !!call && call.phase === "sending";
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
          help: !call ? "Start a hands-free voice call in this session" : call.phase === "listening" ? "Send what you said now" : call.phase === "sending" ? "Sending…" : "Stop Lazy and talk over it",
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
              help: "End the call and stop Lazy speaking",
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
    if (!trimmed.length) {
      feedChildren.push(
        ui.col({ key: "lazy-panel-empty", grow: 1, center: true, gap: 10, py: 26, px: 14 }, [
          renderOrb(t, RAW.amber, reduced, 72, "lazy-panel-empty", { calm: true }),
          ui.text("Talk to this session like Jarvis.", { key: "lazy-empty-title", size: 15, weight: "bold", color: COL.ink, textAlign: "center", wrap: true }),
          ui.text("Click Start call and speak. Lazy uses built-in Hex dictation, sends with the current model, and reads the reply aloud — with Play buttons when you prefer manual mode.", {
            key: "lazy-empty-sub",
            size: 12,
            color: COL.muted,
            lineHeight: 17,
            textAlign: "center",
            maxLines: 5,
            wrap: true,
          }),
        ]),
      );
    } else {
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
      ui.text("Call uses the composer's model", { key: "lazy-panel-foot-model", size: 10, color: COL.dim, noWrap: true }),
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
        title: "Start a Lazy voice call — Hex listens, Lazy speaks the reply",
      };
    }
    if (call.phase === "listening") {
      return { label: "Send now", icon: "lazy-send", tone: "accent", title: "Send what you said now (or simply pause and it sends itself)" };
    }
    if (call.phase === "sending") {
      return { label: "Sending…", icon: "lazy-send", tone: "accent", title: "Finishing dictation and sending the prompt" };
    }
    return { label: "Interrupt", icon: "lazy-stop", tone: "warning", title: "Stop Lazy and the current turn, then talk again" };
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
      await sendNow("pill");
      return;
    }
    if (call.phase === "sending") {
      say("Still sending…", "One moment — the words are on their way.");
      return;
    }
    await interruptAndTalk();
  }

  async function onVoicePill() {
    const call = state.call;
    if (stopTargetBusy()) {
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
        call.turnActive ? 1 : 0,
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
    description: "Voice copilot — talk, replay replies, switch auto/manual.",
    icon: "lazy-orb",
    order: 20,
    width: 380,
    mobile: "tab",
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
        call ? call.phase + ":" + (call.draftText || "").length + ":" + (call.lastReply || "").length : "idle",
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
    id: "call",
    title: "Lazy: Voice call (start / send now / interrupt)",
    description: "One button for a Jarvis-style call: built-in Hex dictation listens, Lazy speaks with the current model, and listens again. Click again to send or interrupt.",
    keywords: "lazy voice call talk hands-free hex dictate microphone conversation jarvis",
    group: "Lazy",
    run: function () {
      task.spawn(function () {
        return onCallPill(null);
      });
    },
  });

  ctx.AddCommand({
    id: "end-call",
    title: "Lazy: End voice call",
    description: "Hang up: stop dictation, stop Lazy speaking for this session and interrupt the running turn.",
    keywords: "lazy voice call hang up end stop",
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
    if (Composer.Submitted && Composer.Submitted.Connect) Composer.Submitted.Connect(onSubmitted);
  } catch (e) {}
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

  const animTimer = setInterval(animTick, 50);

  try {
    ctx.Disposing.Connect(function () {
      state.disposed = true;
      clearInterval(animTimer);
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
