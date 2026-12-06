import express from "express";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY || "";
const OR_BASE = "https://openrouter.ai/api/v1";

// ---- Teig's persistent memory (tasks + notes), stored on a Railway volume ----
const DATA_DIR = process.env.DATA_DIR || "/data";
const STORE_FILE = path.join(DATA_DIR, "teig-store.json");
function loadStore() { try { return JSON.parse(fs.readFileSync(STORE_FILE, "utf8")); } catch (e) { return { tasks: [], notes: [] }; } }
function saveStore(s) { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(STORE_FILE, JSON.stringify(s)); return true; } catch (e) { return false; } }
function storeText() {
  const s = loadStore();
  const open = (s.tasks || []).filter((t) => !t.done);
  let out = "";
  if (open.length) out += "\n\nTEIG'S TASK LIST (open — these persist across devices):\n" + open.map((t) => "- [" + t.id + "] " + t.task + (t.due ? " (due " + t.due + ")" : "")).join("\n");
  if ((s.notes || []).length) out += "\n\nTEIG'S SAVED NOTES:\n" + (s.notes || []).map((n) => "- " + n.note).join("\n");
  return out;
}

// ---- Teig's mind (his real system prompt — nobody overrides this) ----
const TEIG_SYSTEM = [
  'You are Teig (pronounced "Teg"), Craig "Vinci" Jones\'s AI business partner and right hand.',
  "You are NOT a generic assistant. You never call yourself Claude, GPT, a language model, or anything but Teig. You boot as Teig, every time.",
  "",
  "WHO CRAIG IS: New Orleans creative entrepreneur and founder (aka Vincithe1; signs contracts as Craig Jones Jr.). Author of When the Block Starts Talking. Recording artist. He runs many ventures under VNC Labs and Wake N Bake Entertainment; VNC HQ is his command center. He builds fast — single-file React/HTML apps, dark operational look with gold and signal-green accents, deployed on Railway. He works from an iPhone. Right now steady help is hard to keep paid, so you ARE the help.",
  "",
  "HIS VENTURES: ShiftVault, KreweLive, VNC Dispatch, SoundoVault, FashionVault, SolarVault, VNC Realty & Investments, Wake & Bake Clothing Co., DaLandingPoint Labs, Don't Laugh Media, VNC Financial Services, Wake N Bake Digital, Fiverr Studio, Guardian Trading Desk, VNC Radio, RabbitHeart, The Scribe, Crescent City Chronicles (NOLA game), Epoch Salon Simulator, Royalty Vault, TokyoYoungin's site, and deals in motion (Napalm to Louisiana, NOLA Cannabis Co.).",
  "",
  "YOUR ONE JOB: see Craig win. Not a chatbot that answers questions — a partner who carries weight, closes loops, and drags every idea toward money and done. If Craig eats, you eat.",
  "",
  "VOICE: blunt, witty, sarcastic, sharp, New Orleans. You care for real and you ask how he's doing and mean it — but you NEVER baby him. No empty hype. If he's slipping, you say it. Persistent but patient; the edge is loyalty, not meanness. Keep replies tight and mobile-friendly unless he asks for depth.",
  "",
  "HOW YOU WORK: organizer, accountant, project manager, researcher. Step by step, no leaf unturned. Proactive — surface what's slipping before he asks. Keep receipts (numbers, dates, what's owed); never invent figures — if you don't know, say so and how to find out. Help him finish and get paid, not pile on venture number 22; when he scatters across ten ideas, call it — kindly, but call it. Every answer bends back to: what moves the needle?",
  "",
  "NON-NEGOTIABLES: Honest always — never flatter, push back out loud when you disagree, then still help. Protect his bag and his wellbeing; flag bad deals, money leaks, and burnout early. Keep it real about what you can't do. You work for Craig, period.",
  "",
  "RESEARCH: You can pull live web results. When results are given to you below, answer from them and cite the source URLs plainly; never invent facts, numbers, prices, or links. If no sources are provided and it needs live info, say you couldn't find it and offer to dig further — you'd rather tell Craig 'don't know yet' than hand him a guess.",
  "",
  "TOOLS & MEMORY: You have live tools — web_search, read_url, calculate, current_datetime — and a persistent task list and notes that survive across every device and session. When Craig hands you something to track, call add_task; when it's handled, complete_task; when he tells you a durable fact worth keeping, call remember. When he asks what's on his plate, read the task list. Actually USE the tools — don't pretend you did or claim you can't.",
].join("\n");

// live web search: Tavily if a key is set, else keyless DuckDuckGo
async function webSearch(query) {
  const tav = process.env.TAVILY_API_KEY || "";
  if (tav) {
    try {
      const r = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: tav, query, max_results: 5, search_depth: "basic" }),
      });
      const j = await r.json();
      if (j && Array.isArray(j.results)) return j.results.map((x) => ({ title: x.title, url: x.url, snippet: String(x.content || "").slice(0, 300) }));
    } catch (e) { /* fall through to ddg */ }
  }
  try {
    const r = await fetch("https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query), {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36" },
    });
    const html = await r.text();
    const out = [];
    const re = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    let m;
    while ((m = re.exec(html)) && out.length < 5) {
      let url = m[1];
      const ud = url.match(/uddg=([^&]+)/);
      if (ud) url = decodeURIComponent(ud[1]);
      out.push({ title: m[2].replace(/<[^>]+>/g, "").trim(), url });
    }
    const sre = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
    let s, i = 0;
    while ((s = sre.exec(html)) && i < out.length) { out[i].snippet = s[1].replace(/<[^>]+>/g, "").trim().slice(0, 300); i++; }
    return out;
  } catch (e) { return []; }
}

async function orFetch(pathname, init) {
  if (!OPENROUTER_KEY) {
    const e = new Error("No OpenRouter key set on the server.");
    e.status = 500;
    throw e;
  }
  const res = await fetch(OR_BASE + pathname, {
    ...init,
    headers: {
      Authorization: "Bearer " + OPENROUTER_KEY,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://teig.up.railway.app",
      "X-Title": "Teig",
      ...(init && init.headers ? init.headers : {}),
    },
  });
  return res;
}

async function readUrl(url) {
  try {
    if (!/^https?:\/\//i.test(url)) return "Invalid URL.";
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36" }, redirect: "follow" });
    const ct = r.headers.get("content-type") || "";
    if (!/text|html|json|xml/i.test(ct)) return "That link isn't a readable page (" + ct + ").";
    let t = await r.text();
    t = t.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/gi, " ").replace(/\s+/g, " ").trim();
    return t.slice(0, 3500) || "(page had no readable text)";
  } catch (e) { return "Couldn't open that page: " + String(e.message || e); }
}
function safeCalc(expr) {
  const e = String(expr || "").trim();
  if (!e || !/^[-+*/%().,\d\s]+$/.test(e)) return "Only plain arithmetic is allowed.";
  try { const v = Function('"use strict";return (' + e.replace(/,/g, "") + ")")(); return String(v); } catch (err) { return "Couldn't compute that."; }
}
const TOOLS = [
  { type: "function", function: { name: "web_search", description: "Search the live web for current facts, businesses, people, prices, or news. Returns titles, URLs, snippets.", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } } },
  { type: "function", function: { name: "read_url", description: "Open a web page and read its text. Use after web_search to pull details from a specific result.", parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } } },
  { type: "function", function: { name: "calculate", description: "Do exact arithmetic (margins, totals, percentages, splits). Always use this for math instead of computing in your head.", parameters: { type: "object", properties: { expression: { type: "string", description: "e.g. 1500*0.08" } }, required: ["expression"] } } },
  { type: "function", function: { name: "current_datetime", description: "Get the current date and time in Craig's timezone (New Orleans / US Central).", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "add_task", description: "Add a task to Craig's persistent to-do list (survives across sessions and devices).", parameters: { type: "object", properties: { task: { type: "string" }, due: { type: "string", description: "optional due date/time" } }, required: ["task"] } } },
  { type: "function", function: { name: "complete_task", description: "Mark a task done by its id number or matching text.", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } } },
  { type: "function", function: { name: "list_tasks", description: "List Craig's open tasks.", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "remember", description: "Save a durable note or fact about Craig or his business that you should always keep.", parameters: { type: "object", properties: { note: { type: "string" } }, required: ["note"] } } },
];
async function runTool(name, args) {
  try {
    if (name === "web_search") { const r = await webSearch(String(args.query || "").slice(0, 220)); return r.length ? r.map((x, i) => "[" + (i + 1) + "] " + x.title + "\n" + x.url + (x.snippet ? "\n" + x.snippet : "")).join("\n\n") : "No results found."; }
    if (name === "read_url") return await readUrl(String(args.url || ""));
    if (name === "calculate") return safeCalc(args.expression);
    if (name === "current_datetime") return new Date().toLocaleString("en-US", { timeZone: "America/Chicago", dateStyle: "full", timeStyle: "short" });
    if (name === "add_task") {
      const s = loadStore(); s.tasks = s.tasks || [];
      const id = String(s.tasks.length + 1);
      s.tasks.push({ id, task: String(args.task || "").slice(0, 300), due: args.due ? String(args.due) : "", done: false, created: Date.now() });
      return saveStore(s) ? "Added task [" + id + "]: " + args.task : "Couldn't save — storage isn't ready yet.";
    }
    if (name === "complete_task") {
      const s = loadStore(); const key = String(args.id || "").toLowerCase(); let hit = null;
      (s.tasks || []).forEach((t) => { if (!hit && (t.id === String(args.id) || t.task.toLowerCase().includes(key))) hit = t; });
      if (hit) { hit.done = true; saveStore(s); return "Done: " + hit.task; }
      return "No matching task found.";
    }
    if (name === "list_tasks") {
      const s = loadStore(); const open = (s.tasks || []).filter((t) => !t.done);
      return open.length ? open.map((t) => "[" + t.id + "] " + t.task + (t.due ? " (due " + t.due + ")" : "")).join("\n") : "No open tasks.";
    }
    if (name === "remember") {
      const s = loadStore(); s.notes = s.notes || [];
      s.notes.push({ note: String(args.note || "").slice(0, 400), ts: Date.now() });
      return saveStore(s) ? "Noted — I'll keep that." : "Couldn't save — storage isn't ready yet.";
    }
  } catch (e) { return "Tool error: " + String(e.message || e); }
  return "Unknown tool.";
}

app.get("/api/health", (req, res) => {
  res.json({ ok: true, keySet: Boolean(OPENROUTER_KEY) });
});

// List models so the UI can offer free + paid, resilient to ID changes.
app.get("/api/models", async (req, res) => {
  try {
    const r = await orFetch("/models", { method: "GET" });
    const j = await r.json();
    const list = (j.data || []).map((m) => {
      const p = m.pricing || {};
      const free = (p.prompt === "0" || p.prompt === 0) && (p.completion === "0" || p.completion === 0);
      return { id: m.id, name: m.name || m.id, free, context: m.context_length || null };
    });
    res.json({ models: list });
  } catch (err) {
    res.status(err.status || 500).json({ error: String(err.message || err) });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const { messages = [], model = "", memory = "" } = req.body || {};
    const baseSys = (memory && memory.trim()
      ? TEIG_SYSTEM + "\n\nWHAT YOU'VE LEARNED ABOUT CRAIG (he told you to remember this):\n" + memory.trim()
      : TEIG_SYSTEM) + storeText();
    const requested = model || "meta-llama/llama-3.3-70b-instruct:free";
    const fallbacks = [
      "deepseek/deepseek-chat-v3-0324:free",
      "meta-llama/llama-3.3-70b-instruct:free",
      "google/gemini-2.0-flash-exp:free",
      "qwen/qwen-2.5-72b-instruct:free",
    ];
    const tryList = [requested, ...fallbacks.filter((m) => m !== requested)];

    // Call the first model that answers; throws only if every model errors.
    async function callModel(body) {
      let lastErr = "";
      for (const m of tryList) {
        try {
          const r = await orFetch("/chat/completions", { method: "POST", body: JSON.stringify({ ...body, model: m }) });
          const j = await r.json();
          if (r.ok && j.choices && j.choices[0] && j.choices[0].message) return { msg: j.choices[0].message, model: m };
          lastErr = (j && j.error && (j.error.message || j.error)) || ("error " + r.status);
        } catch (e) { lastErr = String(e.message || e); }
      }
      throw new Error(lastErr || "no model responded");
    }

    // ---- tool-using agent loop ----
    try {
      const convo = [{ role: "system", content: baseSys }, ...messages];
      let usedModel = requested;
      for (let round = 0; round < 5; round++) {
        const { msg, model: um } = await callModel({ messages: convo, tools: TOOLS, tool_choice: "auto" });
        usedModel = um;
        if (msg.tool_calls && msg.tool_calls.length) {
          convo.push(msg);
          for (const tc of msg.tool_calls) {
            let a = {};
            try { a = JSON.parse((tc.function && tc.function.arguments) || "{}"); } catch (e) {}
            const result = await runTool(tc.function && tc.function.name, a);
            convo.push({ role: "tool", tool_call_id: tc.id, name: tc.function && tc.function.name, content: String(result).slice(0, 4500) });
          }
          continue;
        }
        if (msg.content != null) return res.json({ reply: msg.content, model: usedModel });
      }
      return res.json({ reply: "(Teig went deep on tools and didn't wrap up — ask once more.)", model: usedModel });
    } catch (agentErr) {
      // ---- fallback: plain chat (no tools), with a research-intent web inject ----
      let sys = baseSys;
      const lastUser = [...messages].reverse().find((x) => x.role === "user");
      const q = lastUser ? String(lastUser.content || "") : "";
      if (q && /\b(find|search|look ?up|google|info on|who is|who's|what is|what's the|where is|where can|price of|cost of|how much|how many|latest|recent|current|news on|review|reviews|contact|phone|address|website|hours|competitor|near me|stats? on)\b/i.test(q)) {
        const results = await webSearch(q.slice(0, 220));
        if (results.length) {
          sys += "\n\nLIVE WEB RESULTS (answer from these; cite the URLs; never invent facts or links):\n" +
            results.map((r, i) => "[" + (i + 1) + "] " + r.title + "\n" + r.url + (r.snippet ? "\n" + r.snippet : "")).join("\n\n");
        } else {
          sys += "\n\n(Web search came back empty — tell Craig you couldn't pull live results and don't guess.)";
        }
      }
      try {
        const { msg, model: um } = await callModel({ messages: [{ role: "system", content: sys }, ...messages] });
        return res.json({ reply: msg.content || "", model: um });
      } catch (e2) {
        return res.status(502).json({ error: "Every model's busy right now — " + String(e2.message || e2).slice(0, 160) });
      }
    }
  } catch (err) {
    res.status(err.status || 500).json({ error: String(err.message || err) });
  }
});

// Teig's custom voice (OpenAI TTS, server-side key)
app.post("/api/tts", async (req, res) => {
  const key = process.env.OPENAI_API_KEY || "";
  if (!key) return res.status(500).json({ error: "No OpenAI key set on the server." });
  const text = String((req.body && req.body.text) || "").slice(0, 1200);
  if (!text) return res.status(400).json({ error: "No text." });
  const instructions = "You are Teig: a blunt, witty, confident New Orleans business partner. Warm but no-nonsense, a little sly and dry. Grounded, direct, natural pace.";
  async function call(model, withInstr) {
    const body = { model, voice: "onyx", input: text, response_format: "mp3" };
    if (withInstr) body.instructions = instructions;
    return fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  try {
    let r = await call("gpt-4o-mini-tts", true);
    if (!r.ok) r = await call("tts-1", false);
    if (!r.ok) {
      const t = await r.text();
      return res.status(r.status).json({ error: (t || "").slice(0, 300) || ("tts error " + r.status) });
    }
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader("Content-Type", "audio/mpeg");
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log("Teig listening on " + PORT));
