// Speech engines for Lazy.
//  - SapiEngine: Windows built-in System.Speech via a persistent PowerShell worker.
//  - CommandEngine: macOS `say` / Linux `spd-say` or `espeak` fallback (utilitarian).
// Both emit: ready, started, done, cancelled, jobError, exit, and expose
// ready/voices/kind + speak(job), stop(), dispose().
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PS1 = path.join(__dirname, "..", "daemon", "worker.ps1");

function asArray(value) {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string" && value) return [value];
  return [];
}

function powershellPath() {
  const ps = process.env.LAZY_POWERSHELL ?? process.env.OPENCODE_VOICE_POWERSHELL;
  if (ps) return ps;
  const root = process.env.SystemRoot || "C:\\Windows";
  const full = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return fs.existsSync(full) ? full : "powershell.exe";
}

export class SapiEngine extends EventEmitter {
  kind = "windows-sapi";
  ready = false;
  voices = [];

  constructor({ log = () => {} } = {}) {
    super();
    this.log = log;
    this.child = null;
    this.disposed = false;
    this.restartTimer = null;
    this.restartDelay = 400;
  }

  start() {
    if (this.disposed) return;
    this.ready = false;
    const child = spawn(
      powershellPath(),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", WORKER_PS1],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    this.child = child;
    this.stderrTail = "";

    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        this.log(`speech worker: ignoring non-JSON output: ${trimmed.slice(0, 160)}`);
        return;
      }
      switch (msg.event) {
        case "ready":
          this.ready = true;
          this.voices = asArray(msg.voices);
          this.log(`speech worker ready (voices: ${this.voices.join(", ") || "none"})`);
          this.emit("ready", { voices: this.voices });
          break;
        case "voices":
          this.voices = asArray(msg.voices);
          this.emit("voices", { voices: this.voices });
          break;
        case "started":
          this.emit("started", { id: String(msg.id), voice: msg.voice ? String(msg.voice) : undefined });
          break;
        case "done":
          this.emit("done", { id: String(msg.id) });
          break;
        case "cancelled":
          this.emit("cancelled", { id: String(msg.id) });
          break;
        case "error":
          this.emit("jobError", { id: msg.id == null ? null : String(msg.id), message: String(msg.message || "speech error") });
          break;
        case "fatal":
          this.log(`speech worker fatal: ${msg.message}`);
          break;
      }
    });

    child.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-600);
    });

    const onGone = (why) => {
      if (this.child !== child) return;
      this.child = null;
      const wasReady = this.ready;
      this.ready = false;
      this.emit("exit", { reason: why, stderr: this.stderrTail.trim() });
      if (wasReady) this.log(`speech worker exited (${why})${this.stderrTail.trim() ? `: ${this.stderrTail.trim().split(/\r?\n/).pop()}` : ""}`);
      if (!this.disposed) {
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          this.start();
        }, this.restartDelay);
        if (this.restartTimer.unref) this.restartTimer.unref();
      }
    };
    child.on("error", (err) => {
      this.log(`speech worker spawn error: ${err.message}`);
      onGone("spawn error");
    });
    child.on("exit", (code, signal) => onGone(signal ? `signal ${signal}` : `code ${code}`));
  }

  #send(payload) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(JSON.stringify(payload) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  speak({ id, text, voice, rate, volume }) {
    if (!this.ready) return false;
    return this.#send({
      cmd: "speak",
      id: String(id),
      b64: Buffer.from(String(text), "utf8").toString("base64"),
      voice: voice || "",
      rate: Number.isFinite(rate) ? rate : 0,
      volume: Number.isFinite(volume) ? volume : 100,
    });
  }

  stop() {
    this.#send({ cmd: "stop" });
  }

  refreshVoices() {
    this.#send({ cmd: "voices" });
  }

  dispose() {
    this.disposed = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const child = this.child;
    this.child = null;
    this.ready = false;
    if (!child) return;
    try {
      if (child.stdin && !child.stdin.destroyed) child.stdin.write(JSON.stringify({ cmd: "quit" }) + "\n");
    } catch {}
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
    }, 400);
    if (timer.unref) timer.unref();
  }
}

export class CommandEngine extends EventEmitter {
  voices = [];

  constructor({ log = () => {} } = {}) {
    super();
    this.log = log;
    this.kind = "command";
    this.ready = false;
    this.bin = null;
    this.child = null;
    this.stopping = false;
  }

  start() {
    if (process.platform === "darwin") {
      this.bin = "say";
      this.kind = "macos-say";
      try {
        const res = spawnSync("say", ["-v", "?"], { encoding: "utf8", windowsHide: true });
        const names = [];
        for (const line of String(res.stdout || "").split(/\r?\n/)) {
          const m = line.match(/^(.+?)\s{2,}[a-z]{2}_[A-Z]{2}\s/);
          if (m) names.push(m[1].trim());
        }
        this.voices = names;
      } catch {}
    } else {
      const candidates = ["spd-say", "espeak-ng", "espeak"];
      for (const c of candidates) {
        if (which(c)) {
          this.bin = c;
          break;
        }
      }
      this.kind = this.bin || "none";
    }
    if (!this.bin) {
      this.ready = false;
      this.log("no local speech engine found (install espeak-ng or spd-say)");
      return;
    }
    this.ready = true;
    setImmediate(() => this.emit("ready", { voices: this.voices }));
  }

  speak({ id, text, voice, rate }) {
    if (!this.ready || !this.bin) return false;
    this.stopping = false;
    let args;
    if (this.bin === "say") {
      const wpm = Math.min(420, Math.max(90, 185 + (Number(rate) || 0) * 15));
      args = ["-r", String(wpm)];
      if (voice) args.push("-v", voice);
      args.push(String(text));
    } else if (this.bin === "spd-say") {
      args = ["-w", "-r", String(Math.min(100, Math.max(-100, (Number(rate) || 0) * 10))), String(text)];
    } else {
      args = ["-s", String(Math.min(450, Math.max(80, 175 + (Number(rate) || 0) * 15))), String(text)];
    }
    let child;
    try {
      child = spawn(this.bin, args, { stdio: "ignore", windowsHide: true });
    } catch (err) {
      this.emit("jobError", { id: String(id), message: err.message });
      return true;
    }
    this.child = child;
    this.emit("started", { id: String(id), voice });
    child.on("error", (err) => {
      if (this.child === child) this.child = null;
      this.emit("jobError", { id: String(id), message: err.message });
    });
    child.on("close", () => {
      if (this.child === child) this.child = null;
      this.emit(this.stopping ? "cancelled" : "done", { id: String(id) });
    });
    return true;
  }

  stop() {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    try {
      child.kill();
    } catch {}
  }

  refreshVoices() {}

  dispose() {
    this.stop();
  }
}

function which(bin) {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, bin);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {}
  }
  return null;
}

// ---------------------------------------------------------------------------
// PiperEngine: optional local neural TTS.
// Uses the piper-tts wheel installed in <root>/tts/venv and ONNX voices in
// <root>/tts/voices/<file>.onnx (+ .onnx.json). Each utterance is synthesised
// to a temp WAV, then played with ffplay (killed to cancel). Fully offline.
// ---------------------------------------------------------------------------
const PIPER_META = {
  amy: { gender: "female", label: "Amy · Piper neural (female, en-US)" },
  ryan: { gender: "male", label: "Ryan · Piper neural (male, en-US)" },
};

export class PiperEngine extends EventEmitter {
  kind = "piper-local";
  ready = false;
  available = false;
  voices = [];

  constructor({ rootDir, extraRoots = [], log = () => {} } = {}) {
    super();
    this.rootDir = rootDir || path.resolve(__dirname, "..");
    this.log = log;
    // Candidate homes for Piper: extra roots (e.g. <dataDir>/piper) first, then <root>/tts.
    // Each holds voices/<name>.onnx(+.json) and venv/ with piper-tts installed.
    this.candidates = [...extraRoots, path.join(this.rootDir, "tts")];
    this.voicesDir = "";
    this.python = "";
    this.child = null;
    this.playChild = null;
    this.wav = null;
    this.stopping = false;
  }

  start() {
    this.voices = [];
    this.voicesDir = "";
    this.python = "";
    for (const base of this.candidates) {
      const vd = path.join(base, "voices");
      const py =
        process.platform === "win32" ? path.join(base, "venv", "Scripts", "python.exe") : path.join(base, "venv", "bin", "python");
      if (fs.existsSync(vd) && fs.existsSync(py)) {
        this.voicesDir = vd;
        this.python = py;
        break;
      }
    }
    if (!this.voicesDir) {
      this.available = false;
      this.ready = false;
      return;
    }
    try {
      const files = fs.readdirSync(this.voicesDir).filter((f) => f.toLowerCase().endsWith(".onnx"));
      for (const file of files.sort()) {
        const modelPath = path.join(this.voicesDir, file);
        const configPath = `${modelPath}.json`;
        if (!fs.existsSync(configPath)) continue;
        // en_US-amy-medium.onnx -> locale en_US, name amy, quality medium
        const m = file.replace(/\.onnx$/i, "").match(/^([a-z]{2}_[A-Z]{2})-(.+?)-(x_low|low|medium|high)$/);
        const name = m ? m[2] : file.replace(/\.onnx$/i, "");
        const quality = m ? m[3] : "custom";
        const meta = PIPER_META[name] || { gender: null, label: `${name} · Piper neural (${quality})` };
        this.voices.push({
          id: `piper:${name}`,
          name,
          quality,
          gender: meta.gender,
          label: meta.label,
          modelPath,
          configPath,
        });
      }
    } catch {
      this.voices = [];
    }
    this.available = this.voices.length > 0 && fs.existsSync(this.python);
    this.ready = this.available;
    if (this.available) {
      this.log(`piper ready (voices: ${this.voices.map((v) => v.id).join(", ")})`);
      setImmediate(() => this.emit("ready", { voices: this.voices.map((v) => v.id) }));
    } else if (this.voices.length > 0) {
      this.log(`piper voices found but python venv missing under ${this.voicesDir}`);
    }
  }

  speak({ id, text, voice, rate, volume }) {
    if (!this.ready) return false;
    const v = this.voices.find((x) => x.name === voice) || this.voices[0];
    if (!v) return false;
    this.stopping = false;
    const wav = path.join(os.tmpdir(), `lazy-piper-${process.pid}-${id}.wav`);
    this.wav = wav;
    const lengthScale = Math.min(2.0, Math.max(0.55, 1 / (1 + (Number(rate) || 0) * 0.06)));
    const args = [
      "-m",
      "piper",
      "-m",
      v.modelPath,
      "-c",
      v.configPath,
      "-f",
      wav,
      "--length-scale",
      lengthScale.toFixed(3),
      "--sentence-silence",
      "0.25",
    ];
    const cleanup = () => {
      try {
        fs.rmSync(wav, { force: true });
      } catch {}
    };
    let synth;
    try {
      synth = spawn(this.python, args, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    } catch (err) {
      this.emit("jobError", { id: String(id), message: err.message });
      return true;
    }
    this.child = synth;
    let errText = "";
    synth.stderr.on("data", (c) => {
      errText = (errText + String(c)).slice(-600);
    });
    synth.on("error", (err) => {
      if (this.child === synth) this.child = null;
      cleanup();
      this.emit("jobError", { id: String(id), message: `piper failed to start: ${err.message}` });
    });
    synth.on("close", (code) => {
      if (this.child === synth) this.child = null;
      if (this.stopping) {
        cleanup();
        this.emit("cancelled", { id: String(id) });
        return;
      }
      if (code !== 0 || !fs.existsSync(wav)) {
        cleanup();
        const tail = errText.trim().split(/\r?\n/).filter(Boolean).pop() || "";
        this.emit("jobError", { id: String(id), message: `piper synthesis failed (exit ${code})${tail ? `: ${tail.slice(0, 200)}` : ""}` });
        return;
      }
      const vol = Math.max(0, Math.min(100, Math.round(Number(volume) || 0)));
      let play;
      try {
        play = spawn("ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet", "-volume", String(vol), "-i", wav], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch (err) {
        cleanup();
        this.emit("jobError", { id: String(id), message: `ffplay failed to start: ${err.message}` });
        return;
      }
      this.playChild = play;
      this.emit("started", { id: String(id), voice: v.id });
      play.on("error", (err) => {
        if (this.playChild === play) this.playChild = null;
        cleanup();
        this.emit("jobError", { id: String(id), message: `ffplay failed to start: ${err.message}` });
      });
      play.on("close", () => {
        if (this.playChild === play) this.playChild = null;
        cleanup();
        this.emit(this.stopping ? "cancelled" : "done", { id: String(id) });
      });
    });
    try {
      synth.stdin.write(String(text) + "\n");
      synth.stdin.end();
    } catch {}
    return true;
  }

  stop() {
    if (!this.child && !this.playChild) {
      this.stopping = false;
      return;
    }
    this.stopping = true;
    try {
      this.child?.kill();
    } catch {}
    try {
      this.playChild?.kill();
    } catch {}
  }

  refreshVoices() {}

  dispose() {
    this.stopping = true;
    try {
      this.child?.kill();
    } catch {}
    try {
      this.playChild?.kill();
    } catch {}
    if (this.wav) {
      try {
        fs.rmSync(this.wav, { force: true });
      } catch {}
    }
    this.ready = false;
  }
}

export function createEngine(opts = {}) {
  if (process.platform === "win32") return new SapiEngine(opts);
  return new CommandEngine(opts);
}
