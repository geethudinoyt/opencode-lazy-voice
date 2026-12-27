# Changelog

## 4.1.0 — Lazy mode: Jarvis conversations that never interrupt the agent

### New
- **Lazy mode rework.** One click on **Call** enters a continuous listening loop. Lazy captures each utterance (stopping Hex cleanly, restoring the user's own composer draft), routes it, answers or acknowledges in one short line, then listens again. Lazy never calls `prompt.submit` or `prompt.stop` any more.
- **Local router for questions.** "Look at the AnyOS project session and tell me how much is completed", "what's going on in this session", "what is the agent doing" are answered locally from `Sessions`, the timeline and session messages (falling back to `GET /api/session?limit=100` for sessions not in the app list). Answers cover status (idle / working / waiting / error), a summary of the last update, checklist or percentage progress when present, and request/reply counts. No agent call, no interruption.
- **Lazy writes and queues prompts.** Instructions and goal phrases ("set a goal to …", "tell the agent to …", anything task-like) become a structured prompt (`Lazy voice goal/request — title`, `Goal:`/`Request:`, autonomous-work instructions, `Summary for Lazy: …` requirement) posted to `POST /api/session/{id}/prompt` with `delivery: "queue"` — it waits for the current turn instead of steering or stopping it. Queue failures are reported honestly; there is no fallback that interrupts the agent.
- **Answers while the agent works.** Lazy keeps listening while the agent is busy (HUD shows "Agent working"); you can ask status questions and queue further instructions. When the agent finishes, listening pauses just for the spoken summary and restarts.
- **Summary-only speech.** Server plugin collects a turn's `session.text.ended` parts and speaks one gist on `session.execution.succeeded`: prefers the agent's `Summary for Lazy:` / `Summary:` line, otherwise first meaningful sentence(s) with code/table/markdown stripped; max ~260 chars. Optional `stream: true` restores per-part speech. "Read the full reply" / "what did it say about X" reads details explicitly; the Play button still reads the full reply.
- **Slash commands** (Desktop plugin, always answered with a toast + Lazy panel log entry + speech when voice is on): `/lazy <anything>` (router + `help`, `status`, `on`, `off`, `auto`, `manual`, `mode`, `look`, `goal`, `brief`, `voice`, `stop`, `ask`), `/look <session>`, `/brief <goal or task>`. Server/TUI control command renamed `/lazyctl`.
- **Lazy panel conversation log** (`LAZY CONVERSATION`) above `THIS SESSION`, with voice/slash exchanges, per-reply Play buttons, busy-agent status and a "Talk to Lazy" call button while the agent works.
- **Voice extras:** "help", "what model", "switch voice", "manual mode"/"auto mode", "read the full reply", "what did it say about …", "cancel" (explained, not executed), "Lazy, stop"/"hang up"/"end call". Interrupt and Stop voice stop only Lazy's speech and resume listening immediately.
- **Shared summariser** `lib/summarize.mjs` (packaged at `lib/` for the server plugin and `runtime/lib/` for the CLI) with `summarizeForSpeech`, `extractSummaryMarker`, `progressFromText`, `titleFromInstruction`; 8 new tests.

### Changed
- HUD steps are now **Listen / Route / Speak**; copy covers agent-working, Lazy speaking, Agent update and local routing.
- Version 4.1.0 across plugin, GUI manifest, CLI and package.
- Verified the live OpenCode prompt API accepts `delivery: "queue"` (scratch session created, prompted and deleted). The Desktop plugin's actual click-through/queue path is still validated against the contract + mocked host.

## 4.0.0 — Lazy: Jarvis-style voice copilot inside OpenCode Desktop

Renamed everywhere from ROH to **Lazy**: plugin ids (`lazy`), package (`opencode-lazy-voice`), repo, website, CLI (`lazy`), slash command (`/lazy`), data folder (`%LOCALAPPDATA%\lazy`), env vars (`LAZY_*`), icons (`lazy-*`) and site. Old settings and Piper voices migrate automatically on first run.

### New
- **Jarvis-style call HUD** in `composer.before`: pulsing orb with ripple rings, orbiting dots and gradient core, `LAZY · <current model>` eyebrow, Listen / Think / Speak steps, chat bubbles for your live dictation and the reply (thinking dots while waiting), 28-bar waveform, voice chip, Auto/Manual chip, timer, Send now/Interrupt and End.
- **Auto and Manual reply modes.** Auto reads every finished reply aloud. Manual keeps automatic replies quiet and adds a **Play reply** button under every finished assistant reply in the timeline (`session.message.footer` slot) and in the Lazy panel. In Auto mode the same button reads **Replay**. While that message plays it becomes **Stop** (“Reading this reply aloud”). Pressing Play replaces only that session's queue and speaks just that message; auto mode label returns after it ends.
- **Lazy side panel** (`Lazy: Open Lazy chat`): ChatGPT-style chat of the session's turns, model badge, voice and Voice on/off chips, big call button, End, custom Auto | Manual segmented control, mini waveform during calls, per-reply Play buttons and an empty state; clicking a bubble jumps to that message in the timeline.
- **Context menu** `Lazy: Read aloud` on assistant messages, using the message text directly.
- **Voice shortcut:** while listening, “Lazy, stop” / “Hey Lazy, cancel” / “Lazy, hang up” / “Lazy, end call” hangs up without sending; the composer is cleared.
- **Call isolation in the daemon:** `POST /call { sessionID, active }` marks the single call session. During a call only that session auto-speaks (even in Manual mode or Voice off); automatic replies from other sessions are skipped with `skipped: "call-active"` and keep their Play buttons. Starting a call stops only its own session's speech.
- **Per-session reply mode override** in `sessionPrefs[sessionID].speakMode`; `POST /speak mode: "session"` replaces only that session's queue; `/health` exposes `speakMode`, `callSessionID`, `current.messageID/source`, `queueMessageIDs`.
- **Server plugin** id `lazy`, `/lazy` command with `auto|manual|mode`, every automatic `/speak` marked `auto: true`, no project-directory filter (works in every workspace), failure announcements kept.
- **CLI:** `lazy mode [auto|manual]`, renamed help/status output, `lazy.cmd` shim from `npm run install-tool`.

### Changed / removed
- Removed the unused legacy browser Switchboard (`ui/`, `ui-demos/`) and the daemon's static UI serving / CLI `ui` command.
- Fixed HUD root using a proper vertical stack (`ui.col`) instead of an overlay box.
- `enabled: false` now only silences automatic replies; calls and explicit Play buttons still speak.
- Call timeout raised to 60 s; call marker cleared on End, dispose and session switch.
- Website rebuilt around Lazy: interactive Chat-style hero with Call loop, Auto/Manual toggle, Play buttons, orb HUD; updated features, comparison, pros & cons, install, architecture and FAQ.

## 3.0.0 — voice calls inside OpenCode Desktop

- Call mode built on OpenCode's built-in Hex dictation (`prompt.dictate` / `prompt.submit` / `prompt.stop`): 2.2 s pause with countdown or **Send now**; spoken replies; automatic re-listen.
- Animated corner HUD in `composer.before`, contextual Call pill and Voice pill, five palette commands.
- Per-session voices (`sessionPrefs`), per-job voice snapshots, FIFO queue, session-scoped stop; Piper lookup in data folder.
- npm package build (`opencode-roh-voice` 3.0.0), GitHub repo and website.

## 2.1.0 — Desktop buttons

- Added a GUI part (`plugin/gui/`) to the server plugin: composer pills Speak (built-in `prompt.dictate`) and Voice on/off (`/config`), plus palette commands.

## 2.0.0 — local TTS + Hex STT + demo call app

- Optional Piper neural voices, Hex `hex transcribe` speech-to-text, OpenCode bridge, and the experimental browser Switchboard UI (now removed).

## 1.0.0 — ROH

- Local TTS daemon speaking OpenCode replies through Windows SAPI, with `voice` CLI, `voice` shim, server plugin and `/voice` command.
