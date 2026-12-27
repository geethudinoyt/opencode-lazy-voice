# Lazy — Jarvis-style voice copilot for OpenCode Desktop

Lazy turns OpenCode Desktop into a hands-free voice assistant **inside the app you already use**. One **Call** button above the prompt starts OpenCode's own built-in **Hex dictation**; when you pause it sends the prompt, reads the reply aloud with a voice chosen for that session, and listens again. An animated **orb + chat HUD** sits in the bottom-right corner, and a **Lazy** side panel gives you a ChatGPT-style chat of the session with Play buttons on every reply.

- **Built on OpenCode's built-in Hex dictation** — Lazy never opens the microphone itself.
- **Auto and Manual replies** — Auto reads finished replies aloud; Manual keeps quiet and puts a **Play reply** button under every finished assistant reply (and in the Lazy panel). Press Play and only that reply (and only that session's audio) is replaced and spoken.
- **Jarvis-style call loop** — Listening → Sending → Thinking → Speaking → Listening, with a pulsing orb, orbiting dots, 28-bar waveform, phase steps, live dictation + reply bubbles, Interrupt/End always one click away. Uses the model already selected in the composer.
- **Session-safe** — one voice per session, FIFO queue, per-session stop, call marker on the daemon. Starting a call never stops another session; during a call only the call session auto-speaks and other sessions stay quiet with Play buttons; switching sessions hangs up.
- **ChatGPT-style Lazy panel** — side panel with the session's turns as bubbles, model badge, big call orb, Auto/Manual control, voice cycling and per-reply Play buttons.
- **Fully local** — loopback daemon on `127.0.0.1:47654`, local Piper neural or Windows SAPI voices, no API keys, no cloud, no telemetry.
- **MIT licensed**, zero npm dependencies at runtime (Node 18+).

Website: **https://geethudinoyt.github.io/opencode-lazy-voice/** (sources in `site/`, published from `docs/`).

---

## Install

**From GitHub (available now):**

```powershell
opencode plugin add github:geethudinoyt/opencode-lazy-voice
```

**From npm — package prepared, publishing pending:** the package is `opencode-lazy-voice` (keyword `opencode-plugin`, so directories like OpenDock pick it up automatically once published). Until then, use the GitHub command or a local folder:

```jsonc
// ~/.config/opencode/opencode.json
{
  "plugins": [
    { "package": "D:/path/to/plugin", "options": { "port": 47654 } }
  ]
}
```

In this development checkout the CLI is `node bin/voice.mjs …`; `npm run install-tool` registers the plugin and installs a `lazy` shim.

Then in OpenCode Desktop open **Settings → Extensions → Plugins**, enable/reload **Lazy** (approve `network` and `server-write`), or restart Desktop once if it is not listed yet.

**Upgrading from ROH / the old package:** Lazy migrates automatically on first start — it copies `config.json` into `%LOCALAPPDATA%\lazy` and reuses the old Piper folder through a directory junction, so voices and settings carry over. The daemon now uses `LAZY_*` environment variables (the old `OPENCODE_VOICE_*` names are still accepted as fallbacks). The old browser Switchboard (`ui/`, `ui-demos/`) was removed; the Desktop plugin and the Lazy panel replace it.

**Requirements**

- OpenCode Desktop 2.6.x with the built-in Hex dictation command (`prompt.dictate`) and Hex installed & running.
- Node.js 18+ on PATH (the plugin starts the local voice daemon on demand).
- Voices: Windows SAPI works out of the box; Piper neural voices are optional; macOS `say` / Linux `espeak`/`spd-say` fallbacks exist but are much less tested.

---

## Using Lazy

### The three pills above the prompt

| Pill | Idle | In a call | What it does |
|---|---|---|---|
| **Call** | `Call` | `Send now` → `Sending…` → `Interrupt` | Starts a voice call (turns on Hex dictation). While listening: click = send now. While thinking/speaking: click = stop Lazy, interrupt the turn, listen again. |
| **Auto / Manual** | `Auto` or `Manual` | same | Switches the reply mode. Auto = replies read aloud. Manual = a Play button under each finished reply. |
| **Voice on/off** | `Voice on` / `Voice off` | `Stop voice` while this session is speaking | Turns automatic speech on/off. While speaking it becomes **Stop voice** (session-scoped inside a call, global outside). |

### Call phases on the HUD

| Phase | Colour | Pill | What happens | Your controls |
|---|---|---|---|---|
| **Listening…** | amber | `Send now` | Built-in Hex dictation listens; words stream into the composer and into the HUD's user bubble. HUD shows a live `Auto-send in Ns` countdown once words arrive. | **Send now** sends immediately. **End** hangs up. Say “Lazy, stop” to hang up without sending. |
| **Sending…** | amber | `Sending…` | `prompt.submit` finishes dictation and sends the words (same as pressing Enter). If OpenCode refuses, Lazy stops dictation, lets the words land and retries submit. | — |
| **Thinking…** | blue | `Interrupt` | OpenCode works on the turn with the session's current model (name shown in the HUD). Thinking dots show in the HUD chat. | **Interrupt** stops this session's speech and the turn, then listens again. **End** hangs up. |
| **Speaking…** | green | `Interrupt` | The reply appears as a bubble; the server plugin sends it to the local daemon marked `auto: true`. Calls always speak (the daemon knows which session is in a call), even in Manual mode. | **Interrupt** cuts in. **Play button** in the Lazy panel can stop it too. |
| **Listening…** again | amber | `Send now` | When this session's speech queue is empty and the run finished (0.8 s grace), dictation restarts automatically. | Keep talking, or **End**. |

**The corner HUD** lives in the `composer.before` slot, pinned bottom-right (`right: 18, bottom: 150`, 372 pt wide): pulsing orb with ripple rings and orbiting dots, eyebrow `LAZY · <current model>`, phase title + subtitle, in-call timer, Listen/Think/Speak steps, chat bubbles (your live words and the reply/thinking dots), 28-bar waveform, **Send now/Interrupt**, **End**, a clickable **Voice: …** chip, a clickable **Mode: Auto/Manual** chip and a hint. It fades/scales in on Call and out on End; colours follow the phase; under reduced motion motion is replaced by static indicators.

**Ending a call** stops dictation (when listening), stops only this session's speech, clears the daemon's call marker and interrupts the running turn if it is still active. **Switching to another session ends the call automatically** with a toast. 60 seconds with no speech halves a listening call.

### Auto vs Manual replies, and the Play button

- **Auto** (default): finished assistant text parts are queued and read aloud automatically — one FIFO queue across sessions, each job using the voice/rate/volume snapshot of its own session.
- **Manual**: automatic reply speech is skipped by the daemon (`skipped: "manual"`). Every finished assistant reply with text gets a footer row under it in the timeline (`session.message.footer` slot): **▶ Play reply** in Manual mode, **▷ Replay** in Auto mode, becoming **■ Stop** with “Reading this reply aloud” while that message is playing. Pressing Play:
  1. takes the text from the live event cache, the session timeline summary, or `GET /api/session/{id}/message/{mid}` (only text parts — reasoning is never spoken),
  2. calls `POST /speak { text, sessionID, messageID, source: "manual", mode: "session", force: true }`, which replaces only that session's speech queue and bypasses Voice off/manual gating because you explicitly asked,
  3. marks the button **Stop** for that message only, in that session only.
- A per-session override (`sessionPrefs[sessionID].speakMode`) wins over the global mode. Right-click any assistant message → **Lazy: Read aloud** speaks it immediately. During a call, replies from sessions other than the call session are skipped with `skipped: "call-active"` and still have Play/Replay buttons.

### Lazy side panel (ChatGPT-style chat)

Open the **Lazy** panel in the session side region (`Lazy: Open Lazy chat`, or the + panel menu). It contains:

- a hero card with the animated orb, status (`Ready` / `Listening…` / `Thinking…` / `Speaking…`), current model badge (`DeepSeek V4.1 Flash`, …), this session's voice chip, Voice on/off chip, primary **Start call / Send now / Interrupt** button, **End**, and a custom **Auto | Manual** segmented control;
- a scrollable chat feed of the session's user and assistant turns (assistant bubbles labelled `LAZY`), each assistant turn with the same Play/Replay/Stop button, and a live waveform during a call;
- an empty state (“Talk to this session like Jarvis.”) with a Start call button; clicking a bubble scrolls the real timeline to that message and highlights it.

### Voice shortcut and commands

- While listening, say **“Lazy, stop”** / “Hey Lazy, cancel” / “Lazy, hang up” / “Lazy, end call” and pause: Lazy hangs up and clears the stop phrase instead of sending it. “Lazy, send it” is just a normal send.
- Palette (`Lazy` group): `Voice call (start / send now / interrupt)`, `End voice call`, `Toggle Auto / Manual replies`, `Toggle automatic voice`, `Stop speaking`, `Cycle voice for this session`, `Open Lazy chat`; plus the message context-menu item `Read aloud`.
- Inside OpenCode: `/lazy on|off|toggle|auto|manual|mode <auto|manual>|status|stop|voices|voice <name>|rate <n>|volume <n>|say <text>`.

---

## How the loop works

```
OpenCode Desktop window
└─ Lazy — gui/init.ts (capabilities: network, server-write)
     ├─ pills  Call → prompt.dictate / prompt.submit / prompt.stop
     │         Auto|Manual → POST /config { speakMode }
     │         Voice → POST /config { enabled } or POST /stop
     ├─ slot   composer.before → animated HUD (orb, chat bubbles, waveform, 28 bars)
     ├─ slot   session.message.footer → Play reply / Replay / Stop per assistant reply
     ├─ panel  "lazy" → ChatGPT-style chat + model badge + call/mode/voice controls
     ├─ menu   session.message → Lazy: Read aloud
     ├─ listens Composer.TextChanged / Composer.Submitted, Server.OnEvent("session."), Timeline.Changed
     └─ polls daemon /health (speaking, current.messageID, queueMessageIDs, callSessionID, speakMode, sessionPrefs, voices)

OpenCode server
├─ built-in Hex dictation: prompt.dictate toggles; prompt.submit while listening finishes + sends
└─ Lazy server plugin — server/index.ts (id: lazy, command /lazy)
     ├─ session.text.ended → POST /speak { text, sessionID, messageID, ordinal, eventID, auto: true }
     ├─ session.execution.started → POST /stop { sessionID } (only this session's old speech)
     ├─ execution.failed → announces the failure (auto)
     └─ execution.interrupted → POST /stop { sessionID }

Lazy daemon — runtime/daemon/daemon.mjs (127.0.0.1:47654)
     ├─ config: speakMode "auto"|"manual", sessionPrefs { voice?, rate?, volume?, speakMode? }
     ├─ POST /call { sessionID, active } marks the single active call session
     ├─ POST /speak: auto jobs require Auto mode, no other call active, or the call's own session
     │               manual jobs (Play buttons) use mode "session" and force: true
     ├─ each job snapshots engine/voice/rate/volume; strict FIFO queue; session-scoped /stop
     ├─ engines: Piper neural (data dir piper/ or repo tts/) or Windows SAPI (worker.ps1)
     └─ /health exposes speaking, current { sessionID, messageID, source }, queueMessageIDs,
        callSessionID, speakMode, sessionPrefs, voices, recent
```

**Fallbacks & safety**

- `prompt.submit` refused → stop dictation, retry submit; after repeated failure end the call with a toast.
- Daemon offline → HUD/panel say so; calls still send/receive (silently), Voice pill reads `Voice offline`; Play shows a clear error.
- Built-in dictation unavailable → toast *“Voice call can't start — OpenCode's built-in Hex dictation is unavailable…”*.
- Session switched → call ends; only that session's speech stops; daemon call marker is cleared.
- Speech turned off (`enabled: false`) → Auto replies stay silent, but calls always speak and manual Play buttons still work.
- 60 s with no words in Listening → call ends by itself.

---

## Voices

| Engine | Voices | Notes |
|---|---|---|
| Windows SAPI (`worker.ps1`) | Microsoft David Desktop, Microsoft Zira Desktop (plus anything installed in Windows) | Zero install, instant, classic sound. |
| Piper neural (`PiperEngine`) | `piper:amy` (female), `piper:ryan` (male) — en_US medium | Far more natural; optional ~290 MB download; ~1.5–4 s before a reply starts speaking. |

Per-session voice: click **Voice: …** in the HUD or the Lazy panel, or run `Lazy: Cycle voice for this session`. Values are `""` (system SAPI default), a SAPI voice name, or `piper:<name>`. The daemon stores overrides in `sessionPrefs[sessionID]`; clearing (`POST /config { sessionID, clear: true }`) returns the session to the global voice. Global default: `lazy voice amy|ryan|zira|david|default` or `POST /config { voice }`.

**Piper setup (optional).** The daemon looks for Piper in `%LOCALAPPDATA%\lazy\piper` first (auto-linked to the old `opencode-voice\piper` on first run), then `<runtime>/tts`. Each home needs `voices/<name>.onnx` + `.onnx.json` and `venv/`:

```powershell
$p = "$env:LOCALAPPDATA\lazy\piper"
python -m venv "$p\venv"
& "$p\venv\Scripts\python.exe" -m pip install piper-tts==1.9.2
New-Item -ItemType Directory -Force "$p\voices" | Out-Null
# download en_US-amy-medium.onnx + .onnx.json (and ryan) from huggingface.co/rhasspy/piper-voices
# into "$p\voices", then:
lazy daemon restart
lazy voice amy
```

`ffplay` (FFmpeg) must be on PATH for Piper playback. If Piper is missing, any `piper:*` selection transparently falls back to SAPI.

---

## Configuration

`%LOCALAPPDATA%\lazy\config.json` (override the folder with `LAZY_HOME`). Change via CLI, `/lazy`, the pills/panel, or `POST /config`; after hand-editing while the daemon runs, `lazy daemon restart`.

| Key | Meaning |
|---|---|
| `enabled` | Automatic reply speech on/off (calls and Play buttons still speak when off). |
| `speakMode` | `"auto"` (read replies aloud) or `"manual"` (Play button under each reply). |
| `voice` / `ttsEngine` | Global voice (`""`, SAPI name, or `piper:<name>`) and its engine. |
| `rate` / `volume` | `-10…10` / `0…100`. |
| `sessionPrefs` | Per-session overrides `{ [sessionID]: { voice?, rate?, volume?, speakMode? } }`. |
| `stripCode` / `announceCode` / `maxChars` | Speech sanitising of Markdown replies. |
| `idleExitMinutes` | Daemon exits after idle time (default 30; stays while SSE clients are open). |
| `port` | Loopback port, default `47654`. |

Plugin entry options: `{ "package": "...", "options": { "port": 47654 } }`. Environment: `LAZY_PORT`, `LAZY_HOME`, `LAZY_DAEMON`, `LAZY_NODE`, `LAZY_POWERSHELL`, `LAZY_HEX`, `LAZY_SERVICE_JSON` (old `OPENCODE_VOICE_*` names still work).

---

## CLI

The binary is `lazy` (same script as `bin/voice.mjs`; `npm` package exposes `lazy`).

| Command | What it does |
|---|---|
| `status` | Daemon, voice, reply mode, call marker, queue, recent speech. |
| `on` / `off` / `toggle` | Toggle automatic spoken replies. |
| `mode [auto\|manual]` | Show or set the reply mode. |
| `stop` | Stop speaking and clear the queue. |
| `voices` / `voice [name]` | List voices, set global voice (`amy`, `ryan`, `zira`, `david`, `default`). |
| `rate [n]` / `volume [n]` | Get/set rate or volume. |
| `say "<text>" [--wait]` / `test [text]` | Speak text / timed test. |
| `transcribe <file>` | Transcribe an audio file with Hex. |
| `config` / `where` / `logs [n]` | Config, paths, daemon log. |
| `daemon start\|stop\|restart\|status\|run` | Manage the background daemon. |

---

## Local HTTP API (`127.0.0.1:47654`)

- `GET /health` → `{ ok, app: "lazy", version: "4.0.0", enabled, speakMode, callSessionID, speaking, current: { id, sessionID, messageID, source, … }, queued, queueSessionIDs, queueMessageIDs, voices, configuredVoice, sessionPrefs, engine, ttsEngine, stt, opencode, recent, … }`
- `POST /speak` `{ text, sessionID?, messageID?, ordinal?, eventID?, mode?: "queue"|"interrupt"|"session", source?, auto?, force? }` → snapshots the session's settings and queues (or skips: `disabled`, `manual`, `call-active`, `empty`, `duplicate`). `mode: "session"` replaces only that session's queue.
- `POST /stop` `{ sessionID?, reason? }` → stops current + queued jobs for that session only (or all when no `sessionID`).
- `POST /call` `{ sessionID, active }` → marks/clears the session in a voice call.
- `POST /config` → global fields (`enabled`, `speakMode`, `voice`, `rate`, `volume`, …) **or** per-session `{ sessionID, voice?, rate?, volume?, speakMode?, clear? }`.
- `POST /stt` (Hex transcription experiment), `POST /shutdown`, legacy `/api/opencode/*` proxies remain.

Security: loopback bind; non-loopback `Host` rejected; browser origins only `http://127.0.0.1:47654` / `http://localhost:47654`; POST needs `application/json`.

---

## Repository layout & development

```
plugin/                 local OpenCode plugin package used during development
  index.ts              server plugin (id "lazy", auto speech + /lazy command)
  package.json          name opencode-lazy-voice; exports "." + "./gui-experimental"
  gui/plugin.toml       GUI manifest (id lazy, 4.0.0, contract 1.22, capabilities network + server-write)
  gui/init.ts           call mode, Jarvis HUD, Lazy panel, footer Play buttons, pills, commands, menu item
  gui/icons/*.svg       lazy-mic, lazy-send, lazy-stop, lazy-play, lazy-speaker(-off), lazy-auto, lazy-manual, lazy-orb, lazy-spark
daemon/                 daemon.mjs + worker.ps1 (SAPI)
lib/                    config, sanitize, engines (SAPI/Piper), stt (Hex), opencode-bridge
bin/voice.mjs           CLI (bin name: lazy)
scripts/build-package.mjs   builds dist/opencode-lazy-voice (npm package + docs/ site + publish workflow)
site/                   marketing website (copied to docs/ in the published repo)
test/                   node:test suites
```

```powershell
node --test test/sanitize.test.mjs test/opencode-bridge.test.mjs test/stt.test.mjs test/gui-plugin.test.mjs test/daemon.test.mjs
node scripts/build-package.mjs
cd dist/opencode-lazy-voice; npm pack --dry-run
```

**Tests: 21 / 21 pass** — 13 sanitizer, 3 bridge normalisers, 2 Hex STT, 2 GUI plugin (manifest/icons + mocked-host run of the whole Lazy UI: Jarvis HUD keys/bubbles/pin/28 bars, auto-send, thinking/speaking, auto-listen, HUD Send now, Interrupt, spoken “Lazy, stop”, Auto/Manual modes, Play/Replay/Stop footer behaviour, cached/timeline/fetched reply text, context-menu Read aloud, Lazy panel controls, per-session overrides, shutdown of call marker), 1 isolated daemon E2E (queue/stop/dedupe/security/Piper/SAPI/per-session overrides + FIFO, Auto/Manual gating, `mode: "session"`, call marker and call-active skip).

**Verified live:** website QA at 1440 and 390 (demo call loop, Manual mode Play buttons, no overflow, zero console errors); packaged runtime smoke test; daemon restarted as v4.0.0 with migrated config/Piper.

**Not verified in a real Desktop window:** the running Desktop app was started before the new GUI part existed. HUD/panel rendering and click-through plus the real `prompt.dictate`/`prompt.submit` interaction are validated against Desktop source, the plugin API contract and a mocked host, not by clicking in the app. Reload/enable **Lazy** in Settings → Extensions → Plugins (or restart Desktop) and report anything that differs.

---

## Pros & cons (short)

**Pros**: Jarvis-style orb + chat HUD and Lazy chat panel; Auto or Manual replies with a Play button on every finished reply; built-in Hex dictation (no second STT or mic owner); uses the session's current model, tools and context; per-session voices/queue/stop and call-safe session isolation; right-click Read aloud; local-first with no API keys or cloud; MIT, readable, zero runtime npm dependencies.

**Cons**: depends on OpenCode's built-in `prompt.dictate`/Hex; 2.2 s pause can send a slow thought early (countdown warns you); Desktop GUI plugin API is experimental (contract 1.22, OpenCode Desktop 2.6.x); one call per window and switching sessions hangs up; Windows-first voices (macOS/Linux fallbacks basic); Piper adds ~290 MB and latency; English-centric; no always-on wake word; npm publishing / OpenDock listing pending maintainer `npm login`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| No Call / Auto / Voice pills or no Lazy panel | Settings → Extensions → Plugins → enable/Reload **Lazy** (approve `network` + `server-write`) or restart OpenCode Desktop. |
| “Voice call can't start” | Built-in Hex dictation is unavailable: make sure Hex is running and dictation works in Desktop. |
| No Play buttons under replies | They appear under completed assistant replies that have text, after the footer renders; update to v4.0.0 and reload the plugin. In Manual mode the label reads **Play reply**; in Auto it reads **Replay**. |
| Replies are silent | Check the mode pill (Auto vs Manual); in Manual press Play. `lazy status`; `lazy voice`; `lazy test`. |
| Everything is silent in Auto | Daemon may be offline (`lazy daemon start`), Voice off, or a call is active on another session (other sessions wait with Play buttons). |
| HUD/panel says daemon offline | `lazy daemon start`; `lazy logs`. |
| Piper slow/failing | `lazy voice zira` (SAPI); check `%LOCALAPPDATA%\lazy\piper\venv` and `voices`; `ffplay` on PATH. |
| Call ended unexpectedly | Switching sessions, 60 s of silence, or saying “Lazy, stop” ends it. Toasts explain each. |
| Old folder still exists | `%LOCALAPPDATA%\opencode-voice` is kept for migration; after confirming `%LOCALAPPDATA%\lazy` works (Piper junction included), you may delete the old folder. |

## License

MIT © 2026 geethudinoyt. Not affiliated with or endorsed by OpenCode, Anomaly, Hex, Piper or FFmpeg. Hex, OpenCode, Piper and FFmpeg are their authors' projects.
