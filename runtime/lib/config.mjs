// Shared paths, defaults and config persistence for Lazy (voice copilot for OpenCode).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const APP = "lazy";
export const VERSION = "4.2.0";
export const DEFAULT_PORT = 47654;
/** Folder name used before the Lazy rename (migrated on first run). */
const LEGACY_APP = "opencode-voice";

export const DEFAULTS = Object.freeze({
  enabled: true,
  speakMode: "auto", // "auto" = read replies aloud; "manual" = play button under each reply
  voice: "", // "" = system default SAPI voice; "piper:<name>" = Piper neural voice
  ttsEngine: "sapi", // "sapi" | "piper" (effective engine; derived from voice when piper:* is chosen)
  rate: 0, // -10..10
  volume: 100, // 0..100
  stripCode: true, // drop fenced code blocks before speaking
  announceCode: false, // say "Code block." where a block was dropped
  maxChars: 12000, // truncate very long responses
  idleExitMinutes: 30, // 0 = stay running forever
  chimes: true, // subtle synthesized presence chimes (start / end / notify / confirm)
  port: DEFAULT_PORT,
  // Per-session overrides: { [sessionID]: { voice?, rate?, volume?, speakMode? } }
  sessionPrefs: {},
});

/** Read an environment variable, accepting the old pre-rename name as a fallback. */
export function envValue(name) {
  const legacy = { HOME: "OPENCODE_VOICE_HOME", PORT: "OPENCODE_VOICE_PORT", DAEMON: "OPENCODE_VOICE_DAEMON", NODE: "OPENCODE_VOICE_NODE", POWERSHELL: "OPENCODE_VOICE_POWERSHELL", HEX: "OPENCODE_VOICE_HEX", SERVICE_JSON: "OPENCODE_VOICE_SERVICE_JSON" }[name];
  const value = process.env["LAZY_" + name] ?? (legacy ? process.env[legacy] : undefined);
  return value === undefined || value === "" ? undefined : value;
}

function baseDataDir(home) {
  if (process.platform === "win32") {
    return path.join(home || process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), APP);
  }
  return path.join(home || process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), APP);
}

export function dataDir() {
  const override = envValue("HOME");
  if (override) return path.resolve(override);
  return baseDataDir();
}

/** Pre-rename data folder (only used for one-time migration of config + Piper). */
export function legacyDataDir() {
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), LEGACY_APP);
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), LEGACY_APP);
}

export function configPath() {
  return path.join(dataDir(), "config.json");
}

export function logPath() {
  return path.join(dataDir(), "lazy.log");
}

let migrated = false;
/** Create the data folder. On the very first Lazy run, bring over the old config and Piper install. */
export function ensureDataDir() {
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  if (migrated || envValue("HOME")) return;
  migrated = true;
  try {
    const legacy = legacyDataDir();
    if (legacy === dir || !fs.existsSync(legacy)) return;
    const oldConfig = path.join(legacy, "config.json");
    if (!fs.existsSync(configPath()) && fs.existsSync(oldConfig)) {
      fs.copyFileSync(oldConfig, configPath());
    }
    const oldPiper = path.join(legacy, "piper");
    const newPiper = path.join(dir, "piper");
    if (process.platform === "win32" && fs.existsSync(oldPiper) && !fs.existsSync(newPiper)) {
      try {
        fs.symlinkSync(oldPiper, newPiper, "junction");
      } catch {}
    }
  } catch {}
}

export function resolvePort(config) {
  const raw = envValue("PORT") ?? config?.port ?? DEFAULT_PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
}

export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeSpeakMode(value) {
  return value === "manual" ? "manual" : value === "auto" ? "auto" : null;
}

/** Sanitize arbitrary session preference input into a valid map. */
export function normalizeSessionPrefs(input) {
  const out = {};
  if (!input || typeof input !== "object") return out;
  for (const [sid, p] of Object.entries(input)) {
    if (!sid || !p || typeof p !== "object") continue;
    const entry = {};
    if (Object.prototype.hasOwnProperty.call(p, "voice") && typeof p.voice === "string") entry.voice = p.voice.trim();
    if (p.rate != null && Number.isFinite(Number(p.rate))) entry.rate = clampInt(p.rate, -10, 10, 0);
    if (p.volume != null && Number.isFinite(Number(p.volume))) entry.volume = clampInt(p.volume, 0, 100, 100);
    const mode = normalizeSpeakMode(p.speakMode);
    if (mode) entry.speakMode = mode;
    if (Object.keys(entry).length) out[sid] = entry;
  }
  return out;
}

export function normalizeConfig(input = {}, base = DEFAULTS) {
  const merged = { ...DEFAULTS, ...base, ...input };
  return {
    enabled: merged.enabled !== false,
    speakMode: merged.speakMode === "manual" ? "manual" : "auto",
    voice: typeof merged.voice === "string" ? merged.voice.trim() : "",
    ttsEngine: merged.ttsEngine === "piper" ? "piper" : "sapi",
    rate: clampInt(merged.rate, -10, 10, 0),
    volume: clampInt(merged.volume, 0, 100, 100),
    stripCode: merged.stripCode !== false,
    announceCode: merged.announceCode === true,
    maxChars: clampInt(merged.maxChars, 200, 100000, 12000),
    idleExitMinutes: clampInt(merged.idleExitMinutes, 0, 1440, 30),
    chimes: merged.chimes !== false,
    port: clampInt(merged.port, 1, 65535, DEFAULT_PORT),
    sessionPrefs: normalizeSessionPrefs(merged.sessionPrefs),
  };
}

export function loadConfig() {
  try {
    const raw = fs.readFileSync(configPath(), "utf8");
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return normalizeConfig({});
  }
}

export function saveConfig(config) {
  ensureDataDir();
  const clean = normalizeConfig(config);
  const file = configPath();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
  return clean;
}
