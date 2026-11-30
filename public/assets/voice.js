// Office Hours: voice engine
//  OH.VOICES        the 4 tutor voices
//  OH.voice.speak() speaks text in the chosen voice: natural Deepgram Aura-2 voices from the server,
//                   falling back to the browser's built-in voices if the server can't be reached
//  OH.voice.stream() speaks a reply while it is still streaming in, sentence by sentence
//  OH.listen()      speech-to-text: the browser's speech recognition, or recording + Whisper on the server
(function () {
  const OH = window.OH;

  const VOICES = [
    { id: "thalia", name: "Thalia", vibe: "Warm & clear", accent: "American", emoji: "🌤️",
      sample: "Hi, I'm Thalia. Let's work through this together. No question is too small, I promise.",
      fb: { lang: /en[-_]US/i, name: /samantha|jenny|aria|zira|ava|allison|female/i, pitch: 1.05, rate: 1 } },
    { id: "apollo", name: "Apollo", vibe: "Relaxed & confident", accent: "American", emoji: "🎧",
      sample: "Hey, I'm Apollo. Tell me what's tripping you up, and we'll break it down step by step.",
      fb: { lang: /en[-_]US/i, name: /alex|guy|davis|david|tom|aaron|male/i, pitch: 0.92, rate: 0.98 } },
    { id: "pandora", name: "Pandora", vibe: "Calm & polished", accent: "British", emoji: "🫖",
      sample: "Hello, I'm Pandora. Shall we start with the big picture, and then fill in the details?",
      fb: { lang: /en[-_]GB/i, name: /kate|serena|libby|sonia|martha|female/i, pitch: 1, rate: 0.96 } },
    { id: "hyperion", name: "Hyperion", vibe: "Upbeat & easygoing", accent: "Australian", emoji: "🌊",
      sample: "G'day, I'm Hyperion. Let's make this stuff actually make sense. Where do you want to start?",
      fb: { lang: /en[-_]AU/i, name: /lee|william|gordon|male/i, pitch: 1, rate: 1.02 } },
  ];
  OH.VOICES = VOICES;

  /* ---------------- text prep ---------------- */
  function clean(md) {
    return String(md || "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^\s*\|?[-:| ]{3,}\|?\s*$/gm, "")
      .replace(/\|/g, ", ")
      .replace(/^#+\s*/gm, "")
      .replace(/^\s*>\s?/gm, "")
      .replace(/^\s*[-*•]\s+/gm, "")
      .replace(/[*_~]+/g, "")
      .replace(/\p{Extended_Pictographic}/gu, "")
      .replace(/\s*\n+\s*/g, ". ")
      .replace(/\.\s*\./g, ".")
      .replace(/\s{2,}/g, " ")
      .trim();
  }
  function chunks(text) {
    const sentences = text.match(/[^.!?]+(?:[.!?]+["')\]]*|$)/g) || [text];
    const out = [];
    let cur = "";
    for (const s of sentences.map((x) => x.trim()).filter(Boolean)) {
      if ((cur + " " + s).length > 260 && cur) { out.push(cur); cur = s; }
      else cur = cur ? cur + " " + s : s;
    }
    if (cur) out.push(cur);
    return out;
  }

  /* ---------------- engine state ---------------- */
  let voiceId = OH.store.get("voice", "thalia");
  let remoteOK = true;
  let gen = 0;
  const queue = [];
  let lastFetch = Promise.resolve();
  let loopRunning = false;
  let streamOpen = false;
  let wake = null;
  const listeners = new Set();
  const audio = new Audio();
  audio.preload = "auto";
  let ctx, analyser, data;

  function emit(on) { listeners.forEach((f) => f(on)); }

  async function fetchClip(text, voice, myGen) {
    if (!remoteOK) return null;
    try {
      const res = await fetch("/api/speak", { method: "POST", headers: OH.headers(), body: JSON.stringify({ text, voice }) });
      if (!res.ok || !(res.headers.get("content-type") || "").includes("audio")) throw new Error("no audio");
      const blob = await res.blob();
      if (myGen !== gen) return null;
      return URL.createObjectURL(blob);
    } catch {
      remoteOK = false; // stop trying the server this session; use browser voices instead
      return null;
    }
  }

  function enqueue(text) {
    const myGen = gen;
    const v = voiceId;
    const p = lastFetch.then(() => fetchClip(text, v, myGen));
    lastFetch = p.catch(() => {});
    queue.push({ text, p, myGen });
    if (wake) { wake(); wake = null; }
    if (!loopRunning) loop();
  }

  async function loop() {
    loopRunning = true;
    const myGen = gen;
    emit(true);
    while (myGen === gen) {
      if (!queue.length) {
        if (!streamOpen) break;
        await new Promise((r) => (wake = r));
        continue;
      }
      const item = queue.shift();
      const url = await item.p;
      if (myGen !== gen) break;
      if (url) await playUrl(url);
      else await browserSay(item.text);
    }
    if (myGen === gen) { loopRunning = false; emit(false); doneWaiters.splice(0).forEach((f) => f()); }
  }
  const doneWaiters = [];
  let endCurrent = null;

  function playUrl(url) {
    return new Promise((resolve) => {
      audio.src = url;
      audio.playbackRate = 1;
      const end = () => { endCurrent = null; audio.onended = audio.onerror = null; URL.revokeObjectURL(url); resolve(); };
      endCurrent = end;
      audio.onended = end;
      audio.onerror = end;
      ensureAnalyser();
      audio.play().catch(end);
    });
  }

  function pickBrowserVoice(v) {
    const all = window.speechSynthesis ? speechSynthesis.getVoices() : [];
    const en = all.filter((x) => /^en/i.test(x.lang));
    const nice = (x) => /natural|neural|premium|enhanced|google/i.test(x.name);
    const byLang = en.filter((x) => v.fb.lang.test(x.lang));
    const pool = byLang.length ? byLang : en;
    return (
      pool.find((x) => v.fb.name.test(x.name) && nice(x)) ||
      pool.find((x) => v.fb.name.test(x.name)) ||
      pool.find(nice) ||
      pool[0] ||
      null
    );
  }
  function browserSay(text) {
    return new Promise((resolve) => {
      if (!window.speechSynthesis) return resolve();
      const v = VOICES.find((x) => x.id === voiceId) || VOICES[0];
      const u = new SpeechSynthesisUtterance(text);
      const bv = pickBrowserVoice(v);
      if (bv) u.voice = bv;
      u.pitch = v.fb.pitch;
      u.rate = v.fb.rate;
      // safety net: some browsers never fire onend
      const t = setTimeout(resolve, 2500 + text.split(/\s+/).length * 450);
      u.onend = u.onerror = () => { clearTimeout(t); resolve(); };
      speechSynthesis.speak(u);
    });
  }
  if (window.speechSynthesis) speechSynthesis.onvoiceschanged = () => {};

  function ensureAnalyser() {
    try {
      if (!ctx) {
        ctx = new (window.AudioContext || window.webkitAudioContext)();
        const src = ctx.createMediaElementSource(audio);
        analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        data = new Uint8Array(analyser.frequencyBinCount);
        src.connect(analyser);
        analyser.connect(ctx.destination);
      }
      if (ctx.state === "suspended") ctx.resume();
    } catch {}
  }

  OH.voice = {
    clean,
    get id() { return voiceId; },
    set(id) { voiceId = id; OH.store.set("voice", id); },
    current: () => VOICES.find((v) => v.id === voiceId) || VOICES[0],
    get natural() { return remoteOK; },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    get speaking() { return loopRunning; },
    // Call from a tap/click so phones allow audio to play later
    unlock() {
      ensureAnalyser();
      try { audio.src = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA="; audio.play().catch(() => {}); } catch {}
    },
    stop() {
      gen++;
      queue.length = 0;
      streamOpen = false;
      lastFetch = Promise.resolve();
      if (wake) { wake(); wake = null; }
      audio.pause();
      endCurrent?.();
      window.speechSynthesis?.cancel();
      loopRunning = false;
      emit(false);
      doneWaiters.splice(0).forEach((f) => f());
    },
    speak(text) {
      this.stop();
      const parts = chunks(clean(text));
      if (!parts.length) return Promise.resolve();
      const done = new Promise((r) => doneWaiters.push(r));
      parts.forEach(enqueue);
      return done;
    },
    // Speak while text is still streaming in. push(fullTextSoFar), then end().
    stream() {
      this.stop();
      streamOpen = true;
      const myGen = gen;
      let used = 0;
      const done = new Promise((r) => doneWaiters.push(r));
      return {
        push(full) {
          if (myGen !== gen) return;
          const rest = full.slice(used);
          const m = rest.match(/^[\s\S]*[.!?:](?=["')\]]?\s)/);
          if (m && m[0].trim().length > 25) {
            used += m[0].length;
            chunks(clean(m[0])).forEach(enqueue);
          }
        },
        end(full) {
          if (myGen !== gen) return;
          const rest = clean(full.slice(used));
          used = full.length;
          if (rest) chunks(rest).forEach(enqueue);
          streamOpen = false;
          if (wake) { wake(); wake = null; }
          if (!loopRunning && !queue.length) { emit(false); doneWaiters.splice(0).forEach((f) => f()); }
        },
        done,
      };
    },
    // 0..1 loudness of the voice right now (drives the orb animation)
    level() {
      if (!loopRunning) return 0;
      if (analyser && !audio.paused) {
        analyser.getByteFrequencyData(data);
        let s = 0;
        for (let i = 0; i < data.length; i++) s += data[i];
        return Math.min(1, s / data.length / 90);
      }
      return 0.35 + Math.sin(Date.now() / 120) * 0.2; // browser voice: gentle fake pulse
    },
  };

  /* ---------------- Listening (speech → text) ---------------- */
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  OH.canListen = Boolean(SR || (navigator.mediaDevices && window.MediaRecorder));

  OH.listen = ({ onInterim, onFinal, onError, onLevel } = {}) => {
    let stopped = false;
    if (SR) {
      const rec = new SR();
      rec.lang = "en-US";
      rec.interimResults = true;
      rec.continuous = false;
      let finalText = "";
      rec.onresult = (e) => {
        let interim = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) finalText += e.results[i][0].transcript;
          else interim += e.results[i][0].transcript;
        }
        onInterim?.((finalText + " " + interim).trim());
      };
      rec.onerror = (e) => { if (e.error !== "no-speech" && e.error !== "aborted") onError?.(e.error === "not-allowed" ? "Microphone permission was blocked." : "Couldn't hear you clearly."); };
      rec.onend = () => onFinal?.(finalText.trim());
      try { rec.start(); } catch (e) { onError?.("Microphone is busy, try again."); }
      return { stop: () => { if (!stopped) { stopped = true; try { rec.stop(); } catch {} } }, cancel: () => { stopped = true; rec.onend = null; try { rec.abort(); } catch {} } };
    }

    // Fallback: record audio, stop after a pause in speech, send to Whisper on the server
    let mr, stream, actx, timer;
    let cancelled = false;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        mr = new MediaRecorder(stream);
        const parts = [];
        mr.ondataavailable = (e) => e.data.size && parts.push(e.data);
        mr.onstop = async () => {
          stream.getTracks().forEach((t) => t.stop());
          clearInterval(timer);
          actx?.close();
          if (cancelled) return;
          onInterim?.("Transcribing…");
          try {
            const res = await fetch("/api/transcribe", { method: "POST", headers: { ...OH.headers(), "content-type": mr.mimeType || "audio/webm" }, body: new Blob(parts, { type: mr.mimeType }) });
            const j = await res.json();
            if (!res.ok) throw new Error(j.error);
            onFinal?.(j.text || "");
          } catch (e) { onError?.(e.message || "Couldn't transcribe that."); onFinal?.(""); }
        };
        mr.start();
        // simple voice-activity detection: stop ~1.4s after you stop talking
        actx = new (window.AudioContext || window.webkitAudioContext)();
        const an = actx.createAnalyser();
        an.fftSize = 512;
        actx.createMediaStreamSource(stream).connect(an);
        const buf = new Uint8Array(an.fftSize);
        let heard = false, quietSince = Date.now();
        const started = Date.now();
        timer = setInterval(() => {
          an.getByteTimeDomainData(buf);
          let peak = 0;
          for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
          const lvl = peak / 128;
          onLevel?.(lvl);
          if (lvl > 0.08) { heard = true; quietSince = Date.now(); }
          const quietFor = Date.now() - quietSince;
          if ((heard && quietFor > 1400) || (!heard && quietFor > 7000) || Date.now() - started > 45000) {
            if (mr.state === "recording") mr.stop();
          }
        }, 80);
        onInterim?.("");
      } catch (e) {
        onError?.("Microphone permission was blocked.");
        onFinal?.("");
      }
    })();
    return {
      stop: () => { if (!stopped) { stopped = true; if (mr?.state === "recording") mr.stop(); } },
      cancel: () => { stopped = cancelled = true; if (mr?.state === "recording") mr.stop(); },
    };
  };
})();
