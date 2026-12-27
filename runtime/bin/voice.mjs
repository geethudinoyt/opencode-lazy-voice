#!/usr/bin/env node
// Lazy command line: control the local voice + call daemon.
// Usage: lazy [command] [args]   (run `lazy help` for the list)
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  APP,
  VERSION,
  configPath,
  dataDir,
  loadConfig,
  logPath,
  resolvePort,
  saveConfig,
} from "../lib/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DAEMON = path.join(ROOT, "daemon", "daemon.mjs");
const BASE = `http://127.0.0.1:${resolvePort(loadConfig())}`;

const argv = process.argv.slice(2);
const JSON_OUT = argv.includes("--json");
const args = argv.filter((a) => a !== "--json");
const cmd = (args[0] || "status").toLowerCase();
const rest = args.slice(1);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function print(obj) {
  if (JSON_OUT) console.log(JSON.stringify(obj, null, 2));
  else console.log(obj);
}

async function request(method, pathname, body, timeoutMs = 1500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(BASE + pathname, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { ok: false, error: text };
    }
    return { status: res.status, ...json };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function health(timeoutMs = 900) {
  const r = await request("GET", "/health", undefined, timeoutMs);
  return r && r.ok ? r : null;
}

async function ensureDaemon() {
  let st = await health(700);
  if (st) return st;
  if (!fs.existsSync(DAEMON)) throw new Error(`daemon not found at ${DAEMON}`);
  const child = spawn(process.execPath, [DAEMON], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: ROOT,
    env: process.env,
  });
  child.on("error", () => {});
  child.unref();
  const deadline = Date.now() + 9000;
  while (Date.now() < deadline) {
    await sleep(150);
    st = await health(600);
    if (st) return st;
  }
  throw new Error(`daemon did not start. Run "lazy daemon run" in a terminal to see why, or check ${logPath()}`);
}

function formatStatus(st) {
  const lines = [];
  lines.push(`Lazy voice: ${st.enabled ? "ON" : "OFF"}  |  replies: ${(st.speakMode || "auto").toUpperCase()}${st.callSessionID ? "  |  IN CALL (" + st.callSessionID + ")" : ""}`);
  lines.push(`  daemon   : ${st.app} v${st.version} on 127.0.0.1:${st.port} (pid ${st.pid})`);
  const voice = st.configuredVoice ? st.configuredVoice : `system default${st.voice && st.voice !== "system default" ? ` (${st.voice})` : ""}`;
  lines.push(`  engine   : ${st.engine} (${st.engineReady ? "ready" : "starting"}) - ${st.voices && st.voices.length ? st.voices.join(", ") : "no voices listed"}`);
  if (st.stt) lines.push(`  stt      : ${st.stt.available ? "Hex " + String(st.stt.version || "").replace(/^hex\s*/i, "") + " (local, no cloud)" : "Hex unavailable" + (st.stt.error ? " - " + st.stt.error : "")}`);
  if (st.opencode) lines.push(`  opencode : ${st.opencode.connected ? "connected - v" + (st.opencode.version || "?") : "not connected"}`);
  lines.push(`  reply mode: ${st.speakMode || "auto"} (auto = read replies aloud, manual = Play button under each reply)`);
  lines.push(`  voice    : ${voice}; rate ${st.rate}; volume ${st.volume}`);
  if (st.current) {
    lines.push(`  speaking : #${st.current.id} (${st.current.chars} chars, ${st.current.source}${st.current.sessionID ? ", session " + st.current.sessionID : ""}) "${String(st.current.preview).slice(0, 60)}"`);
  } else {
    lines.push("  speaking : idle");
  }
  lines.push(`  queued   : ${st.queued}`);
  const s = st.stats || {};
  lines.push(`  totals   : ${s.spoken ?? 0} spoken, ${s.skipped ?? 0} skipped, ${s.stopped ?? 0} interrupted, ${s.errors ?? 0} errors`);
  const recent = (st.recent || []).slice(-5);
  if (recent.length) {
    lines.push("  recent   :");
    for (const r of recent) {
      lines.push(`    #${r.id} ${r.status.padEnd(9)} ${String(r.source).padEnd(8)} ${String(r.chars).padStart(4)} chars ${String(r.ms).padStart(6)} ms  "${String(r.preview).slice(0, 48)}"`);
    }
  }
  return lines.join("\n");
}

function setConfigFile(patch) {
  const cfg = loadConfig();
  return saveConfig({ ...cfg, ...patch });
}

async function waitForJob(id, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await health(800);
    if (!st) return { status: "daemon-gone" };
    const entry = (st.recent || []).find((r) => r.id === id);
    if (entry) return entry;
    if (!st.speaking && st.queued === 0 && st.current === null) {
      const again = (st.recent || []).find((r) => r.id === id);
      if (again) return again;
    }
    await sleep(120);
  }
  return { status: "timeout" };
}

async function speakAndWait(text, source) {
  const st = await ensureDaemon();
  const r = await request("POST", "/speak", { text, mode: "interrupt", force: true, source });
  if (!r || !r.ok) throw new Error(r?.error || "daemon refused the request");
  if (r.skipped) {
    print(`Skipped: ${r.skipped}`);
    return 0;
  }
  // Generous ceiling: measured SAPI pace is roughly 7-10 chars/sec including pauses.
  const estimated = 4000 + Math.round((r.chars || text.length) * 260);
  const entry = await waitForJob(r.id, estimated);
  if (JSON_OUT) print({ speak: r, result: entry, status: st });
  else {
    if (entry.status === "done") print(`Spoke #${r.id}: ${entry.chars} chars in ${(entry.ms / 1000).toFixed(1)}s (voice: ${entry.voice})`);
    else if (entry.status === "cancelled") print(`Stopped #${r.id} after ${entry.ms} ms`);
    else if (entry.status === "error") print(`Speech error: ${entry.detail || "unknown error"}`);
    else print(`No final status for #${r.id} yet (${entry.status}); it may still be speaking.`);
  }
  return entry.status === "done" ? 0 : 1;
}

function help() {
  print(`Lazy - local voice copilot for OpenCode  (v${VERSION})

Usage: lazy [--json] <command> [args]

Voice
  transcribe <file>          Transcribe a local audio file with Hex (wav, mp3, m4a, webm...).
  say <text...> [--wait]     Speak text now (interrupts current speech). --wait waits for completion.
  test [text...]             Speak a test sentence and wait; shows engine, voice and timing.
  stop                       Stop speaking and clear the queue.

Control
  status                     Show daemon, voice, queue and recent speech (default command).
  on | off | toggle          Turn automatic voice on or off (persists across restarts; off also stops speech).
  mode [auto|manual]         Automatic replies (read aloud) or manual (Play button under each reply).
  voices                     List installed local voices.
  voice [name]               Show or set the voice (partial names ok: "amy", "ryan" = Piper neural; "zira", "david" = Windows SAPI; "default" resets).
  rate [n]                   Show or set speech rate (-10..10, default 0).
  volume [n]                 Show or set volume (0..100, default 100).

Housekeeping
  config                     Show config file path and values.
  logs [n]                   Show last n lines (default 30) of the daemon log.
  where                      Show data, config and log paths.
  daemon start|stop|restart|status|run
                             Manage the background daemon ("run" stays in the foreground).
  help                       This text.

Notes
  - Everything is local: loopback HTTP on 127.0.0.1:${resolvePort(loadConfig())}, Hex for speech-to-text, SAPI/Piper for speech. No API keys, no cloud.
  - The daemon starts automatically on demand and exits after 30 idle minutes.
  - In OpenCode Desktop use the Call pill, the Lazy chat panel, or the /lazy command: /lazy on|off|mode <auto|manual>|status|stop|voice <name>|rate <n>|volume <n>|say <text>`);
}

async function main() {
  switch (cmd) {
    case "transcribe": {
      const file = rest[0];
      if (!file) throw new Error("usage: lazy transcribe <audio file>");
      if (!fs.existsSync(file)) throw new Error(`file not found: ${file}`);
      const ext = (path.extname(file).slice(1) || "wav").toLowerCase();
      if (!/^[a-z0-9]{1,5}$/.test(ext)) throw new Error("unsupported file extension");
      await ensureDaemon();
      const b64 = fs.readFileSync(file).toString("base64");
      const r = await request("POST", "/stt", { audioBase64: b64, format: ext }, 130000);
      if (!r) throw new Error("daemon did not respond");
      if (!r.ok) throw new Error(r.error || "transcription failed");
      if (JSON_OUT) print(r);
      else if (r.text) print(r.text);
      else print("(no speech heard)");
      return r.ok ? 0 : 1;
    }
    case "help":
    case "-h":
    case "--help":
      help();
      return 0;

    case "status":
    case "st": {
      const st = await health(1200);
      if (!st) {
        if (JSON_OUT) print({ ok: false, running: false, enabled: loadConfig().enabled });
        else print(`Lazy voice: daemon not running (saved setting: ${loadConfig().enabled ? "ON" : "OFF"}).\nIt starts automatically on demand - run "lazy on" or "lazy test".`);
        return 0;
      }
      if (JSON_OUT) print(st);
      else print(formatStatus(st));
      return 0;
    }

    case "on": {
      const st = await ensureDaemon();
      const r = await request("POST", "/config", { enabled: true });
      if (!r || !r.ok) throw new Error(r?.error || "could not enable voice mode");
      if (JSON_OUT) print(r.status);
      else print(`Voice mode is ON (voice: ${r.status.configuredVoice || "system default"}, rate ${r.status.rate}, volume ${r.status.volume}).`);
      return 0;
    }

    case "off": {
      const st = await health(700);
      if (st) {
        const r = await request("POST", "/config", { enabled: false });
        if (!r || !r.ok) throw new Error(r?.error || "could not disable voice mode");
        if (JSON_OUT) print(r.status);
        else print("Voice mode is OFF (speech stopped).");
      } else {
        const cfg = setConfigFile({ enabled: false });
        if (JSON_OUT) print({ ok: true, enabled: cfg.enabled, running: false });
        else print("Voice mode is OFF (daemon not running; saved setting updated).");
      }
      return 0;
    }

    case "toggle": {
      const st = await ensureDaemon();
      const next = !st.enabled;
      const r = await request("POST", "/config", { enabled: next });
      if (!r || !r.ok) throw new Error(r?.error || "could not toggle voice mode");
      if (JSON_OUT) print(r.status);
      else print(`Voice mode is ${next ? "ON" : "OFF"}.`);
      return 0;
    }

    case "mode": {
      const st = await ensureDaemon();
      const wanted = (rest[0] || "").toLowerCase();
      if (!wanted) {
        if (JSON_OUT) print({ speakMode: st.speakMode, sessionPrefs: st.sessionPrefs });
        else print(`Reply mode: ${st.speakMode || "auto"} (auto = read replies aloud, manual = Play button under each reply).`);
        return 0;
      }
      if (wanted !== "auto" && wanted !== "manual") throw new Error("usage: lazy mode [auto|manual]");
      const r = await request("POST", "/config", { speakMode: wanted });
      if (!r || !r.ok) throw new Error(r?.error || "could not set reply mode");
      if (JSON_OUT) print(r.status);
      else print(wanted === "manual" ? "Reply mode: MANUAL - click Play under any reply to hear it." : "Reply mode: AUTO - replies are read aloud automatically.");
      return 0;
    }

    case "say": {
      const wait = rest.includes("--wait");
      const text = rest.filter((a) => a !== "--wait").join(" ").trim();
      if (!text) throw new Error("usage: lazy say <text...>");
      if (wait) return await speakAndWait(text, "cli");
      await ensureDaemon();
      const res = await request("POST", "/speak", { text, mode: "interrupt", force: true, source: "cli" }, 5000);
      if (!res || !res.ok) throw new Error(res?.error || "daemon refused the request");
      if (JSON_OUT) print(res);
      else if (res.skipped) print(`Skipped: ${res.skipped}`);
      else print(`Speaking #${res.id} (${res.chars} chars).`);
      return 0;
    }

    case "test": {
      const text = rest.join(" ").trim() || "Lazy voice is working. This is a fully local text to speech test.";
      return await speakAndWait(text, "cli");
    }

    case "stop": {
      let r = await request("POST", "/stop", { reason: "cli" });
      if (!r) {
        await ensureDaemon();
        r = await request("POST", "/stop", { reason: "cli" });
      }
      if (!r || !r.ok) throw new Error(r?.error || "could not stop speech");
      if (JSON_OUT) print(r);
      else print(r.stopped || r.cleared ? `Stopped (cleared ${r.cleared} queued, interrupted: ${r.stopped ? "yes" : "no"}).` : "Nothing was speaking.");
      return 0;
    }

    case "voices": {
      const st = await ensureDaemon();
      const list = st.voices || [];
      if (JSON_OUT) print({ voices: list, active: st.configuredVoice, effective: st.voice });
      else {
        print(`Installed local voices (${st.engine}):`);
        for (const v of list) print(`  ${v === st.configuredVoice ? "*" : " "} ${v}${v === st.voice && !st.configuredVoice ? "  (system default)" : ""}`);
        if (!list.length) print("  (none reported)");
      }
      return 0;
    }

    case "voice": {
      const st = await ensureDaemon();
      const wanted = rest.join(" ").trim();
      if (!wanted) {
        if (JSON_OUT) print({ active: st.configuredVoice || "system default", effective: st.voice, voices: st.voices });
        else {
          print(`Active voice: ${st.configuredVoice || "system default"} (effective: ${st.voice})`);
          print(`Available: ${(st.voices || []).join(", ") || "none"}`);
        }
        return 0;
      }
      const r = await request("POST", "/config", { voice: wanted });
      if (!r) throw new Error("daemon did not respond");
      if (!r.ok) throw new Error(r.error || "could not set voice");
      if (JSON_OUT) print(r.status);
      else print(`Voice set to: ${r.status.configuredVoice || `system default (${r.status.voice})`}.`);
      return 0;
    }

    case "rate": {
      const st = await ensureDaemon();
      if (!rest.length) {
        if (JSON_OUT) print({ rate: st.rate });
        else print(`Speech rate: ${st.rate} (range -10..10)`);
        return 0;
      }
      const r = await request("POST", "/config", { rate: Number(rest[0]) });
      if (!r || !r.ok) throw new Error(r?.error || "could not set rate");
      if (JSON_OUT) print(r.status);
      else print(`Speech rate set to ${r.status.rate}.`);
      return 0;
    }

    case "volume": {
      const st = await ensureDaemon();
      if (!rest.length) {
        if (JSON_OUT) print({ volume: st.volume });
        else print(`Volume: ${st.volume} (range 0..100)`);
        return 0;
      }
      const r = await request("POST", "/config", { volume: Number(rest[0]) });
      if (!r || !r.ok) throw new Error(r?.error || "could not set volume");
      if (JSON_OUT) print(r.status);
      else print(`Volume set to ${r.status.volume}.`);
      return 0;
    }

    case "config": {
      const cfg = loadConfig();
      if (JSON_OUT) print({ path: configPath(), config: cfg });
      else print(`${configPath()}\n${JSON.stringify(cfg, null, 2)}`);
      return 0;
    }

    case "logs": {
      const n = Math.max(1, Math.min(500, Number(rest[0]) || 30));
      try {
        const lines = fs.readFileSync(logPath(), "utf8").trimEnd().split(/\r?\n/);
        print(lines.slice(-n).join("\n"));
      } catch {
        print(`No log yet at ${logPath()}`);
      }
      return 0;
    }

    case "where": {
      const info = { dataDir: dataDir(), config: configPath(), log: logPath(), daemon: DAEMON, url: BASE };
      if (JSON_OUT) print(info);
      else for (const [k, v] of Object.entries(info)) print(`${k.padEnd(8)}: ${v}`);
      return 0;
    }

    case "daemon": {
      const sub = (rest[0] || "status").toLowerCase();
      if (sub === "run") {
        const child = spawn(process.execPath, [DAEMON], { stdio: "inherit", cwd: ROOT });
        return await new Promise((resolve) => child.on("exit", (code) => resolve(code ?? 0)));
      }
      if (sub === "start") {
        const st = await ensureDaemon();
        if (JSON_OUT) print(st);
        else print(`Daemon running (pid ${st.pid}) on 127.0.0.1:${st.port}.`);
        return 0;
      }
      if (sub === "stop") {
        const st = await health(800);
        if (!st) {
          if (JSON_OUT) print({ ok: true, stopped: false, note: "not running" });
          else print("Daemon is not running.");
          return 0;
        }
        await request("POST", "/shutdown", {});
        for (let i = 0; i < 30; i++) {
          await sleep(100);
          if (!(await health(300))) break;
        }
        if (JSON_OUT) print({ ok: true, stopped: true, pid: st.pid });
        else print(`Daemon stopped (pid ${st.pid}).`);
        return 0;
      }
      if (sub === "restart") {
        const st = await health(800);
        if (st) {
          await request("POST", "/shutdown", {});
          for (let i = 0; i < 30; i++) {
            await sleep(100);
            if (!(await health(300))) break;
          }
        }
        const fresh = await ensureDaemon();
        if (JSON_OUT) print(fresh);
        else print(`Daemon restarted (pid ${fresh.pid}) on 127.0.0.1:${fresh.port}.`);
        return 0;
      }
      if (sub === "status") return await mainStatusOnly();
      throw new Error(`unknown daemon subcommand "${sub}" (use start|stop|restart|status|run)`);
    }

    default:
      throw new Error(`unknown command "${cmd}". Run "lazy help".`);
  }
}

async function mainStatusOnly() {
  const st = await health(1200);
  if (!st) {
    if (JSON_OUT) print({ ok: false, running: false });
    else print("Daemon is not running.");
    return 0;
  }
  if (JSON_OUT) print(st);
  else print(formatStatus(st));
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((err) => {
    console.error(`lazy: ${err?.message || err}`);
    process.exitCode = 1;
  });
