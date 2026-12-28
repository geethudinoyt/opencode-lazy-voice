# Changelog

## 4.2.2 — Fix: Call button did nothing (own microphone capture instead of denied prompt.dictate)

- **Root cause of the static Call button:** the Call pill *was* loaded and clickable, but its click handler called `Commands.Run("prompt.dictate")`. OpenCode Desktop's plugin host denies host commands to package/user plugins (`Commands.Run: plugin may only run its own commands, allowlisted non-destructive UI commands, or (with server-write) session-mutating commands`), so the handler threw before any HUD, toast, chime or daemon call. The Dev probe (`--plugin-dir`) did not reproduce the denial, and the mocked test returned `true` for any command.
- **Fix — Lazy now owns its listening loop with public plugin APIs:**
  - `plugin.toml` declares `capabilities = ["network", "server-write", "microphone"]`. Reloading asks once to approve the new microphone permission.
  - Call starts `Audio.StartCaptureAsync({ format: "wav", channels: 1, sampleRate: 16000, maxSeconds: 30 })` (OpenCode's supervised capture, verified working on this machine) and watches `handle.Level` (normalized RMS) for voice activity.
  - After speech then 2.2 s of silence (or **Send now**, or a 22 s max utterance), capture stops and the WAV is POSTed (base64) to the daemon's existing `/stt` endpoint, which transcribes locally with `hex transcribe`. The transcript goes through the same router. Empty/no-speech results resume listening.
  - **The composer draft is never read or written during Lazy mode.** HUD shows voice activity ("Got it — pause and I'll handle it…"), wave and countdown from the last voice activity; listening pauses by cancelling capture whenever Lazy or the agent summary speaks, and resumes with a fresh capture after.
  - No `Commands.Run("prompt.dictate")` anywhere; static test asserts it.
- **Tests:** mock host now provides `Audio.StartCaptureAsync` (level signal, stop/cancel) and `/stt`; `voiceUtterance` drives mic activity + silence instead of composer text. 29/29 pass.
- **Real-host check:** isolated `opencode-desktop --plugin-dir D:\games\roh\plugin\gui --plugin-index` loads `lazy 4.2.2 (contract 1.22, Dev, On)` with panel, 10 commands, 2 slots and no errors. `Audio.StartCaptureAsync` probe in the real host returned a capture handle.
- **After updating:** click **Reload** for Lazy in Settings → Extensions → Plugins and approve the microphone capability if prompted (or fully restart Desktop once). Then click **Call** in a session.

## 4.2.1 — Fix: Lazy button/pills never appeared in OpenCode Desktop

- **Root cause:** `ctx.AddPanel({ ..., mobile: "tab" })` used the wrong shape for `PanelMobileView`. The real OpenCode Desktop host rejected setup with `PanelSpec: invalid type: string "tab", expected struct PanelMobileView` (verified with `opencode-desktop --plugin-dir` / `--plugin-index`, where the plugin showed state **Failed**). Because setup aborted at the panel registration, the host withdrew the pills, HUD, commands and slash commands too — the server half still loaded and `/api/plugin` reported the plugin active, so the missing button looked mysterious. Our mocked test host accepted any value for `mobile` and hid the bug.
- **Fix:** `mobile: { kind: "tab", title: "Lazy", icon: "lazy-orb", order: 20 }`. Also moved the 20 fps animation loop from `setInterval` to the documented cooperative `task.spawn` + `await task.wait(0.05)` clock (cleaner teardown via `state.disposed`).
- **Guard:** the manifest/contract test now asserts `init.ts` contains no timer globals, uses `await task.wait(0.05)`, and that the panel's `mobile` value is an object with `kind: "tab"`.
- **Real-host verification:** launched the real Desktop binary against the plugin with `--plugin-dir ... --plugin-index`; the plugin now loads as **On/Active** and registers its 3 composer pills, 2 slots, panel, menu item and 10 commands (see the 4.2.1 verification notes).
- **After updating:** reload **Lazy** in OpenCode Desktop (Settings → Extensions → Plugins → Reload), or fully quit and relaunch Desktop once. The **Call**, reply-mode and voice pills appear above the session composer (inside a session), the **Lazy** side panel opens from the palette command **Lazy: Open Lazy chat** or the **+** tab menu, and `Mod+Alt+L` toggles Lazy mode.

## 4.2.0 — Full OpenCode control, confirmations, memory, presence

### New
- **OpenCode control by voice and `/lazy`:** switch models (`Composer.SetModel` + `Models.List`; “switch to Claude Sonnet model”, “list models”, `/lazy model <name>`); switch agent modes Build / Plan / General / Explore (`Composer.SetAgent`; “plan mode”, “what mode am I in”); browse folders, search files and create folders through new daemon endpoints (`GET /fs/list`, `GET /fs/search`, `POST /fs/mkdir`); attach files with `Composer.AttachFile` (“attach src/daemon.mjs to the prompt”, “attach number six” after a listing/search); switch sessions (`Tabs.Open`; “switch to the AnyOS session”), create sessions (`POST /api/session`; “start a new session called Lab Notes”) and create a new project folder + session (“create a new project called Blank Lab” → asks for the folder → mkdir + session + open). Lazy mode follows session switches/new sessions/projects and keeps listening there.
- **Queue & guarded cancel:** “what's in the queue” lists OpenCode's inbox; “remove the last queued task” asks **confirm** before `DELETE /api/session/{id}/inbox/{itemId}`; “cancel the agent” / “stop the agent” asks for **“confirm cancel”** before `POST /api/session/{id}/interrupt` (`prompt.stop` only as fallback after confirmation). Any other reply cancels the request. Lazy still never interrupts or steers on its own.
- **Multi-turn clarifications:** vague commands (“do that”, “handle it”, bare “goal” / “task”) trigger one follow-up question and are not queued until answered; missing project paths are asked for. Plain “confirm”/“no” without a pending dialog are answered, never sent to the agent.
- **Cross-session memory** via the plugin `Store` (`lazy.memory.v2`): preferred voice (remembered when cycling/choosing voice and re-applied to new Lazy sessions without an override), recent goals (title/text/session/time), remembered projects (directory/title/count). Voice answers for “what were my recent goals?”, “my projects?”, “what do you remember?”.
- **Presence:** hotkey **`Mod+Alt+L`** bound to the Call / Lazy mode command (rebindable in Settings → Shortcuts); subtle synthesized WAV chimes (`POST /chime { kind: start|end|notify|confirm }`, played with ffplay or Windows SoundPlayer, `chimes` config flag); HUD/panel now say **“Listening to you…”** with a live indicator; greet variants (“At your service.”); help text updated.
- **Better router:** ordered deterministic intent rules for the new commands, original casing preserved for instructions/goals, greetings recognised (“hello”, “hi”, “good morning” no longer queued as agent work), `voice-next` / `set-mode` restored and covered by tests.

### Verified
- 29/29 tests pass (~31 s): GUI mocked-host test extended with model switching (success + unknown), agent switching, panel open/close, memory goals + preferred voice (applied to new sessions), queue list/confirm/remove, confirmed agent cancel (no API call before confirmation), browse/find/attach by index and path, session switch / new session / new project with path clarification (Lazy mode follows), vague-request clarification via slash, chimes, hotkey; daemon E2E extended with `/chime` (disabled for silence) and `/fs/list`, `/fs/search`, `/fs/mkdir`.
- Version 4.2.0 across plugin, GUI manifest, CLI and package; site updated to v4.2.0.

### Honest limitations
- **No always-on “Hey Lazy” wake word / hardware echo cancellation.** OpenCode's built-in Hex dictation does not expose continuous audio capture, and Lazy does not open a second microphone stream. Starting Lazy mode uses the hotkey, pill, panel or slash; “Hey Lazy …” works as a prefix inside Lazy mode; listening pauses whenever Lazy or the agent summary speaks so Lazy never transcribes itself.
- The router stays rule-based (with clarifications for vague commands); not every phrasing maps perfectly.
- Live Desktop click-through for the new Composer/Tabs/Server APIs is still unverified here (tested against the contract, the live HTTP API and the mocked host).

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
