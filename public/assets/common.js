// Office Hours — shared browser code (storage, API calls, PDF reading, material loader, UI helpers)
(function () {
  const OH = (window.OH = {});

  /* ---------------- Safe localStorage ---------------- */
  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem("oh." + key);
        return v == null ? fallback : JSON.parse(v);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem("oh." + key, JSON.stringify(value));
        if (key !== "theme" && key !== "accessCode") OH.account?.changed();
        return true;
      } catch (e) {
        toast("Your browser storage is full — delete an old material in the library.", true);
        return false;
      }
    },
  };
  OH.store = store;

  /* ---------------- Theme ---------------- */
  const savedTheme = store.get("theme", null);
  if (savedTheme) document.documentElement.dataset.theme = savedTheme;
  OH.toggleTheme = () => {
    const isDark =
      document.documentElement.dataset.theme === "dark" ||
      (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
    const next = isDark ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    store.set("theme", next);
  };

  /* ---------------- Nav ---------------- */
  OH.nav = (active) => {
    const el = document.createElement("nav");
    el.className = "nav";
    el.innerHTML = `
      <a class="brand" href="index.html"><span class="brand-mark">✦</span><span class="label">Office Hours</span></a>
      <div class="nav-links">
        <a href="index.html" data-k="home">Home</a>
        <a href="tutor.html" data-k="tutor">AI Tutor</a>
        <a href="talk.html" data-k="talk">Talk</a>
        <a href="notes.html" data-k="notes">Notes</a>
        <a href="study.html" data-k="study">Study Lab</a>
        <a href="progress.html" data-k="progress">Progress</a>
      </div>
      <span class="user-chip" id="time-chip" title="Time studied" style="cursor:default;padding:0 12px"></span><button class="user-chip" id="user-chip" title="Your account"></button>
      <button class="icon-btn" id="theme-btn" title="Light / dark" aria-label="Toggle light or dark mode">◐</button>`;
    el.querySelector(`[data-k="${active}"]`)?.classList.add("active");
    el.querySelector("#theme-btn").onclick = OH.toggleTheme;
    document.body.prepend(el);
    OH.account.renderChip(); OH.timer.start(active);
    if (active !== "home") OH.account.require(); // tools need a username; the home page stays open to everyone
  };

  /* ---------------- Toast ---------------- */
  function toast(msg, isErr) {
    let box = document.querySelector(".toasts");
    if (!box) {
      box = document.createElement("div");
      box.className = "toasts";
      document.body.appendChild(box);
    }
    const t = document.createElement("div");
    t.className = "toast" + (isErr ? " err" : "");
    t.textContent = msg;
    box.appendChild(t);
    setTimeout(() => t.remove(), isErr ? 6000 : 3200);
  }
  OH.toast = toast;

  /* ---------------- Markdown ---------------- */
  OH.md = (text) => {
    const raw = window.marked ? marked.parse(text || "", { breaks: true }) : escapeHtml(text);
    return window.DOMPurify ? DOMPurify.sanitize(raw) : raw;
  };
  const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  OH.esc = escapeHtml;

  /* ---------------- Materials library ---------------- */
  OH.materials = {
    list: () => store.get("materials", []),
    save(list) {
      return store.set("materials", list);
    },
    active() {
      const id = store.get("active", null);
      const list = this.list();
      return list.find((m) => m.id === id) || list[0] || null;
    },
    setActive(id) {
      store.set("active", id);
      window.dispatchEvent(new CustomEvent("oh:material"));
    },
    add(m) {
      const list = this.list();
      const item = { id: "m" + Date.now().toString(36), added: Date.now(), ...m };
      list.unshift(item);
      if (!this.save(list)) return null;
      this.setActive(item.id);
      return item;
    },
    update(id, patch) {
      const list = this.list();
      const i = list.findIndex((m) => m.id === id);
      if (i >= 0) {
        list[i] = { ...list[i], ...patch };
        this.save(list);
      }
    },
    remove(id) {
      this.save(this.list().filter((m) => m.id !== id));
      if (store.get("active") === id) store.set("active", null);
      window.dispatchEvent(new CustomEvent("oh:material"));
    },
  };

  /* ---------------- Stats (for the Progress page) ---------------- */
  OH.stats = {
    get: () => ({ questions: 0, days: {}, quizzes: [], teachbacks: [], confusions: [], cards: { seen: 0, known: 0 }, ...(store.get("stats", null) || {}) }),
    bump(fn) {
      const s = this.get();
      fn(s);
      const day = new Date().toISOString().slice(0, 10);
      s.days[day] = (s.days[day] || 0) + 1;
      store.set("stats", s);
    },
  };

  /* ---------------- API ---------------- */
  let statusPromise;
  OH.status = () => (statusPromise ||= fetch("/api/status").then((r) => r.json()).catch(() => ({ provider: "offline", maxChars: 30000 })));

  function headers() {
    const h = { "content-type": "application/json" };
    const code = store.get("accessCode", "");
    if (code) h["x-access-code"] = code;
    return h;
  }
  OH.headers = headers;
  async function handleAuth(res) {
    if (res.status === 401) {
      const code = prompt("This site is protected. Enter the access code:");
      if (code) {
        store.set("accessCode", code.trim());
        return true;
      }
    }
    return false;
  }
  async function readError(res) {
    try {
      const j = await res.json();
      return j.error || res.statusText;
    } catch {
      return res.statusText || "Request failed";
    }
  }

  OH.streamChat = async (payload, onText, signal) => {
    let res = await fetch("/api/chat", { method: "POST", headers: headers(), body: JSON.stringify(payload), signal });
    if (await handleAuth(res)) res = await fetch("/api/chat", { method: "POST", headers: headers(), body: JSON.stringify(payload), signal });
    if (!res.ok) throw new Error(await readError(res));
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let full = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      full += dec.decode(value, { stream: true });
      onText(full);
    }
    return full;
  };

  OH.generate = async (kind, material, options = {}) => {
    const body = JSON.stringify({ kind, material: { title: material.title, text: material.text }, options });
    let res = await fetch("/api/generate", { method: "POST", headers: headers(), body });
    if (await handleAuth(res)) res = await fetch("/api/generate", { method: "POST", headers: headers(), body });
    if (!res.ok) throw new Error(await readError(res));
    return res.json();
  };

  OH.fetchLink = async (url) => {
    const body = JSON.stringify({ url });
    let res = await fetch("/api/fetch", { method: "POST", headers: headers(), body });
    if (await handleAuth(res)) res = await fetch("/api/fetch", { method: "POST", headers: headers(), body });
    if (!res.ok) throw new Error(await readError(res));
    if ((res.headers.get("content-type") || "").includes("pdf")) {
      const buf = await res.arrayBuffer();
      const text = await OH.pdfText(buf);
      return { title: decodeURIComponent(url.split("/").pop() || "Linked PDF").replace(/\.pdf.*/i, ""), text, source: url };
    }
    return res.json();
  };

  /* ---------------- PDF → text (pdf.js) ---------------- */
  OH.pdfText = async (arrayBuffer, onProgress) => {
    if (!window.pdfjsLib) throw new Error("PDF reader didn't load. Check your connection and refresh.");
    pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      let line = "";
      let lastY = null;
      const parts = [];
      for (const item of tc.items) {
        const y = item.transform?.[5];
        if (lastY !== null && Math.abs(y - lastY) > 4) {
          parts.push(line);
          line = "";
        }
        line += item.str + (item.hasEOL ? "\n" : "");
        lastY = y;
      }
      parts.push(line);
      pages.push(`[Page ${i}]\n` + parts.join("\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim());
      onProgress?.(i / pdf.numPages);
    }
    const text = pages.join("\n\n");
    if (text.replace(/\[Page \d+\]/g, "").trim().length < 80) {
      throw new Error("This PDF looks like scanned images (no selectable text). Try a text-based PDF, or paste the text.");
    }
    return text;
  };

  /* ---------------- Material loader modal ---------------- */
  OH.openLoader = () =>
    new Promise((resolve) => {
      const back = document.createElement("div");
      back.className = "modal-back";
      back.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="ldr-title">
        <div class="row"><h2 id="ldr-title" class="grow" style="margin:0">Add course material</h2><button class="icon-btn" data-close aria-label="Close">✕</button></div>
        <p class="muted" style="margin:4px 0 0">Lecture slides, a chapter, an article, your notes — anything you'd bring to office hours.</p>
        <div class="tabs">
          <button class="on" data-tab="pdf">📄 PDF</button>
          <button data-tab="link">🔗 Link</button>
          <button data-tab="paste">📋 Paste text</button>
        </div>
        <div data-pane="pdf">
          <label class="drop" id="ldr-drop">
            <div class="big">📄</div>
            <div><b>Drop PDFs here</b> or click to choose</div>
            <div class="faint" style="font-size:13px">Pick several chapters at once if you want. Text is read right in your browser.</div>
            <input type="file" accept="application/pdf,.pdf,.txt,.md" multiple hidden>
          </label>
          <div id="ldr-multi" class="hidden" style="margin-top:12px">
            <div id="ldr-files" class="faint" style="font-size:13px;margin-bottom:8px"></div>
            <input class="input" id="ldr-set" placeholder="Name this study set (e.g. ECON 202 Ch. 3–5)" style="margin-bottom:8px">
            <label class="row" style="font-size:14px;gap:8px;cursor:pointer"><input type="checkbox" id="ldr-combine" checked> Combine into one study set (study all chapters together)</label>
          </div>
        </div>
        <div data-pane="link" class="hidden">
          <input class="input" id="ldr-url" type="url" placeholder="https://… (article, textbook page, or a .pdf link)">
          <p class="faint" style="font-size:13px;margin:8px 0 0">Pages behind a login (Canvas, Blackboard) can't be reached — download the file and upload it instead.</p>
        </div>
        <div data-pane="paste" class="hidden">
          <input class="input" id="ldr-title-in" placeholder="Title (e.g. Ch. 4 — Normalization)" style="margin-bottom:8px">
          <textarea class="input" id="ldr-text" placeholder="Paste notes, slides text, a study guide…" style="min-height:180px"></textarea>
        </div>
        <div id="ldr-status" class="hidden" style="margin-top:14px">
          <div class="row" style="margin-bottom:6px"><span class="spinner"></span><span id="ldr-msg" class="muted">Reading…</span></div>
          <div class="progress"><span id="ldr-bar"></span></div>
        </div>
        <div class="row" style="justify-content:flex-end;margin-top:18px">
          <button class="btn ghost" data-close>Cancel</button>
          <button class="btn primary" id="ldr-go">Add material</button>
        </div>
      </div>`;
      document.body.appendChild(back);
      const $ = (s) => back.querySelector(s);
      let tab = "pdf";
      let files = [];
      const close = (val) => {
        back.remove();
        resolve(val || null);
      };
      back.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => close()));
      back.addEventListener("click", (e) => e.target === back && close());
      back.querySelectorAll("[data-tab]").forEach(
        (b) =>
          (b.onclick = () => {
            tab = b.dataset.tab;
            back.querySelectorAll("[data-tab]").forEach((x) => x.classList.toggle("on", x === b));
            back.querySelectorAll("[data-pane]").forEach((p) => p.classList.toggle("hidden", p.dataset.pane !== tab));
            $("#ldr-go").textContent = tab === "pdf" && files.length ? (files.length > 1 ? `Read ${files.length} files` : "Read this file") : "Add material";
          })
      );
      const drop = $("#ldr-drop");
      const input = drop.querySelector("input");
      const pick = (list) => {
        files = Array.from(list || []).filter((f) => /\.(pdf|txt|md)$/i.test(f.name) || f.type === "application/pdf");
        if (!files.length) return;
        const multi = files.length > 1;
        drop.querySelector("b").textContent = multi ? `✓ ${files.length} files selected` : "✓ " + files[0].name;
        $("#ldr-multi").classList.toggle("hidden", !multi);
        $("#ldr-files").innerHTML = files.map((f) => "📄 " + escapeHtml(f.name)).join("<br>");
        $("#ldr-go").textContent = multi ? `Read ${files.length} files` : "Read this file";
      };
      input.onchange = () => pick(input.files);
      drop.ondragover = (e) => {
        e.preventDefault();
        drop.classList.add("over");
      };
      drop.ondragleave = () => drop.classList.remove("over");
      drop.ondrop = (e) => {
        e.preventDefault();
        drop.classList.remove("over");
        pick(e.dataTransfer.files);
      };
      const busy = (msg, pct) => {
        $("#ldr-status").classList.remove("hidden");
        $("#ldr-msg").textContent = msg;
        $("#ldr-bar").style.width = Math.round((pct || 0) * 100) + "%";
      };
      $("#ldr-go").onclick = async () => {
        const go = $("#ldr-go");
        go.disabled = true;
        try {
          let m;
          if (tab === "pdf") {
            if (!files.length) throw new Error("Choose a PDF first.");
            const read = [];
            for (let i = 0; i < files.length; i++) {
              const f = files[i];
              const name = f.name.replace(/\.\w+$/, "");
              const lead = files.length > 1 ? `File ${i + 1} of ${files.length}: ` : "";
              busy(lead + "Reading pages…", i / files.length);
              const text = /\.(txt|md)$/i.test(f.name)
                ? await f.text()
                : await OH.pdfText(await f.arrayBuffer(), (p) => busy(`${lead}Reading pages… ${Math.round(p * 100)}%`, (i + p) / files.length));
              read.push({ title: name, text, source: f.name });
            }
            if (read.length > 1 && !$("#ldr-combine").checked) {
              const st = await OH.status();
              let last;
              for (const r of read) { r.chars = r.text.length; r.truncated = st.maxChars && r.text.length > st.maxChars; last = OH.materials.add(r) || last; }
              toast(`Added ${read.length} materials`);
              close(last);
              return;
            }
            m = read.length === 1 ? read[0] : {
              title: $("#ldr-set").value.trim() || read.map((r) => r.title).join(" + ").slice(0, 80),
              text: read.map((r) => `=== ${r.title} ===\n${r.text}`).join("\n\n"),
              source: read.length + " files",
              files: read.map((r) => r.title),
            };
          } else if (tab === "link") {
            const url = $("#ldr-url").value.trim();
            if (!url) throw new Error("Paste a link first.");
            busy("Fetching the page…", 0.4);
            m = await OH.fetchLink(url);
          } else {
            const text = $("#ldr-text").value.trim();
            if (text.length < 40) throw new Error("Paste a bit more text (at least a paragraph).");
            m = { title: $("#ldr-title-in").value.trim() || text.slice(0, 50) + "…", text, source: "Pasted text" };
          }
          busy("Saving…", 1);
          const st = await OH.status();
          m.chars = m.text.length;
          m.truncated = st.maxChars && m.text.length > st.maxChars;
          const saved = OH.materials.add(m);
          if (saved) {
            toast(`Added “${saved.title}”`);
            close(saved);
          }
        } catch (err) {
          $("#ldr-status").classList.add("hidden");
          toast(err.message || String(err), true);
        } finally {
          go.disabled = false;
        }
      };
    });

  /* ---------------- Little helpers ---------------- */
  OH.timeAgo = (t) => {
    const s = (Date.now() - t) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    if (s < 86400) return Math.floor(s / 3600) + "h ago";
    return Math.floor(s / 86400) + "d ago";
  };
  OH.words = (text) => (text || "").split(/\s+/).filter(Boolean).length;

  /* ---------------- Accounts: username only, saved online ---------------- */
  // Everything in localStorage starting with "oh." (materials, chats, quiz scores, settings)
  // is the user's data. It's uploaded to the server under their username and downloaded
  // again when they sign in on any device.
  const LOCAL_ONLY = new Set(["oh.user", "oh.theme", "oh.accessCode"]);
  const userKeys = () => {
    const out = [];
    try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith("oh.") && !LOCAL_ONLY.has(k)) out.push(k); } } catch {}
    return out;
  };
  const snapshot = () => { const d = {}; for (const k of userKeys()) d[k] = localStorage.getItem(k); return d; };
  const clearUserData = () => { for (const k of userKeys()) try { localStorage.removeItem(k); } catch {} };
  let syncTimer = null, dirty = false, saving = false;

  async function api(body, keepalive) {
    const res = await fetch("/api/account", { method: "POST", headers: headers(), body: JSON.stringify(body), keepalive });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || "Couldn't reach your account.");
    return j;
  }

  OH.account = {
    get user() { try { return localStorage.getItem("oh.user") || null; } catch { return null; } },
    changed() {
      if (!this.user) return;
      dirty = true;
      clearTimeout(syncTimer);
      syncTimer = setTimeout(() => this.save(), 4000);
    },
    quietChange() { if (this.user) dirty = true; }, async save(keepalive) {
      if (!this.user || !dirty || saving) return;
      clearTimeout(syncTimer);
      dirty = false;
      saving = true;
      const data = snapshot();
      const big = JSON.stringify(data).length > 60000;
      try { await api({ action: "save", username: this.user, data }, keepalive && !big); }
      catch (e) { dirty = true; console.warn(e); }
      finally { saving = false; }
    },
    async signIn(name) {
      name = String(name || "").trim().toLowerCase();
      const r = await api({ action: "load", username: name });
      const previous = this.user;
      if (r.exists) {
        clearUserData();
        for (const [k, v] of Object.entries(r.data)) if (k.startsWith("oh.") && !LOCAL_ONLY.has(k)) try { localStorage.setItem(k, v); } catch {}
      } else if (previous) {
        clearUserData(); // brand-new account: start fresh instead of copying the last person's stuff
      }
      localStorage.setItem("oh.user", r.username);
      if (!r.exists) { dirty = true; await this.save(); } // create the account (keeps anything already on this device if no one was signed in)
      return r;
    },
    async signOut() {
      await this.save();
      clearUserData();
      try { localStorage.removeItem("oh.user"); } catch {}
      location.reload();
    },
    renderChip() {
      const chip = document.getElementById("user-chip");
      if (!chip) return;
      const u = this.user;
      chip.innerHTML = u ? `<span class="avatar">${escapeHtml(u[0].toUpperCase())}</span><span class="uname">${escapeHtml(u)}</span>` : `<span class="uname">Sign in</span>`;
      chip.onclick = () => (u ? this.menu(chip) : this.prompt(false));
    },
    menu(chip) {
      document.querySelector(".user-menu")?.remove();
      const m = document.createElement("div");
      m.className = "user-menu";
      m.innerHTML = `<div class="faint" style="font-size:12px">Signed in as</div><b>${escapeHtml(this.user)}</b>
        <div class="faint" style="font-size:12px;margin:6px 0 10px">Your materials, chats, and scores are saved to this username.</div>
        <button class="btn sm" id="um-switch" style="width:100%">Switch user / sign out</button>`;
      document.body.appendChild(m);
      const r = chip.getBoundingClientRect();
      m.style.top = r.bottom + 8 + "px";
      m.style.right = Math.max(12, innerWidth - r.right) + "px";
      m.querySelector("#um-switch").onclick = () => this.signOut();
      setTimeout(() => document.addEventListener("click", function off(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener("click", off); } }), 0);
    },
    require() { if (!this.user) this.prompt(true); },
    prompt(required) {
      if (document.querySelector(".login-back")) return;
      const back = document.createElement("div");
      back.className = "modal-back login-back";
      back.innerHTML = `
        <form class="modal login" autocomplete="on">
          <div class="login-orb">✦</div>
          <h2 style="text-align:center;margin-bottom:4px">Sign in to Office Hours</h2>
          <p class="muted" style="text-align:center;margin:0 0 18px">Type your username. Use the <b>same one every time</b> and your materials, chats, and quiz scores come back on any device.</p>
          <input class="input" id="login-name" name="username" autocomplete="username" placeholder="e.g. dawson.m or tre202" maxlength="24" autocapitalize="none" spellcheck="false" style="font-size:17px;padding:13px 16px">
          <div id="login-err" class="faint" style="font-size:13px;min-height:20px;margin:6px 2px 0"></div>
          <button class="btn primary" id="login-go" type="submit" style="width:100%;padding:12px;font-size:15px;margin-top:6px">Continue</button><button type="button" class="btn ghost" id="login-guest" style="width:100%;margin-top:8px">Just looking? Try it as a guest</button>
          <p class="faint" style="font-size:12.5px;text-align:center;margin:14px 0 0">New username? It creates your account. There's no password, so pick something only you'd use.</p>
          ${required ? `<p style="text-align:center;margin:10px 0 0"><a href="index.html" style="font-size:13px">← Back to home</a></p>` : `<p style="text-align:center;margin:10px 0 0"><button type="button" class="btn ghost sm" id="login-cancel">Not now</button></p>`}
        </form>`;
      document.body.appendChild(back);
      const input = back.querySelector("#login-name");
      const err = back.querySelector("#login-err");
      setTimeout(() => input.focus(), 50);
      back.querySelector("#login-cancel")?.addEventListener("click", () => back.remove()); back.querySelector("#login-guest").onclick = () => { input.value = "guest-" + Math.random().toString(36).slice(2, 7); back.querySelector("form").requestSubmit(); };
      back.querySelector("form").onsubmit = async (e) => {
        e.preventDefault();
        const name = input.value.trim().toLowerCase();
        if (!/^[a-z0-9._-]{3,24}$/.test(name)) { err.textContent = "Use 3-24 letters, numbers, dots, dashes, or underscores (no spaces)."; err.style.color = "var(--danger)"; return; }
        const go = back.querySelector("#login-go");
        go.disabled = true; go.innerHTML = `<span class="spinner" style="width:16px;height:16px;border-top-color:#fff"></span> Signing in…`;
        try {
          const r = await this.signIn(name);
          go.textContent = r.exists ? `Welcome back, ${r.username}!` : `Account created. Welcome, ${r.username}!`;
          setTimeout(() => location.reload(), 600);
        } catch (ex) {
          err.textContent = ex.message; err.style.color = "var(--danger)";
          go.disabled = false; go.textContent = "Continue";
        }
      };
    },
  };
  OH.timer = { get() { try { return JSON.parse(localStorage.getItem("oh.time")) || {}; } catch { return {}; } }, today() { return new Date().toLocaleDateString("en-CA"); }, fmt(s) { const m = Math.round(s / 60); return m < 60 ? m + "m" : Math.floor(m / 60) + "h " + (m % 60) + "m"; }, total() { return Object.values(this.get()).reduce((a, b) => a + b, 0); }, render() { const c = document.getElementById("time-chip"); if (!c) return; const t = this.get(); const d = t[this.today()] || 0; c.textContent = "⏱ " + this.fmt(d) + " today"; c.title = "Time studied today: " + this.fmt(d) + " · All time: " + this.fmt(this.total()); }, start(page) { this.render(); if (page === "home" || this.running) return; this.running = true; let last = Date.now(), ticks = 0; ["pointerdown", "keydown", "scroll", "touchstart", "mousemove"].forEach((e) => addEventListener(e, () => (last = Date.now()), { passive: true })); setInterval(() => { if (document.visibilityState !== "visible" || (page !== "talk" && Date.now() - last > 180000)) return; const t = this.get(); const d = this.today(); t[d] = (t[d] || 0) + 15; try { localStorage.setItem("oh.time", JSON.stringify(t)); } catch {} OH.account.quietChange(); if (++ticks % 20 === 0) OH.account.save(); this.render(); }, 15000); } }; addEventListener("pagehide", () => OH.account.save(true));
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") OH.account.save(true); });
})();
