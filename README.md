# Lazy — Jarvis-style voice copilot for OpenCode Desktop

Lazy turns OpenCode Desktop into a hands-free lab assistant **inside the app you already use**. One click on **Call** enters **Lazy mode**: OpenCode's own built-in **Hex dictation** listens continuously, Lazy answers questions about your sessions itself, writes proper prompts for the agent when you give an instruction, queues them **without ever steering, stopping or interrupting the agent**, and only reads back a short summary when the agent finishes. A Lazy side panel gives you a ChatGPT-style chat plus a record of every Lazy exchange, and every finished reply has a Play button.

- **Lazy mode (one click, no keyboard or mouse):** talk naturally. Lazy routes every utterance:
  - **Questions about sessions / progress** ("look into the AnyOS project and tell me how much is completed", "what's going on in this session", "what is the agent doing") are answered **locally** from `Sessions`, the timeline and the session's messages — never sent to the agent. Answers include the session's status, a summary of its last update and any checklist / percentage progress signal found in the latest reply.
  - **Instructions and goals** ("set a goal to add reconnect tests and fix the flaky test", "tell the agent to update the README") → Lazy **writes a structured prompt itself** (title, `Goal:`/`Request:`, instructions to work autonomously and finish with `Summary for Lazy: …`) and sends it with `POST /api/session/{id}/prompt { text, delivery: "queue" }`. Queued work waits for the current turn; Lazy never calls `prompt.stop` or steers.
  - **Details on request:** "read the full reply", "what did it say about reconnect" reads the actual last reply (code blocks omitted).
  - **Control:** "Lazy, stop" / "hang up" / "End call", "cancel" (Lazy explains it never cancels agent work), "help", "what model", "switch voice", "manual mode" / "auto mode".
- **Summary-only speech:** by default the server half collects a finished turn's text parts and speaks **one short spoken gist when the run succeeds** — preferring the agent's `Summary for Lazy:` line, otherwise picking the first meaningful sentence(s), with code, tool logs and long detail stripped. You never hear raw "rubbish". The Play button and "read the full reply" give full text only when you explicitly ask.
- **Never interrupts the agent:** Lazy never calls `prompt.stop`, never steers and never cancels. Interrupt only stops Lazy's own speech and listens again. End / switching sessions / "Lazy, stop" stops listening and Lazy's speech; the agent keeps working.
- **Lazy mode HUD:** pulsing orb with ripple rings and orbiting dots, `LAZY · <current model>`, Listen / Route / Speak steps, chat bubbles for your words and Lazy's answer (thinking dots while routing), 28-bar waveform, timer, voice chip, Auto/Manual chip, Send now / Interrupt, End.
- **Auto and Manual replies:** Auto reads one concise summary of each finished reply aloud; Manual keeps quiet and puts a **Play reply** button under every finished assistant reply (and in the Lazy panel). In Auto the same button reads **Replay**. While that reply plays it becomes **Stop**.
- **Lazy panel:** ChatGPT-style chat of the session, a `LAZY CONVERSATION` log of your voice and slash exchanges, model badge, voice & Voice on/off chips, Start call / Talk to Lazy / Send now / Interrupt / End, Auto | Manual segmented control, live waveform during Lazy mode, per-reply Play buttons and jump-to-message.
- **Slash commands (always answered):**
  - `/lazy <anything>` — ask Lazy, give an instruction, or use `help`, `status`, `on`, `off`, `auto`, `manual`, `mode [auto|manual]`, `look <session>`, `goal <goal>`, `brief <task>`, `voice [next|<name>]`, `stop`, `ask <text>`.
  - `/look <session or project>` — local status / progress summary (e.g. `/look AnyOS`). With no argument it looks at the current session.
  - `/brief <goal or task>` — Lazy writes a goal prompt with a `Summary for Lazy:` line and queues it for the current session's agent.
  - Every slash reply appears as a toast, as a Lazy bubble in the panel log, and is spoken when voice is on (or inside Lazy mode).
  - TUI / non-Desktop control: the server plugin's `/lazyctl` command (`on|off|auto|manual|status|stop|voice|rate|volume|say`).
- **Fully local:** loopback daemon on `127.0.0.1:47654`, local Piper neural or Windows SAPI voices, Hex dictation built into OpenCode, no API keys, no cloud, no telemetry.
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

**Upgrading:** Lazy migrates the old ROH/`opencode-voice` settings automatically on first start — it copies `config.json` into `%LOCALAPPDATA%\lazy` and reuses the old Piper folder through a directory junction. The daemon accepts `LAZY_*` env variables (old `OPENCODE_VOICE_*` names still work). The legacy browser Switchboard (`ui/`, `ui-demos/`) was removed.

**Requirements**

- OpenCode Desktop 2.6.x with the built-in Hex dictation command (`prompt.dictate`) and Hex installed & running.
- Node.js 18+ on PATH (the plugin starts the local voice daemon on demand).
- Voices: Windows SAPI works out of the box; Piper neural voices are optional; macOS `say` / Linux `espeak`/`spd-say` fallbacks exist but are much less tested.

---

## Using Lazy

### The three pills above the prompt

| Pill | Idle | In Lazy mode | What it does |
|---|---|---|---|
| **Call** | `Call` | `Send now` → `Working…` → `Interrupt` | One click enters Lazy mode (turns on Hex dictation). While listening: click = handle what you said now. While routing: `Working…`. While Lazy speaks: click = stop Lazy's speech and listen again — the agent keeps working. |
| **Auto / Manual** | `Auto` or `Manual` | same | Switches the reply mode. Auto = one short summary read aloud when the agent finishes. Manual = a Play button under each finished reply. |
| **Voice on/off** | `Voice on` / `Voice off` | `Stop voice` while Lazy speaks | Turns automatic speech on/off. While speaking it becomes **Stop voice**: stops Lazy's speech and listens again (session-scoped inside a call, global outside). |

### Lazy mode phases

| Phase | Colour | Pill | What happens | Your controls |
|---|---|---|---|---|
| **Listening…** | amber | `Send now` | Built-in Hex dictation writes your words live into the HUD. The composer is only used as the dictation buffer: Lazy remembers your own draft and restores it after every utterance. While the agent works, the HUD shows *Agent working* and Lazy keeps listening. | Pause to handle, or **Send now**. **End** leaves Lazy mode. Say "Lazy, stop". |
| **Working on it…** | amber-orange | `Working…` | Lazy stops dictation, captures the final words, restores your draft, and routes the request: local answer, details, control, or queued agent prompt. | — (a moment) |
| **Lazy speaking… / Agent update…** | green | `Interrupt` | Lazy speaks its own short answer, its acknowledgement ("Goal queued…"), or the agent's one-line summary. Dictation pauses only while Lazy's voice plays. | **Interrupt** / **Stop voice** stops Lazy and listens again. The agent is never interrupted. |
| **Listening…** again | amber | `Send now` | As soon as Lazy's speech queue is empty (+0.5 s grace), dictation restarts by itself. | Keep talking. |

**Ending Lazy mode** stops dictation, restores your draft, stops only this session's Lazy speech and clears the daemon's call marker. It never calls `prompt.stop`. Switching sessions ends Lazy mode the same way. 60 seconds with no speech while listening ends it too. **Interrupt** stops only Lazy's own speech. Saying **"Lazy, stop"** (or "hang up", "end call") while listening hangs up without sending anything.

**When the agent finishes while you are listening**, Lazy pauses dictation just before the summary plays (so the microphone never transcribes Lazy's own voice), speaks the one-line summary, then restarts listening. Any half-spoken request captured at that moment is handled right after the summary.

**Fallbacks & safety**

- Agent prompt API fails → Lazy says what went wrong ("I couldn't send that to the agent: …"). It never falls back to steering or interrupting the turn.
- Daemon offline → HUD/panel say so; Lazy still answers locally via toast/panel, prompts still queue for the agent, and speech resumes when the daemon returns.
- Built-in dictation unavailable → toast *"Voice call can't start — OpenCode's built-in Hex dictation is unavailable…"*.
- Voice off (`enabled: false`) → automatic summaries are silent, slash/voice answers stay silent (toast + panel still respond), but Play buttons and Lazy mode still speak.
- `cancel` → Lazy explains it never interrupts or cancels the agent's work.

### How utterances are routed

`classifyUtterance` is a deterministic, local router (no extra model call):

| You say | Lazy does |
|---|---|
| "Lazy, look at that AnyOS project session and tell me how much is completed" | Matches the session by title/directory (app list first, then `GET /api/session?limit=100`), reads its status, timeline/messages, summarizes the last update, reports checklist or percentage progress if the reply contains one, and counts requests/replies. **No agent call.** |
| "What's going on in this session" / "What is the agent doing" / "status" | Answers for the current session (busy / idle / waiting / error + last update). |
| "Set a goal to add reconnect tests and fix the flaky daemon test" | Writes `Lazy voice goal — …` / `Goal: …` / `Summary for Lazy: …` and queues it with `delivery: "queue"`. |
| "Tell the agent to update the README…" / any other instruction | Writes `Lazy voice request — …` / `Request: …` / `Summary for Lazy: …` and queues it. |
| "Read the full reply" / "What did it say about reconnect" | Reads the last agent reply (code blocks omitted, `Summary for Lazy:` marker removed) or the matching sentences. |
| "Help" / "What model" / "Switch voice" / "Manual mode" / "Auto mode" | Local answers / actions. |
| "Lazy, stop" / "Hang up" / "End call" | Leaves Lazy mode. |
| "Cancel" | "I never interrupt or cancel the agent's work…" |

### Auto vs Manual replies and the Play button

- **Auto** (default): when an execution succeeds, the server plugin speaks **one summary** of the turn (never the whole reply). Each job uses the voice/rate/volume snapshot of its own session and the queue is FIFO.
- **Manual**: automatic summary speech is skipped by the daemon (`skipped: "manual"`). Every finished assistant reply with text gets a footer row under it in the timeline (`session.message.footer` slot): **▶ Play reply** in Manual mode, **▷ Replay** in Auto mode, becoming **■ Stop** with "Reading this reply aloud" while playing. Pressing Play reads the **full reply** (you explicitly asked for it) — text comes from the live event cache, the session timeline summary, or `GET /api/session/{id}/message/{mid}` (text parts only; reasoning is never spoken) — via `POST /speak { …, source: "manual", mode: "session", force: true }`, which replaces only that session's speech queue.
- A per-session override (`sessionPrefs[sessionID].speakMode`) wins over the global mode. Right-click any assistant message → **Lazy: Read aloud**. During Lazy mode, automatic replies from other sessions are skipped (`skipped: "call-active"`) and keep their Play buttons.

### Lazy side panel (ChatGPT-style chat)

Open **Lazy** in the session side region (`Lazy: Open Lazy chat`, or the + panel menu):

- hero card with the orb, status (`Ready` / `Agent working…` / `Listening…` / `Working on it…` / `Lazy speaking…` / `Agent update…`), current model badge (`DeepSeek V4.1 Flash`, …), session voice chip, Voice on/off chip, primary **Start call / Talk to Lazy / Send now / Interrupt** button, **End**, and Auto | Manual segmented control;
- a `LAZY CONVERSATION` log of your voice / slash exchanges and Lazy's answers (the last 12 are kept; the panel shows the last 10), followed by `THIS SESSION` — the session's user and assistant turns with per-turn Play/Replay/Stop buttons and jump-to-message on user bubbles;
- a live waveform during Lazy mode; empty state ("Talk to this session like Jarvis.") when there is neither log nor turns.

### Slash commands

- `/lazy`, `/look`, `/brief` are registered by the Desktop plugin; `/lazyctl` is the server/TUI control command.
- They work any time (call active or not). A slash reply is always shown as a toast, appended to the Lazy panel conversation, and spoken if voice is on (or inside Lazy mode, pausing dictation as needed).
- `/lazy mode manual|auto`, `/lazy on|off`, `/lazy status`, `/lazy voice next|<name>`, `/lazy goal …`, `/lazy stop`, `/lazy help` work as expected. `/look` without arguments summarises the current session; `/brief` without arguments asks for a goal.

---

## How the loop works

```
OpenCode Desktop window
└─ Lazy — gui/init.ts (capabilities: network, server-write)
     ├─ Lazy mode: built-in Hex dictation → classifyUtterance (local router)
     │     ├─ session / progress / model / help / details → answered locally, spoken via daemon
     │     ├─ agent instruction → composeAgentPrompt() → Server.RequestAsync POST
     │     │     /api/session/{id}/prompt { text, delivery: "queue" }   (never steer / never stop)
     │     └─ "Lazy, stop" / End / session switch → leave Lazy mode, agent untouched
     ├─ pills  Call / Auto|Manual / Voice
     ├─ slots  composer.before → HUD (orb, bubbles, steps, 28 bars); session.message.footer → Play/Replay/Stop
     ├─ panel  "lazy" → chat, Lazy conversation log, model badge, call/mode/voice controls
     ├─ slash  /lazy, /look, /brief (AddCommand slash) — always answer
     ├─ menu   session.message → Lazy: Read aloud
     ├─ listens Composer.TextChanged, Server.OnEvent("session."), Sessions.Changed, Timeline.Changed
     └─ polls daemon /health (speaking, current.messageID, queueMessageIDs, callSessionID, speakMode, sessionPrefs)

OpenCode server
├─ built-in Hex dictation: prompt.dictate toggles listening (Lazy never calls prompt.submit/stop)
├─ session prompt API: POST with delivery:"queue" (waits behind the current turn) or default steer
└─ Lazy server plugin — server/index.ts (id: lazy, TUI command /lazyctl)
     ├─ collects session.text.ended text parts per session
     ├─ session.execution.succeeded → summarizeForSpeech(all parts) → POST /speak { text: summary, auto: true, summary: true }
     ├─ session.execution.started → POST /stop { sessionID } (this session's old speech only)
     ├─ session.execution.failed → short failure announcement; interrupted → stop this session's speech
     └─ never calls prompt.stop, never steers, no directory filter

Lazy daemon — runtime/daemon/daemon.mjs (127.0.0.1:47654)
     ├─ config: speakMode "auto"|"manual", sessionPrefs { voice?, rate?, volume?, speakMode? }
     ├─ POST /call { sessionID, active } marks the single Lazy-mode session
     ├─ POST /speak: auto jobs require Auto mode, no other call active, or the call's own session
     │               manual jobs (Play buttons / Lazy answers) use mode "session"/"queue" and force: true
     ├─ each job snapshots engine/voice/rate/volume; strict FIFO queue; session-scoped /stop
     ├─ engines: Piper neural (data dir piper/ or repo tts/) or Windows SAPI (worker.ps1)
     └─ /health exposes speaking, current { sessionID, messageID, source }, queueMessageIDs,
        callSessionID, speakMode, sessionPrefs, voices, recent
```

**Summary speech (`lib/summarize.mjs`)** — `summarizeForSpeech` prefers a line like `Summary for Lazy: …` / `Summary: …` (tilde/bold tolerated). Without one it strips code fences, tables, links and inline code, splits the rest into sentences, skips acknowledgements and "I'll check…" openers, and returns the first one or two meaningful sentences capped at ~260 characters. `progressFromText` reads Markdown checklists (`- [x]` / `- [ ]`) and explicit percentages. `titleFromInstruction` makes short titles for prompts.

---

## Voices

| Engine | Voices | Notes |
|---|---|---|
| Windows SAPI (`worker.ps1`) | Microsoft David Desktop, Microsoft Zira Desktop (plus anything installed in Windows) | Zero install, instant, classic sound. |
| Piper neural (`PiperEngine`) | `piper:amy` (female), `piper:ryan` (male) — en_US medium | Far more natural; optional ~290 MB download; ~1.5–4 s before a reply starts speaking. |

Per-session voice: click **Voice: …** in the HUD or Lazy panel, or run `Lazy: Cycle voice for this session`. Values are `""` (system SAPI default), a SAPI voice name, or `piper:<name>`. The daemon stores overrides in `sessionPrefs[sessionID]`; clearing (`POST /config { sessionID, clear: true }`) returns the session to the global voice. Global default: `lazy voice amy|ryan|zira|david|default` or `POST /config { voice }`.

**Piper setup (optional).** The daemon looks in `%LOCALAPPDATA%\lazy\piper` first (auto-linked to the old `opencode-voice\piper` on first run), then `<runtime>/tts`. Each home needs `voices/<name>.onnx` + `.onnx.json` and `venv/`:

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

`%LOCALAPPDATA%\lazy\config.json` (override the folder with `LAZY_HOME`). Change via CLI, `/lazyctl`, the pills/panel, or `POST /config`; after hand-editing while the daemon runs, `lazy daemon restart`.

| Key | Meaning |
|---|---|
| `enabled` | Automatic summary speech on/off (calls, Lazy answers and Play buttons still speak when off). |
| `speakMode` | `"auto"` (one-line summaries read aloud) or `"manual"` (Play button under each reply). |
| `voice` / `ttsEngine` | Global voice (`""`, SAPI name, or `piper:<name>`) and its engine. |
| `rate` / `volume` | `-10…10` / `0…100`. |
| `sessionPrefs` | Per-session overrides `{ [sessionID]: { voice?, rate?, volume?, speakMode? } }`. |
| `stripCode` / `announceCode` / `maxChars` | Speech sanitising of replies. |
| `idleExitMinutes` | Daemon exits after idle time (default 30; stays while SSE clients are open). |
| `port` | Loopback port, default `47654`. |

Plugin entry options: `{ "package": "...", "options": { "port": 47654 } }`. Server plugin option `stream: true` speaks each text part as it ends (old behaviour); default collects the turn and speaks one summary. Environment: `LAZY_PORT`, `LAZY_HOME`, `LAZY_DAEMON`, `LAZY_NODE`, `LAZY_POWERSHELL`, `LAZY_HEX`, `LAZY_SERVICE_JSON` (old `OPENCODE_VOICE_*` names still work).

---

## CLI

The binary is `lazy` (same script as `bin/voice.mjs`; the npm package exposes `lazy`).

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

- `GET /health` → `{ ok, app: "lazy", version: "4.1.0", enabled, speakMode, callSessionID, speaking, current: { id, sessionID, messageID, source, … }, queued, queueSessionIDs, queueMessageIDs, voices, configuredVoice, sessionPrefs, engine, ttsEngine, stt, opencode, recent, … }`
- `POST /speak` `{ text, sessionID?, messageID?, ordinal?, eventID?, mode?: "queue"|"interrupt"|"session", source?, auto?, force? }` → snapshots the session's settings and queues (or skips: `disabled`, `manual`, `call-active`, `empty`, `duplicate`). `mode: "session"` replaces only that session's queue.
- `POST /stop` `{ sessionID?, reason? }` → stops current + queued jobs for that session only (or all when no `sessionID`).
- `POST /call` `{ sessionID, active }` → marks/clears the session in Lazy mode.
- `POST /config` → global fields (`enabled`, `speakMode`, `voice`, `rate`, `volume`, …) **or** per-session `{ sessionID, voice?, rate?, volume?, speakMode?, clear? }`.
- `POST /stt` (Hex transcription experiment), `POST /shutdown`, legacy `/api/opencode/*` proxies remain.

Security: loopback bind; non-loopback `Host` rejected; browser origins only `http://127.0.0.1:47654` / `http://localhost:47654`; POST needs `application/json`.

---

## Repository layout & development

```
plugin/                 local OpenCode plugin package used during development
  index.ts              server plugin (id "lazy", summary speech + /lazyctl)
  package.json          name opencode-lazy-voice; exports "." + "./gui-experimental"
  gui/plugin.toml       GUI manifest (id lazy, 4.1.0, contract 1.22, capabilities network + server-write)
  gui/init.ts           Lazy mode, Jarvis router, HUD, Lazy panel, footer Play buttons, slash commands, pills
  gui/icons/*.svg       lazy-mic, lazy-send, lazy-stop, lazy-play, lazy-speaker(-off), lazy-auto, lazy-manual, lazy-orb, lazy-spark
daemon/                 daemon.mjs + worker.ps1 (SAPI)
lib/                    config, sanitize, summarize, engines (SAPI/Piper), stt (Hex), opencode-bridge
bin/voice.mjs           CLI (bin name: lazy)
scripts/build-package.mjs   builds dist/opencode-lazy-voice (npm package + docs/ site + publish workflow)
site/                   marketing website (copied to docs/ in the published repo)
test/                   node:test suites
```

```powershell
node --test test/sanitize.test.mjs test/opencode-bridge.test.mjs test/stt.test.mjs test/summarize.test.mjs test/gui-plugin.test.mjs test/daemon.test.mjs
node scripts/build-package.mjs
cd dist/opencode-lazy-voice; npm pack --dry-run
```

**Tests: 29 / 29 pass** — 13 sanitizer, 3 bridge normalisers, 2 Hex STT, 8 summariser (marker preference, opener skipping, code stripping, truncation, checklist/percentage progress, titles), 2 GUI plugin (manifest/slash/server contract + full mocked-host Lazy mode: local AnyOS/progress answer, prompt composition with `delivery:"queue"`, listening while agent busy, details on request, Interrupt-only-Lazy, spoken stop, cancel refusal, queue failure report, Auto/Manual Play buttons, server/timeline/cached reply text, slash `/lazy` `/look` `/brief`, Lazy panel log, session isolation), 1 isolated daemon E2E (queue/stop/dedupe/security/Piper/SAPI/per-session overrides + FIFO, Auto/Manual gating, `mode:"session"`, call marker, call-active skip).

**Verified live:** OpenCode server prompt API accepts `delivery: "queue"` (scratch session created, prompted, deleted); plugin bundle reloads live; website QA at 1440 and 390; packaged runtime smoke test; daemon runs v4.1.0 with migrated config.

**Not verified in a real Desktop window:** the running Desktop app was started before the GUI part existed. HUD/panel/slash click-through and the real `Server.RequestAsync` prompt-queue path from inside the Desktop plugin are validated against the API contract, the live HTTP API and a mocked host — not by clicking in the app. Reload/enable **Lazy** in Settings → Extensions → Plugins (or restart Desktop) and report anything that differs.

---

## Pros & cons (short)

**Pros**: true Jarvis-style Lazy mode with one click; local answers about any session's status, progress and last update; writes structured goal/task prompts itself and queues them without ever interrupting or steering the agent; summary-only speech by default with full reply on request; Auto/Manual replies with Play buttons on every reply; Lazy panel with conversation log; `/lazy`, `/look`, `/brief` slash commands that always respond; uses the current model, tools and context; per-session voices/queue/stop; local-first, no API keys or cloud; MIT, readable, zero runtime npm dependencies.

**Cons**: depends on OpenCode's built-in `prompt.dictate`/Hex; 2.2 s pause can end a slow sentence early (countdown warns you); router is rule-based, so unusual phrasings may be treated as an agent instruction (a follow-up "cancel" will not undo a queued prompt; you can manage the inbox); progress is only quantitative when the reply contains a checklist or percentage, otherwise Lazy reports status and the last update without inventing a number; Desktop GUI plugin API is experimental (contract 1.22, OpenCode Desktop 2.6.x); one Lazy-mode session per window, switching sessions hangs up; Windows-first voices (macOS/Linux fallbacks basic); Piper adds ~290 MB and latency; English-centric; no always-on wake word; npm publishing / OpenDock listing pending maintainer `npm login`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| No Call / Auto / Voice pills, no Lazy panel or slash commands | Settings → Extensions → Plugins → enable/Reload **Lazy** (approve `network` + `server-write`) or restart OpenCode Desktop. |
| “Voice call can't start” | Built-in Hex dictation is unavailable: make sure Hex is running and dictation works in Desktop. |
| Agent did not receive my instruction | Check the toast/panel reply. If it says "I couldn't send that to the agent: …" the local server API rejected the prompt. If it says "Nothing heard yet", Lazy did not catch words. Lazy drafts can be inspected in the session's inbox in OpenCode. |
| Lazy answers instead of giving the instruction to the agent | Questions that start with look at / check / tell me / what is / how much / status / progress and mention a session or project are treated as status questions. Phrase tasks as instructions ("add…", "fix…", "tell the agent to…"). |
| Replies are silent | Check the mode pill (Auto vs Manual); in Manual press Play. `lazy status`; `lazy voice`; `lazy test`. |
| Everything is silent in Auto | Daemon offline (`lazy daemon start`), Voice off, or Lazy mode is active on another session. |
| HUD/panel says daemon offline | `lazy daemon start`; `lazy logs`. |
| Piper slow/failing | `lazy voice zira` (SAPI); check `%LOCALAPPDATA%\lazy\piper\venv` and `voices`; `ffplay` on PATH. |
| Lazy mode ended unexpectedly | Switching sessions, 60 s of silence, or saying "Lazy, stop" ends it. Toasts explain each. The agent keeps working regardless. |
| Old folder still exists | `%LOCALAPPDATA%\opencode-voice` is kept for migration; after confirming `%LOCALAPPDATA%\lazy` works, you may delete it. |

## License

MIT © 2026 geethudinoyt. Not affiliated with or endorsed by OpenCode, Anomaly, Hex, Piper or FFmpeg. Hex, OpenCode, Piper and FFmpeg are their authors' projects.
