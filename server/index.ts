// Lazy - local voice copilot for OpenCode (server plugin).
// Listens to the session event stream and hands finished assistant text to the
// local Lazy daemon (127.0.0.1:47654), which reads it aloud or keeps it for the
// Play button depending on the reply mode (auto / manual). Per-session voices,
// FIFO ordering and call isolation live in the daemon.
// Also registers the /lazy command for control from inside OpenCode.
import { Plugin } from "@opencode/plugin"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { summarizeForSpeech } from "../lib/summarize.mjs"

const ID = "lazy"
const DEFAULT_PORT = 47654

const EVENT_TYPES = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.text.ended",
] as const

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function defaultDaemonPath(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url))
    // npm package layout: <pkg>/server/index.ts + <pkg>/runtime/daemon/daemon.mjs
    // dev repo layout:     <repo>/plugin/index.ts + <repo>/daemon/daemon.mjs
    const candidates = [
      path.resolve(here, "..", "runtime", "daemon", "daemon.mjs"),
      path.resolve(here, "..", "daemon", "daemon.mjs"),
    ]
    return candidates.find((c) => existsSync(c)) ?? candidates[candidates.length - 1]
  } catch {
    return "D:/games/roh/daemon/daemon.mjs"
  }
}

function resolveVoiceName(voices: string[], wanted: string): string | null {
  const w = wanted.trim().toLowerCase()
  if (!w) return ""
  if (w === "default" || w === "system" || w === "system default") return ""
  const exact = voices.find((v) => v.toLowerCase() === w)
  if (exact) return exact
  const partial = voices.filter((v) => v.toLowerCase().includes(w))
  if (partial.length === 1) return partial[0]
  return null
}

function env(name: string, legacy: string): string | undefined {
  return process.env["LAZY_" + name] ?? process.env[legacy]
}

export default Plugin.define({
  id: ID,
  async setup(ctx: any) {
    const options: Record<string, any> = ctx.options ?? {}
    const port = Number(options.port ?? env("PORT", "OPENCODE_VOICE_PORT") ?? DEFAULT_PORT) || DEFAULT_PORT
    const base = `http://127.0.0.1:${port}`
    const daemonPath = String(options.daemonPath ?? env("DAEMON", "OPENCODE_VOICE_DAEMON") ?? defaultDaemonPath())
    // By default a finished turn is summarised into one short spoken gist when the run
    // succeeds. Set options.stream = true to speak every finished text part instead.
    const speakEachPart = options.stream === true
    const announceFailures = options.announceFailures !== false
    let lastSpawnAt = 0

    function log(message: string) {
      try {
        console.error(`[${ID}] ${message}`)
      } catch {}
    }

    async function tryPost(pathname: string, body: unknown, timeoutMs = 4000): Promise<any | null> {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), timeoutMs)
      try {
        const res = await fetch(base + pathname, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        })
        if (!res.ok) return null
        return await res.json()
      } catch {
        return null
      } finally {
        clearTimeout(timer)
      }
    }

    async function tryGet(pathname: string, timeoutMs = 1500): Promise<any | null> {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), timeoutMs)
      try {
        const res = await fetch(base + pathname, { signal: ctrl.signal })
        if (!res.ok) return null
        return await res.json()
      } catch {
        return null
      } finally {
        clearTimeout(timer)
      }
    }

    function spawnDaemon() {
      if (Date.now() - lastSpawnAt < 4000) return
      lastSpawnAt = Date.now()
      if (!existsSync(daemonPath)) {
        log(`daemon not found at ${daemonPath}`)
        return
      }
      const node = String(options.nodePath ?? env("NODE", "OPENCODE_VOICE_NODE") ?? "node")
      try {
        const child = spawn(node, [daemonPath], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          cwd: path.dirname(path.dirname(daemonPath)),
          env: { ...process.env, LAZY_PORT: String(port) },
        })
        child.on("error", (err: any) => log(`spawn failed: ${err?.message ?? err}`))
        child.unref()
      } catch (err: any) {
        log(`spawn error: ${err?.message ?? err}`)
      }
    }

    // POST that starts the daemon on demand (for speak / config).
    async function post(pathname: string, body: unknown, timeoutMs = 4000): Promise<any | null> {
      const first = await tryPost(pathname, body, timeoutMs)
      if (first) return first
      spawnDaemon()
      let delay = 150
      for (let i = 0; i < 8; i++) {
        await sleep(delay)
        const r = await tryPost(pathname, body, timeoutMs)
        if (r) return r
        delay = Math.min(600, delay + 100)
      }
      return null
    }

    // GET that optionally starts the daemon on demand (for status / voices).
    async function get(pathname: string, ensure = false): Promise<any | null> {
      let r = await tryGet(pathname, 1200)
      if (r || !ensure) return r
      spawnDaemon()
      let delay = 150
      for (let i = 0; i < 8; i++) {
        await sleep(delay)
        r = await tryGet(pathname, 1200)
        if (r) return r
        delay = Math.min(600, delay + 100)
      }
      return null
    }

    async function speak(body: Record<string, unknown>) {
      // auto: true marks this as reply speech. The daemon skips it in manual mode
      // (the reply keeps its Play button instead) and during a call for sessions
      // other than the call's own session. Manual Play clicks never use auto.
      const r = await post("/speak", { auto: true, mode: "queue", ...body })
      if (!r) log("could not reach the local voice daemon")
      return r
    }

    // ---------- session event handling ----------
    // Lazy never steers or interrupts the agent: it only listens, queues prompts through
    // the API (see the Desktop plugin) and turns a finished turn into one short summary.
    const seen = new Set<string>()
    const pendingFinal = new Map<string, string[]>()

    async function speakSummary(sid: string, combined: string, eventID: string) {
      const summary = summarizeForSpeech(combined)
      if (!summary) return
      await speak({
        text: summary,
        sessionID: sid,
        eventID,
        source: "plugin",
        summary: true,
      })
    }

    async function handleEvent(ev: any) {
      const type = ev?.type
      const data = ev?.data ?? {}

      if (type === "session.execution.started") {
        const sid = data.sessionID
        if (!sid) return
        pendingFinal.delete(sid)
        // A new run begins: cut off speech still reading this session's previous answer.
        await tryPost("/stop", { sessionID: sid, reason: "new-execution" })
        return
      }

      if (type === "session.text.ended") {
        const sid = data.sessionID
        const mid = data.assistantMessageID
        const ordinal = data.ordinal ?? 0
        const text = typeof data.text === "string" ? data.text : ""
        if (!sid || !mid || !text.trim()) return
        const key = `${mid}:${ordinal}`
        if (seen.has(key)) return
        seen.add(key)
        if (seen.size > 500) {
          const first = seen.values().next().value
          if (first !== undefined) seen.delete(first)
        }
        if (speakEachPart) {
          // Optional live mode: summarise each text part as it finishes.
          await speakSummary(sid, text, String(ev.id ?? `part:${key}`))
          return
        }
        // Default: collect the turn's text parts; one concise summary is spoken when it ends.
        const list = pendingFinal.get(sid) ?? []
        list.push(text)
        pendingFinal.set(sid, list)
        return
      }

      if (type === "session.execution.succeeded") {
        const sid = data.sessionID
        if (!sid) return
        const list = pendingFinal.get(sid) ?? []
        pendingFinal.delete(sid)
        if (!speakEachPart && list.length) {
          await speakSummary(sid, list.join("\n\n"), `final:${sid}:${ev.id}`)
        }
        return
      }

      if (type === "session.execution.failed") {
        const sid = data.sessionID
        if (!sid) return
        pendingFinal.delete(sid)
        if (!announceFailures) return
        const detail = String(data?.error?.message ?? data?.error?.type ?? "").trim()
        const text = detail ? `The run failed. ${summarizeForSpeech(detail, { maxChars: 160 })}` : "The run failed."
        await speak({ text, sessionID: sid, eventID: `fail:${ev.id}`, source: "plugin", auto: true })
        return
      }

      if (type === "session.execution.interrupted") {
        const sid = data.sessionID
        if (!sid) return
        pendingFinal.delete(sid)
        await tryPost("/stop", { sessionID: sid, reason: "interrupted" })
      }
    }

    const abort = new AbortController()
    void (async () => {
      while (!abort.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ types: EVENT_TYPES as any, signal: abort.signal })) {
            if (abort.signal.aborted) break
            try {
              await handleEvent(event)
            } catch (err: any) {
              log(`event error: ${err?.message ?? err}`)
            }
          }
        } catch (err: any) {
          if (abort.signal.aborted) break
          log(`event stream error: ${err?.message ?? err}`)
          await sleep(1500)
        }
        if (!abort.signal.aborted) await sleep(500)
      }
    })()

    // ---------- /lazy command ----------
    async function runCommand(rawArgs: string) {
      let raw = String(rawArgs ?? "").trim()
      const prefix = raw.match(/^\/?lazyctl(?:\s+|$)/i)
      if (prefix) raw = raw.slice(prefix[0].length).trim()
      const parts = raw.split(/\s+/).filter(Boolean)
      const sub = (parts.shift() ?? "status").toLowerCase()
      const rest = parts.join(" ").trim()

      const say = (text: string) => tryPost("/speak", { text, mode: "interrupt", force: true, source: "command" }, 6000)
      const configure = (patch: Record<string, unknown>) => post("/config", patch)

      if (sub === "on" || sub === "off" || sub === "toggle") {
        let enable = sub === "on"
        if (sub === "toggle") {
          const st = await get("/health", true)
          enable = !(st?.enabled === true)
        }
        await configure({ enabled: enable })
        await say(enable ? "Lazy voice on." : "Lazy voice off.")
        return
      }

      if (sub === "mode" || sub === "auto" || sub === "manual") {
        let want = sub === "mode" ? rest.toLowerCase() : sub
        if (want === "toggle") {
          const st = await get("/health", true)
          want = st?.speakMode === "manual" ? "auto" : "manual"
        }
        if (want !== "auto" && want !== "manual") {
          const st = await get("/health", true)
          if (!rest) {
            await say(`Reply mode is ${st?.speakMode === "manual" ? "manual. Play under each reply to hear it." : "automatic. Replies are read aloud."}`)
            return
          }
          await say("Use mode auto or mode manual.")
          return
        }
        const r = await configure({ speakMode: want })
        if (!r?.ok) {
          await say(`Could not set reply mode: ${r?.error ?? "unknown error"}`)
          return
        }
        await say(want === "manual" ? "Reply mode manual. A Play button appears under each reply." : "Reply mode automatic. Replies are read aloud.")
        return
      }

      if (sub === "stop" || sub === "shutup" || sub === "quiet") {
        await tryPost("/stop", { reason: "command" })
        return
      }

      if (sub === "status") {
        const st = await get("/health", true)
        if (!st) {
          await say("The Lazy daemon is not responding.")
          return
        }
        const voice = st.configuredVoice || st.voice || "system default"
        const now = st.current ? ` Speaking ${st.current.chars} characters right now.` : ""
        const call = st.callSessionID ? " A voice call is active." : ""
        await say(
          `Lazy voice is ${st.enabled ? "on" : "off"}. Reply mode ${st.speakMode === "manual" ? "manual" : "automatic"}. Voice ${voice}, rate ${st.rate}, volume ${st.volume}.${now} ${st.queued} queued.${call}`,
        )
        return
      }

      if (sub === "voices") {
        const st = await get("/health", true)
        const voices: string[] = st?.voices ?? []
        await say(`Available voices: ${voices.join(", ") || "none"}. Active voice: ${st?.configuredVoice || "system default"}.`)
        return
      }

      if (sub === "voice") {
        const st = await get("/health", true)
        const voices: string[] = st?.voices ?? []
        if (!rest) {
          await say(`Active voice: ${st?.configuredVoice || "system default"}. Available voices: ${voices.join(", ") || "none"}.`)
          return
        }
        const resolved = resolveVoiceName(voices, rest)
        if (resolved === null) {
          await say(`Voice not found. Available voices: ${voices.join(", ") || "none"}.`)
          return
        }
        const r = await configure({ voice: resolved })
        if (!r?.ok) {
          await say(`Could not set voice: ${r?.error ?? "unknown error"}`)
          return
        }
        await say(`Voice set to ${r.status?.configuredVoice || "system default"}.`)
        return
      }

      if (sub === "rate" || sub === "volume") {
        const st = await get("/health", true)
        if (!rest || !Number.isFinite(Number(rest))) {
          const range = sub === "rate" ? "from minus 10 to 10" : "from 0 to 100"
          await say(`${sub === "rate" ? "Rate" : "Volume"} is ${st?.[sub] ?? "unknown"}. Use ${sub} ${range}.`)
          return
        }
        const r = await configure({ [sub]: Number(rest) })
        if (!r?.ok) {
          await say(r?.error ?? `Could not set ${sub}.`)
          return
        }
        await say(`${sub === "rate" ? "Rate" : "Volume"} set to ${r.status?.[sub]}.`)
        return
      }

      if (sub === "say") {
        if (!rest) {
          await say("Nothing to say. Use: /lazy say your text.")
          return
        }
        await tryPost("/speak", { text: rest, mode: "interrupt", force: true, source: "command" }, 6000)
        return
      }

      await say("Unknown Lazy command. Try on, off, auto, manual, status, stop, voice, rate, volume, or say.")
    }

    let cmdReg: any = null
    try {
      cmdReg = await ctx.command.transform((editor: any) => {
        editor.add({
          name: "lazyctl",
          description:
            "Lazy voice copilot (TUI control): [on|off|toggle|auto|manual|mode <auto|manual>|status|stop|voices|voice <name>|rate <-10..10>|volume <0..100>|say <text>]",
          execute: async ({ prompt }: any) => {
            try {
              await runCommand(prompt?.text ?? "")
            } catch (err: any) {
              log(`command error: ${err?.message ?? err}`)
            }
          },
        })
      })
    } catch (err: any) {
      log(`could not register /lazyctl command: ${err?.message ?? err}`)
    }

    log(`loaded (port ${port}, speakEachPart=${speakEachPart}, summary speech on)`)

    return async () => {
      abort.abort()
      try {
        await cmdReg?.dispose?.()
      } catch {}
    }
  },
})
