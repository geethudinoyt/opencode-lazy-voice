/* Lazy website interactions — zero dependencies, works from file:// too. */
(function () {
  "use strict";
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ---------- toast ---------- */
  var toastTimer = null;
  function toast(msg) {
    var t = $("#toast");
    if (!t) return;
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove("show"); }, 2100);
  }

  /* ---------- copy buttons ---------- */
  function legacyCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    document.body.removeChild(ta);
  }
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () { legacyCopy(text); });
    }
    legacyCopy(text);
    return Promise.resolve();
  }
  $$("[data-copy]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var text = btn.getAttribute("data-copy");
      copyText(text).then(function () {
        toast("Copied: " + text.slice(0, 52) + (text.length > 52 ? "…" : ""));
        var label = btn.querySelector("span");
        if (label) {
          var prev = label.textContent;
          label.textContent = "Copied!";
          btn.classList.add("copied");
          setTimeout(function () { label.textContent = prev; btn.classList.remove("copied"); }, 1600);
        }
      });
    });
  });

  /* ---------- header & mobile nav ---------- */
  var head = $(".site-head"), nav = $("#siteNav"), menuBtn = $("#menuBtn");
  function onScroll() { if (head) head.classList.toggle("scrolled", window.scrollY > 8); }
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();
  if (menuBtn && nav) {
    menuBtn.addEventListener("click", function () {
      var open = nav.classList.toggle("open");
      menuBtn.setAttribute("aria-expanded", String(open));
    });
    nav.addEventListener("click", function (e) {
      if (e.target && e.target.tagName === "A") {
        nav.classList.remove("open");
        menuBtn.setAttribute("aria-expanded", "false");
      }
    });
  }

  /* ---------- reveal on scroll ---------- */
  var revealEls = $$(".reveal");
  if (!("IntersectionObserver" in window) || reduced) {
    revealEls.forEach(function (el) { el.classList.remove("will-reveal"); });
  } else {
    revealEls.forEach(function (el) { el.classList.add("will-reveal"); });
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) {
          en.target.classList.add("in");
          io.unobserve(en.target);
        }
      });
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.06 });
    revealEls.forEach(function (el) { io.observe(el); });
  }

  /* ---------- interactive Lazy demo ---------- */
  var demo = $(".hero-demo");
  if (!demo) return;
  var els = {
    call: $("[data-demo-call]", demo), callLabel: $("[data-demo-call-label]", demo),
    mode: $("[data-demo-mode]", demo), modeLabel: $("[data-demo-mode-label]", demo),
    voice: $("[data-demo-voice]", demo), voiceLabel: $("[data-demo-voice-label]", demo),
    text: $("[data-demo-text]", demo), live: $("[data-demo-live]", demo),
    title: $("[data-demo-title]", demo), sub: $("[data-demo-sub]", demo), timer: $("[data-demo-timer]", demo),
    action: $("[data-demo-action]", demo), end: $("[data-demo-end]", demo),
    chip: $("[data-demo-voicechip]", demo), modeChip: $("[data-demo-modechip]", demo),
    hint: $("[data-demo-hint]", demo), wave: $("[data-demo-wave]", demo), steps: $("[data-demo-steps]", demo),
    chat: $("[data-demo-chat]", demo), restart: $("[data-demo-restart]", demo),
  };
  var BARS = 28, bars = [];
  if (els.wave) {
    for (var i = 0; i < BARS; i++) {
      var b = document.createElement("i");
      els.wave.appendChild(b);
      bars.push(b);
    }
  }
  var VOICES = ["Piper Amy", "System", "Piper Ryan"];
  var UTTER = [
    "add a test for the reconnect path and run it",
    "now explain what changed in one sentence",
    "also check why the daemon test was flaky",
  ];
  var REPLIES = [
    "Done — I added the reconnect test and the full suite passes. Every queued reply now plays in order.",
    "Short version: replies now follow the reply mode, Manual mode shows a Play button, and every call speaks only in its own session.",
    "Found it. The daemon test needed a longer timeout for Piper; I fixed the test and kept the FIFO order intact.",
  ];
  var msgSeq = 0;
  var st = {
    phase: "idle", mode: "auto", voiceOn: true, voice: 0, utter: 0, replyIdx: 0,
    elapsed: 0, typed: "", words: [], wordIdx: 0, countdown: 0, playing: "", sent: "",
  };
  var timers = { clock: null, listen: null, type: null, count: null, phase: null, play: null };

  function clearTimer(name) { if (timers[name]) { clearTimeout(timers[name]); clearInterval(timers[name]); timers[name] = null; } }
  function clearPlayTimer() { clearTimer("play"); }
  function clearCallTimers() {
    ["clock", "listen", "type", "count", "phase"].forEach(clearTimer);
  }
  function fmt(sec) {
    var m = Math.floor(sec / 60), s = sec % 60;
    return (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
  }
  function playBtnOf(id) { return els.chat ? els.chat.querySelector('.play-btn[data-play="' + id + '"]') : null; }
  function playRowOf(id) { var b = playBtnOf(id); return b ? b.closest(".msg-actions") : null; }

  function refresh() {
    var p = st.phase;
    demo.dataset.phase = p;
    demo.dataset.mode = st.mode;
    demo.dataset.state = p === "idle" && !st.playing ? "idle" : "active";
    demo.dataset.playing = st.playing || "";
    var inCall = p !== "idle";
    if (!inCall) {
      els.callLabel.textContent = "Call";
      els.call.dataset.mode = "idle";
      els.live.textContent = "○ idle";
      els.text.textContent = "";
    } else {
      els.live.textContent = "● in call";
      els.call.dataset.mode = p === "thinking" || p === "speaking" ? "interrupt" : "active";
      els.callLabel.textContent = p === "listening" ? "Send now" : p === "sending" ? "Sending…" : "Interrupt";
    }
    // HUD copy
    var accentVar = "amber";
    if (p === "listening") {
      els.title.textContent = "Listening…";
      els.sub.textContent = st.typed
        ? "Got it — pause and I'll send it, or click Send now."
        : "Speak naturally — Hex is writing your words.";
      els.hint.textContent = st.typed ? "Auto-send in " + Math.max(1, Math.ceil(st.countdown / 1000)) + "s" : "Built-in Hex dictation";
      els.action.textContent = "Send now";
      els.action.disabled = false;
      els.action.className = "hud-btn primary";
    } else if (p === "sending") {
      els.title.textContent = "Sending…";
      els.sub.textContent = "Handing your words to DeepSeek V4.1 Flash…";
      els.hint.textContent = "One moment";
      els.action.textContent = "Sending…";
      els.action.disabled = true;
      els.action.className = "hud-btn";
      accentVar = "amber";
    } else if (p === "thinking") {
      els.title.textContent = "Thinking…";
      els.sub.textContent = "DeepSeek V4.1 Flash is working on it — reading context and running tools.";
      els.hint.textContent = "Interrupt to talk over it";
      els.action.textContent = "Interrupt";
      els.action.disabled = false;
      els.action.className = "hud-btn";
      accentVar = "blue";
    } else if (p === "speaking") {
      els.title.textContent = "Speaking…";
      els.sub.textContent = "Lazy is reading the reply aloud. Interrupt to cut in.";
      els.hint.textContent = "Interrupt to talk over it";
      els.action.textContent = "Interrupt";
      els.action.disabled = false;
      els.action.className = "hud-btn";
      accentVar = "green";
    }
    if (inCall) {
      demo.dataset.accent = accentVar;
      els.timer.textContent = fmt(st.elapsed);
      var stepIdx = p === "thinking" ? 1 : p === "speaking" ? 2 : 0;
      if (els.steps) {
        $$(".hud-step", els.steps).forEach(function (el, i) {
          el.classList.toggle("on", i === stepIdx);
          el.classList.toggle("done", i < stepIdx);
        });
      }
    }
    // pills + chips
    els.modeLabel.textContent = st.mode === "manual" ? "Manual" : "Auto";
    els.mode.dataset.mode = st.mode;
    if (els.modeChip) {
      els.modeChip.textContent = "Mode: " + (st.mode === "manual" ? "Manual" : "Auto");
      els.modeChip.dataset.mode = st.mode;
    }
    if (els.chip) els.chip.textContent = "Voice: " + VOICES[st.voice];
    var playingNow = !!st.playing;
    els.voiceLabel.textContent = playingNow ? "Stop voice" : st.voiceOn ? "Voice on" : "Voice off";
    els.voice.dataset.mode = playingNow ? "stop" : st.voiceOn ? "on" : "off";
    // per-message play buttons
    $$(".play-btn", els.chat).forEach(function (btn) {
      var id = btn.getAttribute("data-play");
      var active = st.playing === id;
      btn.classList.toggle("playing", active);
      var label = $("[data-play-label]", btn);
      if (label) label.textContent = active ? "Stop" : st.mode === "manual" ? "Play reply" : "Replay";
      btn.setAttribute("aria-label", active ? "Stop reading this reply" : st.mode === "manual" ? "Play this reply aloud" : "Replay this reply aloud");
      var status = $("[data-play-status]", playRowOf(id));
      if (status) {
        status.textContent = active ? "Reading aloud…" : st.mode === "manual" ? "Manual mode" : "";
        status.classList.toggle("on", active);
      }
    });
  }

  /* waveform */
  function waveHeights(t) {
    var out = [];
    var phase = st.phase, speaking = phase === "speaking" || (!!st.playing && phase !== "listening" && phase !== "thinking" && phase !== "sending");
    for (var i = 0; i < BARS; i++) {
      var x = i / (BARS - 1), bell = 0.35 + 0.65 * Math.sin(Math.PI * x), v;
      if (reduced) v = speaking ? 0.48 + 0.3 * Math.sin(x * Math.PI) : 0.3 + 0.22 * Math.sin(x * 8);
      else if (speaking) v = 0.2 + 0.72 * Math.abs(Math.sin(x * 11 + t * 6.4) * Math.cos(x * 4.3 - t * 2.3)) * bell;
      else if (phase === "listening") v = st.typed ? 0.3 + 0.55 * Math.abs(Math.sin(x * 9 + t * 5.2)) * bell : 0.22 + 0.34 * (0.5 + 0.5 * Math.sin(x * 8 + t * 2.8)) * bell;
      else v = 0.2 + 0.28 * (0.5 + 0.5 * Math.sin(x * 9 + t * 3.4));
      out.push(Math.max(3, Math.min(24, Math.round(3 + 21 * v))));
    }
    return out;
  }
  var lastFrame = 0;
  function frame(now) {
    var active = st.phase !== "idle";
    if (!reduced && active && !document.hidden && now - lastFrame > 45) {
      lastFrame = now;
      var hs = waveHeights(now / 1000);
      for (var i = 0; i < BARS; i++) {
        bars[i].style.height = hs[i] + "px";
        bars[i].style.opacity = String(0.45 + 0.55 * (hs[i] / 24));
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  /* call flow */
  function clearTyping() {
    clearTimer("listen");
    clearTimer("type");
    clearTimer("count");
    st.typed = "";
    st.countdown = 0;
    els.text.textContent = st.typed;
  }
  function typeNext() {
    if (st.phase !== "listening") return;
    if (st.wordIdx >= st.words.length) { startCountdown(); return; }
    timers.type = setTimeout(function () {
      if (st.phase !== "listening") return;
      st.typed = (st.typed ? st.typed + " " : "") + st.words[st.wordIdx++];
      els.text.textContent = st.typed;
      refresh();
      typeNext();
    }, st.wordIdx === 0 ? 700 : 190);
  }
  function startCountdown() {
    st.countdown = 2000;
    if (st.phase === "listening") refresh();
    timers.count = setInterval(function () {
      if (st.phase !== "listening") { clearInterval(timers.count); return; }
      st.countdown -= 100;
      if (st.countdown <= 0) { clearInterval(timers.count); sendNow(); return; }
      refresh();
    }, 100);
  }
  function beginListening() {
    clearTimer("phase");
    clearTyping();
    st.phase = "listening";
    st.wordIdx = 0;
    st.words = UTTER[st.utter % UTTER.length].split(" ");
    st.utter++;
    els.text.textContent = "";
    refresh();
    timers.listen = setTimeout(function () { if (st.phase === "listening") typeNext(); }, 450);
  }
  function addReply(text) {
    msgSeq++;
    var id = "r" + msgSeq;
    var wrap = document.createElement("div");
    wrap.className = "demo-msg bot";
    wrap.setAttribute("data-demo-msg", id);
    var span = document.createElement("span");
    span.className = "msg-text";
    span.textContent = text;
    var row = document.createElement("div");
    row.className = "msg-actions";
    var btn = document.createElement("button");
    btn.className = "play-btn";
    btn.type = "button";
    btn.setAttribute("data-play", id);
    btn.innerHTML = '<svg class="play-ico" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7.5 5.2a1 1 0 0 1 1.52-.85l10.2 6.8a1 1 0 0 1 0 1.7l-10.2 6.8a1 1 0 0 1-1.52-.85V5.2Z"/></svg><svg class="stop-ico" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg><span data-play-label>Replay</span>';
    var status = document.createElement("span");
    status.className = "play-status";
    status.setAttribute("data-play-status", "");
    row.appendChild(btn);
    row.appendChild(status);
    wrap.appendChild(span);
    wrap.appendChild(row);
    els.chat.appendChild(wrap);
    while (els.chat.children.length > 3) els.chat.removeChild(els.chat.firstElementChild);
    return id;
  }
  function speakMessage(id, duration, onDone) {
    clearPlayTimer();
    st.playing = id;
    refresh();
    timers.play = setTimeout(function () {
      timers.play = null;
      if (st.playing !== id) return;
      st.playing = "";
      refresh();
      if (onDone) onDone();
    }, duration);
  }
  function stopSpeaking() {
    var wasCall = st.phase === "speaking";
    clearPlayTimer();
    st.playing = "";
    if (wasCall) { beginListening(); return; }
    refresh();
  }
  function sendNow() {
    if (st.phase !== "listening") return;
    if (!st.typed.trim()) { toast("Nothing to send yet — Hex is still listening."); return; }
    clearTimer("type"); clearTimer("count"); clearTimer("listen");
    st.sent = st.typed;
    st.typed = "";
    els.text.textContent = "";
    st.phase = "sending";
    refresh();
    clearTimer("phase");
    timers.phase = setTimeout(function () {
      if (st.phase !== "sending") return;
      st.phase = "thinking";
      refresh();
      timers.phase = setTimeout(function () {
        if (st.phase !== "thinking") return;
        var reply = REPLIES[st.replyIdx % REPLIES.length];
        st.replyIdx++;
        var id = addReply(reply);
        st.phase = "speaking";
        speakMessage(id, 3400, function () {
          if (st.phase === "speaking") beginListening();
        });
      }, 2000);
    }, 900);
  }
  function startCall() {
    if (st.phase !== "idle") return;
    clearPlayTimer();
    st.playing = "";
    st.elapsed = 0;
    els.timer.textContent = "00:00";
    timers.clock = setInterval(function () {
      if (st.phase === "idle") { clearInterval(timers.clock); return; }
      st.elapsed++;
      if (els.timer) els.timer.textContent = fmt(st.elapsed);
    }, 1000);
    beginListening();
    toast("Lazy is listening — pause and it sends. Say “Lazy, stop” to hang up.");
  }
  function interruptToListen() {
    if (st.phase !== "thinking" && st.phase !== "speaking") return;
    clearTimer("phase");
    clearPlayTimer();
    st.playing = "";
    beginListening();
    toast("Go ahead — Lazy stopped.");
  }
  function endCall() {
    clearCallTimers();
    clearPlayTimer();
    st.playing = "";
    st.phase = "idle";
    st.typed = "";
    els.text.textContent = "";
    refresh();
  }
  function primaryAction() {
    if (st.phase === "idle") startCall();
    else if (st.phase === "listening") sendNow();
    else if (st.phase === "sending") toast("Still sending — one moment.");
    else interruptToListen();
  }

  /* events */
  if (els.call) els.call.addEventListener("click", primaryAction);
  if (els.action) els.action.addEventListener("click", primaryAction);
  if (els.end) els.end.addEventListener("click", function () { endCall(); toast("Call ended."); });
  if (els.restart) els.restart.addEventListener("click", function () { endCall(); startCall(); });
  var toggleMode = function () {
    st.mode = st.mode === "auto" ? "manual" : "auto";
    refresh();
    toast(st.mode === "manual" ? "Reply mode: Manual — press Play under any reply. Calls still speak." : "Reply mode: Auto — replies are read aloud automatically.");
  };
  if (els.mode) els.mode.addEventListener("click", toggleMode);
  if (els.modeChip) els.modeChip.addEventListener("click", toggleMode);
  if (els.chip) els.chip.addEventListener("click", function () {
    st.voice = (st.voice + 1) % VOICES.length;
    refresh();
    toast("Session voice: " + VOICES[st.voice]);
  });
  if (els.voice) els.voice.addEventListener("click", function () {
    if (st.playing) { stopSpeaking(); toast("Stopped speaking."); return; }
    st.voiceOn = !st.voiceOn;
    refresh();
    toast(st.voiceOn ? "Voice on — replies follow the reply mode." : "Voice off — calls and Play buttons still speak.");
  });
  if (els.chat) els.chat.addEventListener("click", function (e) {
    var btn = e.target && e.target.closest ? e.target.closest(".play-btn") : null;
    if (!btn) return;
    var id = btn.getAttribute("data-play");
    if (st.playing === id) { stopSpeaking(); return; }
    speakMessage(id, 3000, null);
    toast("Lazy is reading this reply aloud.");
  });

  refresh();
})();
