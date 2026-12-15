// Office Hours AI — Cloudflare Worker
// Serves the static site from /public and three API routes:
//   GET  /api/status    -> which AI is connected + limits
//   POST /api/chat      -> streams the tutor's reply as plain text
//   POST /api/generate  -> returns JSON (quiz, flashcards, teach-back grading)
//   POST /api/fetch     -> pulls a web page (as text) or a PDF (as bytes) from a link
//
// AI provider:
//   * If the ANTHROPIC_API_KEY secret is set -> Claude (best quality).
//   * Otherwise -> free Cloudflare Workers AI (no key needed, smaller context).
// Optional: set an ACCESS_CODE secret so only people with the code can use the AI.

import Anthropic from "@anthropic-ai/sdk";

const CLAUDE_MODEL = "claude-opus-5-5";
const WORKERS_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const LIMITS = { claude: 600_000, "workers-ai": 48_000 }; // max characters of material per request

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      return await handleApi(url.pathname, request, env);
    } catch (err) {
      console.error(err);
      return json({ error: friendlyError(err) }, 500);
    }
  },
};

function provider(env) {
  if (env.ANTHROPIC_API_KEY) return "claude";
  if (env.AI) return "workers-ai";
  return "none";
}

async function handleApi(path, request, env) {
  const p = provider(env);

  if (path === "/api/status") {
    return json({ provider: p, maxChars: LIMITS[p] || 0, locked: Boolean(env.ACCESS_CODE), voice: Boolean(env.AI) });
  }

  if (request.method !== "POST") return json({ error: "Use POST" }, 405);
  if (env.ACCESS_CODE && request.headers.get("x-access-code") !== env.ACCESS_CODE) {
    return json({ error: "Wrong or missing access code." }, 401);
  }
  if (path === "/api/account") return account(request, env);
  if (p === "none") return json({ error: "No AI is connected to this site yet." }, 503);

  // Voice routes always use Cloudflare Workers AI (Deepgram Aura-2 voices + Whisper), even when Claude handles the chat.
  if (path === "/api/speak") return speak(await request.json().catch(() => ({})), env);
  if (path === "/api/transcribe") return transcribe(request, env);

  const body = await request.json().catch(() => ({}));

  if (path === "/api/fetch") return fetchLink(body.url);
  if (path === "/api/chat") return chat(body, env, p);
  if (path === "/api/generate") return generate(body, env, p);
  return json({ error: "Unknown route" }, 404);
}

/* ------------------------------------------------------------------ */
/* Prompts                                                              */
/* ------------------------------------------------------------------ */

const LENGTH_RULES = { short: "Keep answers SHORT: 2-4 sentences or up to 4 brief bullets (about 90 words max). Lead with the key idea, then offer to go deeper instead of covering everything.", normal: "Keep replies focused, usually under 200 words, unless asked for more.", detailed: "Give a thorough explanation with examples (up to about 400 words).", notes: "Write complete, well-organized study notes. Be thorough: cover every main topic in the material (up to about 1500 words)." }; const PERSONAS = {
  professor:
    "Teach like a great professor in office hours: clear, structured explanations, a concrete example for every abstract idea, and a quick check-for-understanding question at the end when it helps.",
  socratic:
    "Teach with the Socratic method. Do NOT hand over the full answer right away. Ask one guiding question at a time, build on what the student says, and only reveal the answer if they are stuck after a couple of tries or explicitly ask for it.",
  coach:
    "Be an encouraging study coach. Break things into very small steps, check in after each step, celebrate progress, and keep the tone warm and low-pressure.",
  eli5:
    "Explain like the student is brand new to the topic. Plain words, everyday analogies, no jargon unless you define it right away. Then give the 'proper' term so they can use it on an exam.",
  exam:
    "Act as an exam-prep tutor. Focus on what is most likely to be tested, common traps and mistakes, definitions that must be memorized, and finish with a practice question in exam style.",
};

function systemPrompt(persona, material, studentName, length) {
  const style = PERSONAS[persona] || PERSONAS.professor;
  const who = studentName ? `The student's name is ${studentName}.` : "";
  const base = `You are "Office Hours", a patient one-on-one teacher for a college student. ${who}
The student came to you instead of emailing their professor, so never make them feel a question is too simple.

${style}

Rules:
- Ground your answers in the course material provided. When you go beyond it, say so ("Outside your reading: ...").
- If the material seems to contradict standard knowledge, point it out and tell the student to confirm with their instructor.
- If you are not sure, say so. Never invent page numbers, quotes, or facts about the course.
- Format with Markdown: short paragraphs, **bold** key terms, bullet lists, tables when comparing things. ${LENGTH_RULES[length] || LENGTH_RULES.short}
- When the student seems confused, try a different angle: an analogy, a worked example, or a simpler sub-question.`;

  if (!material || !material.text) {
    return [{ type: "text", text: base + "\n\nNo course material has been loaded yet. Help with general questions and suggest uploading a PDF or link for answers tied to their class." }];
  }
  return [
    { type: "text", text: base },
    {
      type: "text",
      text: `<course_material title="${escapeAttr(material.title || "Untitled")}">\n${material.text}\n</course_material>`,
      cache_control: { type: "ephemeral" },
    },
  ];
}

const GENERATORS = {
  quiz: ({ count = 8, difficulty = "mixed", focus = "" }) =>
    `Write a ${count}-question multiple-choice quiz from the course material. Difficulty: ${difficulty}.${focus ? ` Focus on: ${focus}.` : ""}
Test understanding, not trivia. Each question has exactly 4 choices, one correct. Make wrong choices plausible (common misconceptions).
Reply with ONLY JSON in this exact shape:
{"questions":[{"q":"question text","choices":["A","B","C","D"],"answer":0,"explain":"why the right answer is right and the trap in the wrong ones","concept":"2-4 word concept name","source":"a short exact quote (under 25 words) copied from the course material that supports the answer"}]}
"answer" is the 0-based index of the correct choice.`,
  cards: ({ count = 12, focus = "" }) =>
    `Make ${count} flashcards from the course material covering the most important terms, ideas, and relationships.${focus ? ` Focus on: ${focus}.` : ""}
Front: a short prompt or question. Back: a clear, complete answer in 1-3 sentences, plus a tiny example when useful.
Reply with ONLY JSON in this exact shape:
{"cards":[{"front":"...","back":"...","concept":"2-4 word concept name"}]}`,
  concepts: () =>
    `List the 6-10 key concepts in the course material, in the order a student should learn them.
Reply with ONLY JSON in this exact shape:
{"concepts":[{"name":"short name","why":"one sentence on why it matters"}]}`,
  grade: ({ concept = "", explanation = "" }) =>
    `The student is using the Feynman technique: they explained the concept "${concept}" in their own words, as if teaching it.
Grade their explanation against the course material. Be honest but kind.

Student's explanation:
"""${explanation}"""

Reply with ONLY JSON in this exact shape:
{"score":0,"verdict":"one-sentence overall verdict","got_right":["..."],"missing":["..."],"misconceptions":["..."],"better_explanation":"a model explanation in 3-5 sentences, simple language"}
score is 0-100.`,
};

/* ------------------------------------------------------------------ */
/* Chat (streaming)                                                     */
/* ------------------------------------------------------------------ */

async function chat(body, env, p) {
  const messages = cleanMessages(body.messages);
  if (!messages.length) return json({ error: "No message to answer." }, 400);
  const material = clipMaterial(body.material, p);
  const system = systemPrompt(body.persona, material, body.studentName, body.task === "voice" ? "short" : body.length);
  if (body.task === "voice") system.push({ type: "text", text: VOICE_RULES });

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const write = (t) => writer.write(enc.encode(t));

  const run = async () => {
    try {
      if (p === "claude") {
        const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
        const stream = client.beta.messages.stream({
          model: CLAUDE_MODEL,
          max_tokens: 16000,
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          output_config: { effort: body.task === "summary" ? "medium" : "low" },
          system,
          messages,
        });
        for await (const event of stream) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            await write(event.delta.text);
          }
        }
        const final = await stream.finalMessage();
        if (final.stop_reason === "refusal") {
          await write("\n\n> I can't help with that one. Try rephrasing, or ask your instructor.");
        } else if (final.stop_reason === "max_tokens") {
          await write("\n\n> (I ran out of room — say **continue** and I'll keep going.)");
        }
      } else {
        const sys = system.map((b) => b.text).join("\n\n");
        const aiStream = await env.AI.run(WORKERS_AI_MODEL, {
          messages: [{ role: "system", content: sys }, ...messages],
          stream: true,
          max_tokens: body.task === "notes" ? 3500 : 2048,
        });
        await pipeWorkersAiSSE(aiStream, write);
      }
    } catch (err) {
      console.error(err);
      await write(`\n\n> ⚠️ ${friendlyError(err)}`);
    } finally {
      await writer.close();
    }
  };
  run();

  return new Response(readable, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-provider": p },
  });
}

async function pipeWorkersAiSSE(stream, write) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      const l = line.trim();
      if (!l.startsWith("data:")) continue;
      const data = l.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const obj = JSON.parse(data);
        if (obj.response) await write(obj.response);
      } catch {}
    }
  }
}

/* ------------------------------------------------------------------ */
/* Accounts: a username (no password) that saves your stuff online      */
/* ------------------------------------------------------------------ */

function cleanUsername(u) {
  const s = String(u || "").trim().toLowerCase();
  return /^[a-z0-9._-]{3,24}$/.test(s) ? s : null;
}

async function account(request, env) {
  if (!env.USERS) return json({ error: "Accounts aren't set up on the server yet." }, 503);
  const body = await request.json().catch(() => ({}));
  const name = cleanUsername(body.username);
  if (!name) return json({ error: "Usernames are 3-24 characters: letters, numbers, dots, dashes, or underscores." }, 400);
  const key = "user:" + name;
  if (body.action === "load") {
    const data = await env.USERS.get(key, "json");
    return json({ username: name, exists: Boolean(data), data: (data && data.store) || {} });
  }
  if (body.action === "save") {
    const str = JSON.stringify({ store: body.data || {}, saved: Date.now() });
    if (str.length > 20_000_000) return json({ error: "Your saved data is too big. Remove an old material from your library." }, 413);
    await env.USERS.put(key, str);
    return json({ ok: true });
  }
  return json({ error: "Unknown action" }, 400);
}

/* ------------------------------------------------------------------ */
/* Voice                                                                */
/* ------------------------------------------------------------------ */

const VOICE_RULES = `This is a live spoken conversation: your words are turned into speech and the student is talking to you out loud.
- Talk like a real teacher sitting across the table: warm, natural, conversational sentences.
- Keep each reply short: usually 2-4 sentences, never more than about 90 words. Teach one idea at a time, then check in.
- NO Markdown, bullet points, tables, headings, emoji, or code. Write numbers and symbols the way you'd say them out loud.
- Use natural spoken phrasing ("So here's the thing...", "Good question.", "Does that make sense?") without overdoing it.
- The student's words come from speech recognition and may have small errors; interpret them generously.`;

const TTS_MODEL = "@cf/deepgram/aura-2-en";
const TTS_VOICES = new Set(["thalia", "apollo", "pandora", "hyperion", "luna", "orion", "asteria", "athena", "helena", "draco", "theia", "arcas"]);

async function speak(body, env) {
  if (!env.AI) return json({ error: "Voice needs the Cloudflare AI binding." }, 503);
  const text = String(body.text || "").trim().slice(0, 1500);
  if (!text) return json({ error: "Nothing to say." }, 400);
  const speaker = TTS_VOICES.has(body.voice) ? body.voice : "thalia";

  const out = await env.AI.run(TTS_MODEL, { text, speaker, encoding: "mp3" }, { returnRawResponse: true });
  const headers = { "content-type": "audio/mpeg", "cache-control": "private, max-age=3600" };
  if (out instanceof Response) {
    if (!out.ok) return json({ error: `Voice service error ${out.status}` }, 502);
    return new Response(out.body, { headers });
  }
  if (out instanceof ReadableStream) return new Response(out, { headers });
  if (out?.audio) return new Response(Uint8Array.from(atob(out.audio), (c) => c.charCodeAt(0)), { headers });
  return json({ error: "Voice service returned no audio." }, 502);
}

async function transcribe(request, env) {
  if (!env.AI) return json({ error: "Voice needs the Cloudflare AI binding." }, 503);
  const buf = await request.arrayBuffer();
  if (!buf.byteLength) return json({ error: "No audio received." }, 400);
  if (buf.byteLength > 15_000_000) return json({ error: "Recording too long." }, 413);
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  const out = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: btoa(bin), language: "en", vad_filter: true });
  return json({ text: (out?.text || "").trim() });
}

/* ------------------------------------------------------------------ */
/* Generate (JSON)                                                      */
/* ------------------------------------------------------------------ */

async function generate(body, env, p) {
  const make = GENERATORS[body.kind];
  if (!make) return json({ error: "Unknown kind" }, 400);
  const material = clipMaterial(body.material, p);
  if (!material?.text) return json({ error: "Load some course material first." }, 400);
  const prompt = make(body.options || {});
  const system = [
    { type: "text", text: "You create accurate study materials strictly from the provided course material. Output only valid JSON, no commentary, no code fences." },
    { type: "text", text: `<course_material title="${escapeAttr(material.title || "Untitled")}">\n${material.text}\n</course_material>`, cache_control: { type: "ephemeral" } },
  ];

  let text = "";
  if (p === "claude") {
    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    const stream = client.beta.messages.stream({
      model: CLAUDE_MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium" },
      system,
      messages: [{ role: "user", content: prompt }],
    });
    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") return json({ error: "The AI declined this request." }, 422);
    text = final.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  } else {
    const out = await env.AI.run(WORKERS_AI_MODEL, {
      messages: [{ role: "system", content: system.map((b) => b.text).join("\n\n") }, { role: "user", content: prompt }],
      max_tokens: 4096,
    });
    text = typeof out.response === "string" ? out.response : JSON.stringify(out.response);
  }

  const data = parseLooseJSON(text);
  if (!data) return json({ error: "The AI returned something I couldn't read. Try again." }, 502);
  return json(data);
}

/* ------------------------------------------------------------------ */
/* Fetch a link                                                         */
/* ------------------------------------------------------------------ */

async function fetchLink(raw) {
  let target;
  try {
    target = new URL(String(raw || "").trim());
  } catch {
    return json({ error: "That doesn't look like a valid link." }, 400);
  }
  if (!/^https?:$/.test(target.protocol)) return json({ error: "Only http(s) links work." }, 400);

  const res = await fetch(target.toString(), {
    headers: { "user-agent": "Mozilla/5.0 (compatible; OfficeHoursStudyTool/1.0)", accept: "text/html,application/pdf,text/plain;q=0.9,*/*;q=0.5" },
    redirect: "follow",
    cf: { cacheTtl: 300 },
  });
  if (!res.ok) return json({ error: `The site answered ${res.status}. It may need a login — try downloading the PDF and uploading it instead.` }, 502);

  const type = (res.headers.get("content-type") || "").toLowerCase();
  const len = Number(res.headers.get("content-length") || 0);
  if (len > 20_000_000) return json({ error: "That file is over 20 MB." }, 413);

  if (type.includes("pdf") || target.pathname.toLowerCase().endsWith(".pdf")) {
    // Hand the PDF bytes back so the browser can read the text with pdf.js
    return new Response(res.body, { headers: { "content-type": "application/pdf" } });
  }

  const html = await res.text();
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = decodeEntities((titleMatch?.[1] || target.hostname).trim()).slice(0, 140);
  const text = type.includes("html") || /<html|<body|<p[\s>]/i.test(html) ? htmlToText(html) : html;
  if (text.trim().length < 200) {
    return json({ error: "I couldn't find readable text on that page (it might be built with JavaScript or need a login). Try copy-pasting the text instead." }, 422);
  }
  return json({ title, text, source: target.toString() });
}

function htmlToText(html) {
  let s = html
    .replace(/<(script|style|noscript|svg|nav|footer|header|aside|form|iframe)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  const main = s.match(/<(main|article)[^>]*>([\s\S]*?)<\/\1>/i);
  if (main && main[2].length > 1500) s = main[2];
  s = s
    .replace(/<\/(p|div|section|h[1-6]|li|tr|blockquote|pre)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<h([1-6])[^>]*>/gi, (_, n) => "\n" + "#".repeat(Number(n)) + " ")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(s)
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

function decodeEntities(s) {
  const map = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…" };
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => map[n.toLowerCase()] ?? m);
}

/* ------------------------------------------------------------------ */
/* Helpers                                                              */
/* ------------------------------------------------------------------ */

function cleanMessages(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const m of list.slice(-40)) {
    const role = m?.role === "assistant" ? "assistant" : "user";
    const content = String(m?.content || "").slice(0, 20_000);
    if (!content.trim()) continue;
    if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += "\n\n" + content;
    else out.push({ role, content });
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

function clipMaterial(material, p) {
  if (!material || !material.text) return null;
  const max = LIMITS[p] || 30_000;
  return { title: String(material.title || "").slice(0, 200), text: String(material.text).slice(0, max) };
}

function parseLooseJSON(text) {
  const t = String(text).replace(/```(?:json)?/gi, "").trim();
  try {
    return JSON.parse(t);
  } catch {}
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(t.slice(start, end + 1));
    } catch {}
  }
  return null;
}

function escapeAttr(s) {
  return String(s).replace(/"/g, "'").replace(/[<>]/g, "");
}

function friendlyError(err) {
  const status = err?.status;
  if (status === 401) return "The AI key on the server is invalid. Check the ANTHROPIC_API_KEY secret.";
  if (status === 429) return "The AI is busy (rate limit). Wait a few seconds and try again.";
  if (status === 529 || status >= 500) return "The AI service is having a moment. Try again shortly.";
  return err?.message || "Something went wrong.";
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
