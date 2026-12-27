// Speech-to-text through the locally installed Hex appliance (no cloud, no keys).
// Hex CLI: `hex transcribe <file>` prints the transcript; exit 4 = no speech.
import { spawn } from "node:child_process";

let hexCache = { at: 0, info: null };

function hexBin() {
  return process.env.LAZY_HEX || process.env.OPENCODE_VOICE_HEX || "hex";
}

/** Detect whether the Hex CLI is available. Cached for 30 s. Never throws. */
export function detectHex() {
  if (hexCache.info && Date.now() - hexCache.at < 30_000) return Promise.resolve(hexCache.info);
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let done = false;
    const finish = (info) => {
      if (done) return;
      done = true;
      hexCache = { at: Date.now(), info };
      resolve(info);
    };
    let child;
    try {
      child = spawn(hexBin(), ["--version"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return finish({ available: false, version: null, error: String(e?.message || e).slice(0, 200) });
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish({ available: false, version: null, error: "hex --version timed out" });
    }, 5000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", (e) => {
      clearTimeout(timer);
      finish({ available: false, version: null, error: `Hex not found: ${e.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const line = out.trim().split(/\r?\n/)[0] || null;
      if (code === 0) finish({ available: true, version: line, error: null });
      else finish({ available: false, version: null, error: (err || out || `hex --version exited ${code}`).trim().slice(0, 200) });
    });
  });
}

/**
 * Transcribe one audio file locally with `hex transcribe`.
 * Resolves { text, empty, exitCode }; rejects on real failures (or timeout).
 */
export function transcribeWithHex(filePath, { language, timeoutMs = 120_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const args = ["transcribe", filePath];
    if (language) args.push("--language", String(language));
    let child;
    try {
      child = spawn(hexBin(), args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      return reject(new Error(`Hex not available: ${err?.message || err}`));
    }
    let out = "";
    let err = "";
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(reject, new Error("Hex transcription timed out"));
    }, timeoutMs);
    const onAbort = () => {
      try {
        child.kill();
      } catch {}
      finish(reject, new Error("Hex transcription cancelled"));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", (e) => finish(reject, new Error(`Hex not available: ${e.message}`)));
    child.on("close", (code) => {
      const text = out.replace(/\r\n/g, "\n").trim();
      if (code === 4 || (code === 0 && !text)) return finish(resolve, { text: "", empty: true, exitCode: code ?? 0 });
      if (code !== 0) {
        const detail = (err || out).trim().replace(/\s+/g, " ").slice(0, 300);
        return finish(reject, new Error(`Hex transcription failed (exit ${code})${detail ? `: ${detail}` : ""}`));
      }
      finish(resolve, { text, empty: false, exitCode: 0 });
    });
  });
}
