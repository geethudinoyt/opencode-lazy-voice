# Lazy — Jarvis-style voice copilot for OpenCode Desktop

Lazy turns OpenCode Desktop into a hands-free lab assistant **inside the app you already use**. One click on **Call** (or the hotkey **`Mod+Alt+L`**) enters **Lazy mode**: OpenCode's supervised **microphone capture** listens and **Hex** transcribes locally through Lazy's daemon, Lazy answers questions about your sessions itself, takes direct control of OpenCode when you ask (models, agent modes, files, sessions, projects, panels, queue), writes structured prompts for the agent and **queues them without ever interrupting the agent on its own**, then reads back only a short summary.

- **Lazy mode** — built on OpenCode's public `Audio.StartCaptureAsync` microphone capture (`microphone` capability) and local Hex transcription via the daemon `/stt` endpoint. Lazy never calls the host's `prompt.dictate` command (OpenCode denies it to package plugins) and **never reads or writes your composer draft** while listening.
- **Direct control of OpenCode** (voice or `/lazy`):
  - **Models:** “Switch to Claude Sonnet model”, “Use the GPT-5.2 model”, “List models”, `/lazy model DeepSeek`, `/lazy models`.
  - **Agent mode:** “Plan mode”, “Build mode”, “Switch to explore agent”, “What mode am I in”, `/lazy plan|build|general|explore`, `/lazy agent <name>`.
  - **Files / file manager:** “Browse this project”, “Browse src”, “Find files named daemon”, “Attach number six”, “Attach src/daemon.mjs to the prompt”, “Add file README.md to the prompt”, `/lazy browse [folder]`, `/lazy find <name>`, `/lazy attach <path>`.
  - **Sessions:** “Switch to the AnyOS session”, “Start a new session called Lab Notes”, `/lazy session <name>`, `/lazy sessions`, `/lazy new [session] [called …]`. Switching/creating while in Lazy mode keeps Lazy mode listening in the new session.
  - **Projects:** “Create a new project called Blank Lab” → Lazy asks for the folder, creates it with the daemon, starts a session there and opens it (Lazy mode follows if it was active). `/lazy project <path> [called …]`.
  - **Panels:** “Open the Lazy panel”, “Close the Lazy panel”.
  - **Queue & guarded cancel:** “What's in the queue” lists OpenCode's inbox; “Remove the last queued task” asks for **confirm** before deleting it; “Cancel the agent” / “Stop the agent” asks for **“confirm cancel”** before interrupting the running turn. “No” or anything else cancels the request. `/lazy queue`, `/lazy cancel agent`, `/lazy queue remove`, `/lazy confirm`, `/lazy no`.
- **Answers about your work locally:** “Look into the AnyOS project and tell me how much is completed”, “What's going on in this session?”, “What is the agent doing?” → status, summary of the last update, checklist or percentage progress when present, and request/reply counts. No agent call.
- **Prompts written & queued, never steered:** instructions and goals become a structured prompt (`Goal:`/`Request:`, autonomy + verify instructions, required `Summary for Lazy:` line) posted to `POST /api/session/{id}/prompt` with `delivery: "queue"`.
- **Summary-only speech:** the server half collects a finished turn's text parts and speaks **one concise gist** on success — the agent's summary line or the first meaningful sentences, with code/tables/logs/“I'll check…” fillers stripped (~260 chars). “Read the full reply” or “what did it say about reconnect?” gives detail on request; Play buttons read the full reply.
- **Multi-turn clarifications:** vague instructions (“do that”, “handle it”, bare “goal”/“task”) make Lazy ask one follow-up question first. Missing project paths are asked for. Confirmations are two-step.
- **Cross-session memory (plugin Store):** preferred voice (re-applied to new Lazy sessions), recent goals (“what were my recent goals?”), remembered projects (“my projects”). Stored privately via the OpenCode plugin Store.
- **Auto / Manual replies:** Auto reads one summary aloud per finished run; Manual stays quiet and puts **Play reply** (full reply) under every finished assistant reply, becoming **Replay** in Auto and **Stop** while playing.
- **Lazy panel:** ChatGPT-style chat of the session, `LAZY CONVERSATION` log of voice/slash exchanges, model badge, voice + Voice on/off chips, call/End, Auto | Manual control, live waveform, per-reply Play and jump-to-message.
- **Presence:** soft synthesized chimes (start / end / notify / confirm, local WAV via ffplay or Windows SoundPlayer), “Listening to you…” HUD/panel indicator, pulsing orb with ripple rings and orbiting dots, 28-bar waveform, hotkey `Mod+Alt+L` (Ctrl+Alt+L on Windows, Cmd+Option+L on macOS; rebindable). In Lazy mode “Hey Lazy …” / “Lazy …” prefixes are understood.
- **Fully local speech:** loopback daemon on `127.0.0.1:47654`; Piper neural voices (`piper:amy`, `piper:ryan`) or Windows SAPI (David / Zira); no API keys, no cloud, no telemetry. MIT, zero npm runtime dependencies (Node 18+).

Website: **https://geethudinoyt.github.io/opencode-lazy-voice/** (sources in `site/`, published from `docs/`).

---

## Install

**From GitHub (available now):**

```powershell
opencode plugin add github:geethudinoyt/opencode-lazy-voice
```

**From npm — package prepared, publishing pending:** the package is `opencode-lazy-voice` (keyword `opencode-plugin`, so directories like OpenDock pick it up automatically once published). Until then use GitHub or a local folder:

```jsonc
// ~/.config/opencode/opencode.json
{
  "plugins": [
    { "package": "D:/path/to/plugin", "options": { "port": 47654 } }
  ]
}
```

In this checkout the CLI is `node bin/voice.mjs …`; `npm run install-tool` registers the plugin and installs a `lazy` shim.

Then in OpenCode Desktop open **Settings → Extensions → Plugins**, enable/reload **Lazy** (approve `network`, `server-write` and `microphone`), or restart Desktop once if it is not listed. The hotkey can be changed in **Settings → Shortcuts**.

**If the Call pill does nothing:** you are probably on 4.2.0/4.2.1, where Call tried the host's `prompt.dictate` command, which OpenCode denies to package plugins. 4.2.2+ captures the microphone itself. Reload Lazy, approve the new microphone permission, then click **Call** inside a session. The HUD appears immediately (`Listening to you…`); speak and pause for about 2 seconds, and Lazy transcribes locally with Hex.

**Upgrading:** Lazy copies the old `config.json` into `%LOCALAPPDATA%\lazy` and reuses the old Piper folder through a directory junction. `LAZY_*` env vars are used (old `OPENCODE_VOICE_*` accepted). The legacy browser Switchboard (`ui/`, `ui-demos/`) was removed.

**Requirements:** OpenCode Desktop 2.6.x (contract 1.22+ with `Audio.StartCaptureAsync`), Hex CLI on PATH for local transcription (`hex transcribe`), Node.js 18+ on PATH. Windows SAPI works out of the box; Piper is optional; macOS/Linux voices are much less tested. Allow microphone access for OpenCode in Windows privacy settings.

---

## Using Lazy

### Pills above the prompt

| Pill | Idle | In Lazy mode | What it does |
|---|---|---|---|
| **Call** | `Call` | `Send now` → `Working…` → `Interrupt` | One click (or `Mod+Alt+L`) enters Lazy mode. Listening: click = handle what you said now. Routing: `Working…`. Lazy speaking: click = stop Lazy's speech and listen again — the agent keeps working. |
| **Auto / Manual** | `Auto` or `Manual` | same | Auto = one short summary read aloud when the agent finishes. Manual = Play button under each finished reply. |
| **Voice on/off** | `Voice on` / `Voice off` | `Stop voice` while Lazy speaks | Toggles automatic speech. While speaking it stops Lazy and listens again (session-scoped inside a call). |

### Lazy mode phases

| Phase | Colour | What happens | Controls |
|---|---|---|---|
| **Listening to you…** | amber | Supervised microphone capture is recording; the HUD waveform and countdown react to voice activity. Your composer draft is never touched. While the agent works the HUD shows *Agent working* and Lazy keeps listening. | Pause for ~2 s, or **Send now**. **End**. “Lazy, stop”. |
| **Working on it…** | amber-orange | Lazy stops capture, sends the WAV to the daemon (`POST /stt`, local Hex), gets the transcript and routes it (local answer, control action, clarification, confirmation or queued agent prompt). | — |
| **Lazy speaking… / Agent update…** | green | Lazy speaks its own short answer/ack, or the agent's one-line summary. Microphone capture is cancelled only while speech plays. | **Interrupt** / **Stop voice** stops Lazy and listens again. |
| **Listening to you…** again | amber | As soon as Lazy's speech queue is empty (+0.5 s grace), a fresh capture starts. | Keep talking. |

**Never interrupts on its own:** Lazy never calls `prompt.stop` or steers automatically. **Interrupt** / **Stop voice** / **End** / switching sessions / “Lazy, stop” only affect Lazy. The agent keeps working. Interrupting the running agent requires “cancel the agent” → **“confirm cancel”**; removing a queued item requires “remove the last queued task” → **“confirm”**. Anything else backs out. 60 s without speech ends Lazy mode. Switching sessions ends Lazy mode (but voice “switch to … session” moves Lazy mode to the new session).

**Echo-safe listening:** the capture is cancelled (audio discarded) whenever Lazy or the agent summary is speaking and restarted after the speech queue drains, so Lazy does not transcribe its own voice (half-duplex; no hardware echo cancellation). **There is no always-on “Hey Lazy” background wake word yet** — the microphone is only captured while Lazy mode is active and speaking has stopped. Use the **hotkey `Mod+Alt+L`**, the Call pill, the panel or slash commands to start Lazy mode; inside Lazy mode “Hey Lazy …” works as a prefix. A 22-second utterance is transcribed automatically, and 60 seconds with no speech ends Lazy mode.

### What you can say (examples)

| Say | Result |
|---|---|
| “Look at the AnyOS project session and tell me how much is completed” | Local answer: status, last update summary, checklist/percentage, counts. |
| “What's going on in this session?” / “What is the agent doing?” | Local status of current session. |
| “Set a goal to add reconnect tests and fix the flaky daemon test” | Structured goal prompt queued with `delivery: "queue"`; remembered. |
| “Tell the agent to update the README…” | Structured request prompt queued. |
| “Read the full reply” / “What did it say about reconnect?” | Full reply / matching sentences on request. |
| “Switch to Claude Sonnet model” / “Use the GPT-5.2 model” / “List models” | Switches the composer model / lists catalog. |
| “Plan mode” / “Build mode” / “Switch to explore agent” / “What mode am I in” | Switches agent / reports current. |
| “Browse this project” / “Browse src” / “Find files named daemon” | Lists folders/files or searches this workspace via the local daemon. |
| “Attach number six” / “Attach src/daemon.mjs to the prompt” | Attaches a file card to the composer via `Composer.AttachFile`. |
| “Switch to the AnyOS session” / “Start a new session called Lab Notes” | Switches / creates and opens a session; Lazy mode follows. |
| “Create a new project called Blank Lab” → (asks path) → “D:\games\blank-lab” | Creates folder, session there, opens it; Lazy mode follows. |
| “What's in the queue” / “Remove the last queued task” → “Confirm” | Lists inbox; removes one item only after explicit confirm. |
| “Cancel the agent” → “Confirm cancel” | Interrupts the running turn only after explicit confirm (HTTP `/interrupt`). |
| “Open / close the Lazy panel” | Opens/closes the side panel. |
| “What were my recent goals” / “My projects” / “What do you remember” | Cross-session memory answers. |
| “Switch voice” / “Manual mode” / “Auto mode” / “Help” / “What model are you using” | Local controls. |
| “Lazy, stop” / “Hang up” / “End call” | Leaves Lazy mode. |

`/lazy` subcommands mirror all of these: `model`, `models`, `agent`, `plan|build|general|explore`, `attach`, `browse`, `find`, `sessions`, `session`, `new`, `project`, `queue`, `cancel agent`, `cancel queue`, `confirm`, `no`, plus `help`, `status`, `on`, `off`, `auto`, `manual`, `mode`, `voice`, `stop`, `look`, `goal`, `brief`, `do`, `ask`. `/look <session>` and `/brief <goal>` remain top-level slash commands. `/lazyctl` is the server/TUI control command.

### Auto vs Manual replies and Play

- **Auto**: one summary per successful execution via `/speak { auto: true, summary: true }`, FIFO, per-session voice snapshot.
- **Manual**: automatic summaries skipped (`skipped: "manual"`); footer under each finished assistant reply (`session.message.footer`) shows **▶ Play reply** (or **Replay** in Auto, **■ Stop** while playing). Play reads the **full reply** from the live cache, timeline summary or `GET /api/session/{id}/message/{mid}` (text parts only), via `POST /speak { mode: "session", force: true }`, replacing only that session's queue.
- Per-session `speakMode` override; right-click **Lazy: Read aloud**; other sessions stay silent (`skipped: "call-active"`) during Lazy mode.

---

## Architecture

```
OpenCode Desktop window
└─ Lazy — gui/init.ts (capabilities: network, server-write, microphone)
     ├─ Lazy mode: Audio.StartCaptureAsync (WAV 16 kHz mono) → silence detection → daemon POST /stt (Hex CLI)
     │     → routeUtterance() → deterministic router + clarifications/confirmations
     │     ├─ local answers: session status/progress, details, memory, help/control
     │     ├─ OpenCode control: Composer.SetModel / SetAgent / AttachFile, Tabs.Open, Layout panels,
     │     │     Server.RequestAsync POST /api/session, GET/DELETE inbox, POST interrupt (confirmed only),
     │     │     Store.Value("lazy.memory.v2") for memory, daemon /fs/* for browse/search/mkdir, /chime
     │     └─ agent prompts → Server.RequestAsync POST /api/session/{id}/prompt { delivery: "queue" }
     ├─ pills (Call / Auto-Manual / Voice), HUD (composer.before), footer Play slot, Lazy panel,
     │     slash commands /lazy /look /brief, menu Lazy: Read aloud, hotkey Mod+Alt+L on call
     └─ polls daemon /health + listens to Server.OnEvent("session."), Sessions.Changed, Timeline.Changed

OpenCode Desktop host
└─ Audio service: supervised microphone capture (StartCaptureAsync / Level / StopAsync / Cancel)

OpenCode server
└─ Lazy server plugin — server/index.ts (id: lazy, TUI /lazyctl, imports lib/summarize.mjs)
     ├─ collects session.text.ended parts per session
     ├─ session.execution.succeeded → summarizeForSpeech(parts) → POST /speak { text, auto: true, summary: true }
     └─ execution.started/failed/interrupted → session-scoped stop / short failure notice

Lazy daemon — runtime/daemon/daemon.mjs (127.0.0.1:47654)
     ├─ speech: FIFO queue, per-session voice/rate/volume/mode snapshot, /call marker, manual/call-active gating,
     │     Piper neural (data dir piper/ or repo tts/) or Windows SAPI (worker.ps1)
     ├─ /chime: subtle synthesized WAV chimes (ffplay → Windows SoundPlayer fallback; chimes config flag)
     ├─ /fs/list, /fs/search, /fs/mkdir: loopback file explorer helpers for Lazy's browse/find/attach/project commands
     └─ /health exposes speaking, current{messageID,source}, queue IDs, callSessionID, speakMode, sessionPrefs, voices, chimes
```

**Summary speech (`lib/summarize.mjs`)** — `summarizeForSpeech` prefers a `Summary for Lazy:` / `Summary:` line; otherwise strips code fences, tables, links, inline code, skips acknowledgements and “I'll check…” openers, and returns the first one or two meaningful sentences capped at ~260 characters. `progressFromText` reads `- [x]` checklists and explicit percentages; `titleFromInstruction` makes short prompt titles. Packaged at `lib/summarize.mjs` (for the server plugin) and `runtime/lib/summarize.mjs`.

**Security:** daemon binds loopback only, rejects non-loopback Host headers, and (`/fs/*`, `/chime`, `/config`, `/speak`, `/stop`, `/call`) only accepts same-origin browser requests or JSON POSTs with `Content-Type: application/json`. `/fs/*` can read any folder the OS user can read and `mkdir` under any path — it is a local-first personal tool, so do not expose port 47654.

---

## Voices

| Engine | Voices | Notes |
|---|---|---|
| Windows SAPI (`worker.ps1`) | Microsoft David Desktop, Microsoft Zira Desktop (plus Windows-installed voices) | Zero install, instant. |
| Piper neural (`PiperEngine`) | `piper:amy`, `piper:ryan` (en_US medium) | More human; optional ~290 MB; ~1.5–4 s before speech starts. |

Per-session voice: HUD/panel **Voice: …** chip, `Lazy: Cycle voice for this session`, or “switch voice”. The chosen voice is remembered as preferred and re-applied to new Lazy sessions without an explicit per-session override. Global default: `lazy voice amy|ryan|zira|david|default` or `POST /config { voice }`.

**Piper setup (optional).** The daemon looks in `%LOCALAPPDATA%\lazy\piper` first (auto-linked to the old `opencode-voice\piper` on first run), then `<runtime>/tts`; each home needs `voices/<name>.onnx` + `.onnx.json` and `venv/`:

```powershell
$p = "$env:LOCALAPPDATA\lazy\piper"
python -m venv "$p\venv"
& "$p\venv\Scripts\python.exe" -m pip install piper-tts==1.9.2
New-Item -ItemType Directory -Force "$p\voices" | Out-Null
# put en_US-amy-medium.onnx (+ .onnx.json) and ryan from huggingface.co/rhasspy/piper-voices into "$p\voices"
lazy daemon restart
lazy voice amy
```

`ffplay` (FFmpeg) must be on PATH for Piper playback and preferred for chimes. Missing Piper falls back to SAPI.

---

## Configuration

`%LOCALAPPDATA%\lazy\config.json` (`LAZY_HOME` overrides folder). `POST /config` or `/lazyctl`; restart daemon after hand edits.

| Key | Meaning |
|---|---|
| `enabled` | Automatic summary speech on/off (Lazy mode, Lazy answers and Play buttons still speak). |
| `speakMode` | `"auto"` (summaries aloud) or `"manual"` (Play under each reply). |
| `voice` / `ttsEngine` | Global voice and engine. |
| `rate` / `volume` | `-10…10` / `0…100`. |
| `sessionPrefs` | `{ [sessionID]: { voice?, rate?, volume?, speakMode? } }`. |
| `chimes` | `true` (default) subtle presence chimes; `false` silences them. |
| `stripCode` / `announceCode` / `maxChars` | Speech sanitising. |
| `idleExitMinutes` / `port` | Daemon idle exit (30) and loopback port (47654). |

Memory lives in the OpenCode plugin Store under `lazy.memory.v2` (`preferredVoice`, `goals`, `projects`, `history`) — separate from the daemon config. Lazy settings vs global config: `Lazy: Toggle Auto / Manual replies` etc. Plugin options: `{ "port": 47654 }`; `LAZY_PORT`, `LAZY_HOME`, `LAZY_DAEMON`, `LAZY_NODE`, `LAZY_POWERSHELL`, `LAZY_HEX`, `LAZY_SERVICE_JSON` (old `OPENCODE_VOICE_*` accepted).

---

## CLI (`lazy`)

`lazy status | on | off | toggle | mode [auto|manual] | stop | voices | voice [name] | rate [n] | volume [n] | say "<text>" [--wait] | test [text] | transcribe <file> | config | where | logs [n] | daemon start|stop|restart|status|run`.

---

## Local HTTP API (`127.0.0.1:47654`)

- `GET /health` → `{ ok, app: "lazy", version: "4.2.2", enabled, speakMode, chimes, callSessionID, speaking, current { id, sessionID, messageID, source, … }, queued, queueSessionIDs, queueMessageIDs, voices, configuredVoice, sessionPrefs, engine, ttsEngine, stt, opencode, recent, … }`
- `POST /speak` `{ text, sessionID?, messageID?, ordinal?, eventID?, mode?: "queue"|"interrupt"|"session", source?, auto?, force? }` → snapshot + queue; skips: `disabled`, `manual`, `call-active`, `empty`, `duplicate`.
- `POST /stop` `{ sessionID?, reason? }`, `POST /call` `{ sessionID, active }`, `POST /config` (global or `{ sessionID, …, clear? }`).
- `POST /chime` `{ kind: "start"|"end"|"notify"|"confirm" }` → `{ ok, kind, played }`.
- `GET /fs/list?path=` → `{ ok, path, parent, entries:[{ name, path, isDir, size }] }`; `GET /fs/search?dir=&q=&limit=` → `{ ok, dir, query, matches:[{ name, path, rel, isDir }] }`; `POST /fs/mkdir { path }` → `{ ok, path, existed }`.
- `POST /stt`, `POST /shutdown`, legacy `/api/opencode/*` proxies remain.

---

## Repository layout & development

```
plugin/index.ts          server plugin (id "lazy", summary speech, /lazyctl)
plugin/gui/init.ts       Lazy mode, router, OpenCode control, HUD, Lazy panel, footer Play, slash commands, hotkey
plugin/gui/icons/*.svg   lazy-mic, lazy-send, lazy-stop, lazy-play, lazy-speaker(-off), lazy-auto, lazy-manual, lazy-orb, lazy-spark
daemon/                  daemon.mjs (speech, chimes, /fs helpers) + worker.ps1 (SAPI)
lib/                     config, sanitize, summarize, engines, stt, opencode-bridge
bin/voice.mjs            CLI (bin name: lazy)
scripts/build-package.mjs   builds dist/opencode-lazy-voice (npm package + docs/ site + publish workflow)
site/                    website (copied to docs/ in the published repo)
test/                    node:test suites
```

```powershell
node --test test/sanitize.test.mjs test/opencode-bridge.test.mjs test/stt.test.mjs test/summarize.test.mjs test/gui-plugin.test.mjs test/daemon.test.mjs
node scripts/build-package.mjs
cd dist/opencode-lazy-voice; npm pack --dry-run
```

**Tests: 29 / 29 pass** — 13 sanitizer, 3 bridge normalisers, 2 Hex STT, 8 summariser, 2 GUI plugin (manifest/contract + full mocked-host Lazy mode: local session answers, queued prompts, details, Interrupt, spoken stop, Auto/Manual Play buttons, slash commands, panel; **plus** model switching, Build/Plan switch, panel open/close, memory goals/projects/voice, browse/find/attach, switch/new session, new project via clarification, queue list/remove with confirmation, agent cancel with confirmation, vague-request clarification, chimes, hotkey), 1 isolated daemon E2E (speech queue/stop/dedupe/security/Piper/SAPI/per-session/prefs/FIFO + chime endpoint + `/fs/list`, `/fs/search`, `/fs/mkdir`).

**Verified live:** OpenCode reloads the plugin (id `lazy` active server + GUI); prompt API accepts `delivery: "queue"`; daemon runs v4.2.2 with chimes and fs endpoints; packaged runtime smoke-tested; website QA at 1440/390.

**Not verified in a real Desktop window:** the running Desktop app was started before the GUI part existed. HUD/panel click-through, `Composer.SetModel/SetAgent/AttachFile`, `Tabs.Open`, and real `Server.RequestAsync` calls to `/api/session` / inbox / interrupt are validated against the plugin API contract, the live HTTP API and a mocked host — not by clicking inside Desktop. Reload/enable **Lazy** in Settings → Extensions → Plugins (or restart Desktop) and report anything that differs.

---

## Pros & cons (short)

**Pros:** real Jarvis-style Lazy mode with hotkey; local answers about sessions/progress; full practical OpenCode control (models, agent modes, files, sessions, projects, panels, queue); prompts written and queued without automatic interruption; destructive actions only after explicit confirmation; multi-turn clarifications; cross-session memory; summary-only speech with full reply on request; Auto/Manual Play buttons; Lazy panel with conversation log; `/lazy`, `/look`, `/brief`; subtle chimes, “Listening to you…” presence; uses the current model and tools; per-session local Piper/SAPI voices; local-first, no API keys/cloud; MIT, zero runtime npm dependencies.

**Cons:** **no always-on “Hey Lazy” background wake word / true echo cancellation** — uses hotkey `Mod+Alt+L` (plus prefix inside Lazy mode) and pauses listening while speaking; router is rule-based, so unusual phrasings may be treated as instructions (it asks a clarifying question only for clearly vague ones); progress is quantitative only when the reply has a checklist or percentage; file attach/browse relies on local paths/daemon and OpenCode's `AttachFile` (files outside the workspace may be refused); one Lazy-mode session per window (it follows voice session switches/new sessions/projects); depends on built-in Hex dictation and experimental Desktop plugin API (contract 1.22, 2.6.x); changing models/agents only affects the active composer/session; Windows-first voices; Piper adds ~290 MB/latency; English-centric; npm publishing/OpenDock listing pending `npm login`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| No pills / Lazy panel / slash commands | Settings → Extensions → Plugins → enable/Reload **Lazy** (approve `network` + `server-write`) or restart Desktop. |
| Hotkey does nothing | Default is `Mod+Alt+L`; check Settings → Shortcuts for a conflict or rebind it. |
| “Voice call can't start” | Microphone capture unavailable: approve the plugin's `microphone` capability on reload, connect a microphone, and allow OpenCode microphone access in Windows privacy settings. If it starts but says “Dictation stopped”, make sure `hex` is on PATH (`hex --version`). |
| Call pill visible but clicking did nothing | On 4.2.0/4.2.1 the click was denied at `prompt.dictate`. Update to 4.2.2+, Reload Lazy and approve microphone. |
| “I couldn't switch to … mode” | That agent isn't selectable in this composer; try build or plan. |
| “I couldn't find a model matching …” | Say “list models” and use a name/provider from the catalog. |
| Attach fails | Use a path inside the current workspace or a folder you can browse; external paths may be refused by `AttachFile`. |
| Agent received nothing | Check the toast: “I couldn't send that to the agent: …” means the server rejected the prompt. If Lazy asked a clarification, answer it first. |
| Cancel didn't stop the agent | Interrupting requires two steps: “cancel the agent” then **“confirm cancel”**. Queued items stay unless removed separately. |
| Replies silent | Mode pill (Auto/Manual), `lazy status`, `lazy test`; enable Voice. |
| HUD says daemon offline | `lazy daemon start`; `lazy logs`. Folder browse/find/attach and chimes need the daemon too. |
| No chimes | `POST /config { chimes: true }` or edit config; ffplay or Windows SoundPlayer is used. |
| Piper slow/failing | `lazy voice zira`; check `%LOCALAPPDATA%\lazy\piper`; `ffplay` on PATH. |

## License

MIT © 2026 geethudinoyt. Not affiliated with or endorsed by OpenCode, Anomaly, Hex, Piper or FFmpeg. Hex, OpenCode, Piper and FFmpeg are their authors' projects.
