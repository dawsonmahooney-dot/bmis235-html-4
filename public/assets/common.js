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
        <a href="study.html" data-k="study">Study Lab</a>
        <a href="progress.html" data-k="progress">Progress</a>
      </div>
      <button class="icon-btn" title="Light / dark" aria-label="Toggle light or dark mode">◐</button>`;
    el.querySelector(`[data-k="${active}"]`)?.classList.add("active");
    el.querySelector(".icon-btn").onclick = OH.toggleTheme;
    document.body.prepend(el);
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
            <div><b>Drop a PDF here</b> or click to choose</div>
            <div class="faint" style="font-size:13px">Text is read right in your browser</div>
            <input type="file" accept="application/pdf,.pdf,.txt,.md" hidden>
          </label>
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
      let file = null;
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
            $("#ldr-go").textContent = tab === "pdf" && file ? "Add " + file.name : "Add material";
          })
      );
      const drop = $("#ldr-drop");
      const input = drop.querySelector("input");
      const pick = (f) => {
        if (!f) return;
        file = f;
        drop.querySelector("b").textContent = "✓ " + f.name;
        $("#ldr-go").textContent = "Read this file";
      };
      input.onchange = () => pick(input.files[0]);
      drop.ondragover = (e) => {
        e.preventDefault();
        drop.classList.add("over");
      };
      drop.ondragleave = () => drop.classList.remove("over");
      drop.ondrop = (e) => {
        e.preventDefault();
        drop.classList.remove("over");
        pick(e.dataTransfer.files[0]);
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
            if (!file) throw new Error("Choose a PDF first.");
            if (/\.(txt|md)$/i.test(file.name)) {
              m = { title: file.name.replace(/\.\w+$/, ""), text: await file.text(), source: file.name };
            } else {
              busy("Reading pages…", 0);
              const text = await OH.pdfText(await file.arrayBuffer(), (p) => busy(`Reading pages… ${Math.round(p * 100)}%`, p));
              m = { title: file.name.replace(/\.pdf$/i, ""), text, source: file.name };
            }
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
})();
