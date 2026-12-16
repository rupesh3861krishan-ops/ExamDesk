// ExamDesk Vercel Serverless Function — place at: api/gemini.js
// All 10 keys (5 Gemini + 5 Groq) work continuously together with hedged fast racing!
// - Non-search requests (Mocks, Chat, Quizzes): load-balances across BOTH Gemini and Groq keys continuously,
//   with hedged backup racing so a single slow key never causes an 18s+ stall or timeout.
// - Live Search / Current Affairs requests: routes to Gemini first (Native Google Search Grounding), with Groq + Google News RSS fallback.
// - Automatic live model discovery for both Gemini and Groq so retired models never break ExamDesk.

export const maxDuration = 60;

const DEFAULT_GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
const DEFAULT_GROQ_MODELS = ["llama-3.1-8b-instant", "llama-3.3-70b-versatile"];

let cachedGeminiModels = null;
let cachedGeminiAt = 0;
let cachedGroqModels = null;
let cachedGroqAt = 0;
let rrCounter = 0;
const MODEL_CACHE_MS = 60 * 60 * 1000;

function collectEnvKeys(baseNames, numberedPrefix) {
  const out = [];
  const seen = new Set();
  const addRaw = (raw) => {
    if (!raw) return;
    String(raw)
      .split(/[\n,;]+/)
      .map(s => s.trim())
      .filter(Boolean)
      .forEach(k => {
        if (!seen.has(k)) {
          seen.add(k);
          out.push(k);
        }
      });
  };
  for (const name of baseNames) addRaw(process.env[name]);
  for (let i = 1; i <= 10; i++) {
    addRaw(process.env[`${numberedPrefix}_${i}`]);
    addRaw(process.env[`${numberedPrefix}${i}`]);
  }
  return out;
}

async function discoverLiveGeminiModels(apiKey) {
  if (cachedGeminiModels && Date.now() - cachedGeminiAt < MODEL_CACHE_MS) {
    return cachedGeminiModels;
  }
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`, { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return DEFAULT_GEMINI_MODELS;
    const data = await r.json().catch(() => ({}));
    const list = (data?.models || [])
      .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
      .map(m => String(m.name || "").replace(/^models\//, ""))
      .filter(n => n && !/(embedding|imagen|veo|tts|audio|robotics|computer-use)/i.test(n));

    if (!list.length) return DEFAULT_GEMINI_MODELS;
    list.sort((a, b) => {
      const score = (s) => {
        if (/flash-lite/i.test(s)) return 0;
        if (/flash/i.test(s) && !/thinking|preview-tts/i.test(s)) return 1;
        if (/pro/i.test(s)) return 2;
        return 3;
      };
      return score(a) - score(b);
    });
    cachedGeminiModels = Array.from(new Set([...DEFAULT_GEMINI_MODELS.filter(m => list.includes(m)), ...list])).slice(0, 4);
    cachedGeminiAt = Date.now();
    return cachedGeminiModels;
  } catch {
    return DEFAULT_GEMINI_MODELS;
  }
}

async function discoverLiveGroqModels(groqKey) {
  if (cachedGroqModels && Date.now() - cachedGroqAt < MODEL_CACHE_MS) {
    return cachedGroqModels;
  }
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    const r = await fetch("https://api.groq.com/openai/v1/models", {
      headers: { "Authorization": `Bearer ${groqKey}` },
      signal: ctrl.signal
    });
    clearTimeout(t);
    if (!r.ok) return DEFAULT_GROQ_MODELS;
    const data = await r.json().catch(() => ({}));
    const list = (data?.data || [])
      .map(m => String(m?.id || "").trim())
      .filter(id => id && !/(whisper|guard|tts|playai|orpheus|embed|safeguard|prompt-guard|allam)/i.test(id));

    if (!list.length) return DEFAULT_GROQ_MODELS;
    // Prioritize fastest reliable instruction models first for 5s quiz/mock speed
    list.sort((a, b) => {
      const score = (s) => {
        if (/llama-4-scout|llama-3\.1-8b-instant/i.test(s)) return 0;
        if (/llama-3\.3-70b|qwen.*32b|llama-4/i.test(s)) return 1;
        if (/llama|qwen|gpt-oss|deepseek|mixtral/i.test(s)) return 2;
        return 3;
      };
      return score(a) - score(b);
    });
    cachedGroqModels = list.slice(0, 4);
    cachedGroqAt = Date.now();
    return cachedGroqModels;
  } catch {
    return DEFAULT_GROQ_MODELS;
  }
}

async function fetchGoogleNewsRssSnippets(queryStr) {
  try {
    const queries = String(queryStr || "India current affairs today")
      .split("|")
      .map(s => s.trim())
      .filter(Boolean)
      .slice(0, 2);

    const headlines = [];
    const seen = new Set();

    await Promise.all(queries.map(async (q) => {
      const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-IN&gl=IN&ceid=IN:en`;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 4000);
      try {
        const r = await fetch(rssUrl, { signal: ctrl.signal });
        clearTimeout(t);
        if (!r.ok) return;
        const xml = await r.text();
        const itemRegex = /<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?(?:<pubDate>([\s\S]*?)<\/pubDate>)?[\s\S]*?<\/item>/gi;
        let m;
        while ((m = itemRegex.exec(xml)) !== null && headlines.length < 18) {
          const title = m[1]
            .replace(/<!\[CDATA\[|\]\]>/g, "")
            .replace(/&amp;/g, "&")
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .trim();
          const pubDate = (m[2] || "").trim();
          const key = title.toLowerCase().slice(0, 60);
          if (title && !seen.has(key)) {
            seen.add(key);
            headlines.push(pubDate ? `- ${title} (${pubDate})` : `- ${title}`);
          }
        }
      } catch {
        clearTimeout(t);
      }
    }));
    return headlines.join("\n");
  } catch {
    return "";
  }
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const geminiKeys = collectEnvKeys(
    ["GEMINI_API_KEYS", "GEMINI_API_KEY", "GOOGLE_API_KEYS", "GOOGLE_API_KEY", "GOOGLE_GEMINI_API_KEY", "VITE_GEMINI_API_KEY", "API_KEY"],
    "GEMINI_API_KEY"
  );
  const groqKeys = collectEnvKeys(
    ["GROQ_API_KEYS", "GROQ_API_KEY"],
    "GROQ_API_KEY"
  );

  if (!geminiKeys.length && !groqKeys.length) {
    return res.status(500).json({ error: "Missing API keys in Vercel environment variables." });
  }

  try {
    let body = req.body || {};
    if (typeof body === "string") {
      body = JSON.parse(body || "{}");
    } else if (Buffer.isBuffer(body)) {
      body = JSON.parse(body.toString("utf8") || "{}");
    }

    const prompt = String(body.prompt || "").trim();
    const system = String(body.system || "").trim();
    const temperature = typeof body.temperature === "number" ? body.temperature : 0.2;
    const jsonMode = Boolean(body.jsonMode);
    const caSearchQuery = String(body.caSearchQuery || "").trim();
    const useSearch = Boolean(body.useSearch || caSearchQuery);
    const preferProvider = String(body.preferProvider || "auto").toLowerCase();

    if (!prompt) {
      return res.status(400).json({ error: "Prompt is required." });
    }

    const todayIST = new Date().toLocaleDateString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "numeric",
      month: "long",
      year: "numeric"
    });

    const systemInstructionText = useSearch
      ? [
          system,
          `Today's date in India (IST) is ${todayIST}.`,
          "Use the live Google Search results / news headlines provided to answer with real, verified, up-to-date Indian and global news.",
          "Focus strictly on high-yield SSC (CGL, CHSL, MTS, GD) & Railway (RRB NTPC, Group D) exam facts: exact names, dates, venues, figures, ministries, awards, treaties, sports winners, and Important Days.",
          jsonMode ? "Return ONLY a valid raw JSON array with no markdown code fences or extra prose." : ""
        ].filter(Boolean).join("\n")
      : system;

    const userPromptText = useSearch && caSearchQuery
      ? `${prompt}\n\n[Search Focus: ${caSearchQuery.replace(/\|/g, " ; ")}]`
      : prompt;

    const errors = [];
    const reqIdx = rrCounter++;
    const callTimeoutMs = jsonMode ? 9500 : 14000;

    const callGemini = async (apiKey, model, enableSearch) => {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const generationConfig = {
        temperature,
        maxOutputTokens: jsonMode ? 3200 : 2400
      };

      const payload = {
        contents: [{ role: "user", parts: [{ text: userPromptText }] }],
        generationConfig
      };
      if (systemInstructionText) {
        payload.systemInstruction = { parts: [{ text: systemInstructionText }] };
      }
      if (enableSearch) {
        payload.tools = [{ google_search: {} }];
      } else if (jsonMode) {
        payload.generationConfig.responseMimeType = "application/json";
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), callTimeoutMs);
      try {
        const apiRes = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
        clearTimeout(timeout);
        const data = await apiRes.json().catch(() => ({}));
        if (!apiRes.ok) {
          return { ok: false, status: apiRes.status, error: data?.error?.message || `HTTP ${apiRes.status}` };
        }
        const parts = data?.candidates?.[0]?.content?.parts || [];
        const text = parts.map(p => (typeof p?.text === "string" ? p.text : "")).join("").trim();
        if (text) return { ok: true, text, model, provider: "gemini", grounded: enableSearch };
        return { ok: false, status: 502, error: "Empty Gemini response" };
      } catch (err) {
        clearTimeout(timeout);
        return { ok: false, status: 504, error: err?.name === "AbortError" ? "Gemini slow" : String(err?.message || err) };
      }
    };

    const runGeminiPool = async () => {
      if (!geminiKeys.length) return null;
      let geminiModels = cachedGeminiModels || DEFAULT_GEMINI_MODELS;
      let discoveredGemini = Boolean(cachedGeminiModels);
      const startKeyIdx = (reqIdx + Math.floor(Math.random() * geminiKeys.length)) % geminiKeys.length;

      for (let kOff = 0; kOff < geminiKeys.length; kOff++) {
        const apiKey = geminiKeys[(startKeyIdx + kOff) % geminiKeys.length];
        for (let mIdx = 0; mIdx < geminiModels.length; mIdx++) {
          const model = geminiModels[mIdx];
          const attempt = await callGemini(apiKey, model, useSearch);
          if (attempt.ok) {
            return {
              text: attempt.text,
              model: attempt.model,
              provider: "gemini",
              grounded: attempt.grounded
            };
          }
          errors.push(`gemini[k${(startKeyIdx + kOff) % geminiKeys.length + 1}]/${model}: ${attempt.status} ${attempt.error}`);

          if (useSearch && (attempt.status === 400 || attempt.status === 403)) {
            const retryNoSearch = await callGemini(apiKey, model, false);
            if (retryNoSearch.ok) {
              return {
                text: retryNoSearch.text,
                model: retryNoSearch.model,
                provider: "gemini",
                grounded: false
              };
            }
          }

          if (attempt.status === 404 && !discoveredGemini) {
            discoveredGemini = true;
            geminiModels = await discoverLiveGeminiModels(apiKey);
            mIdx = -1;
            continue;
          }

          if (attempt.status === 401 || attempt.status === 403 || attempt.status === 429) break;
        }
      }
      return null;
    };

    const runGroqPool = async () => {
      if (!groqKeys.length) return null;
      let groqPrompt = prompt;
      if (useSearch) {
        const rssHeadlines = await fetchGoogleNewsRssSnippets(caSearchQuery || prompt);
        if (rssHeadlines) {
          groqPrompt = `${prompt}\n\nLIVE NEWS HEADLINES (India, up to ${todayIST}) — USE ONLY THESE VERIFIED HEADLINES:\n${rssHeadlines}`;
        }
      }

      let groqModels = cachedGroqModels || DEFAULT_GROQ_MODELS;
      let discoveredGroq = Boolean(cachedGroqModels);
      const startGroqIdx = (reqIdx + Math.floor(Math.random() * groqKeys.length)) % groqKeys.length;

      for (let kOff = 0; kOff < groqKeys.length; kOff++) {
        const groqKey = groqKeys[(startGroqIdx + kOff) % groqKeys.length];
        for (let mIdx = 0; mIdx < groqModels.length; mIdx++) {
          const model = groqModels[mIdx];
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), callTimeoutMs);
          try {
            const apiRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${groqKey}`
              },
              body: JSON.stringify({
                model,
                temperature,
                max_tokens: jsonMode ? 3200 : 2200,
                messages: [
                  ...(systemInstructionText ? [{ role: "system", content: systemInstructionText }] : []),
                  { role: "user", content: groqPrompt }
                ]
              }),
              signal: controller.signal
            });
            clearTimeout(timeout);
            const data = await apiRes.json().catch(() => ({}));
            if (!apiRes.ok) {
              const errMsg = data?.error?.message || `HTTP ${apiRes.status}`;
              errors.push(`groq[k${(startGroqIdx + kOff) % groqKeys.length + 1}]/${model}: ${apiRes.status} ${errMsg}`);
              if (apiRes.status === 404 && !discoveredGroq) {
                discoveredGroq = true;
                groqModels = await discoverLiveGroqModels(groqKey);
                mIdx = -1;
                continue;
              }
              if (apiRes.status === 401 || apiRes.status === 403 || apiRes.status === 429) break;
              continue;
            }
            const text = String(data?.choices?.[0]?.message?.content || "").trim();
            if (text) {
              return {
                text,
                model,
                provider: "groq",
                grounded: Boolean(useSearch)
              };
            }
          } catch (err) {
            clearTimeout(timeout);
            errors.push(`groq[k${(startGroqIdx + kOff) % groqKeys.length + 1}]/${model}: ${err?.name === "AbortError" ? "slow" : String(err?.message || err)}`);
          }
        }
      }
      return null;
    };

    const pickGroqFirst = !useSearch && groqKeys.length > 0 && (
      preferProvider === "groq" ||
      (preferProvider === "auto" && (reqIdx % 2 === 1))
    );

    // Hedged racing: if primary pool doesn't finish in 4s (and both providers exist),
    // start the secondary pool in parallel so whichever responds first wins immediately!
    const primaryFn = pickGroqFirst ? runGroqPool : runGeminiPool;
    const secondaryFn = pickGroqFirst ? runGeminiPool : runGroqPool;
    const hasBoth = geminiKeys.length > 0 && groqKeys.length > 0 && !useSearch;

    if (hasBoth) {
      const result = await new Promise((resolve) => {
        let settled = false;
        let finishedCount = 0;
        let hedgeStarted = false;

        const finish = (val) => {
          if (settled) return;
          if (val) {
            settled = true;
            clearTimeout(hedgeTimer);
            resolve(val);
            return;
          }
          finishedCount++;
          if (!hedgeStarted) {
            startSecondary();
          } else if (finishedCount >= 2) {
            settled = true;
            clearTimeout(hedgeTimer);
            resolve(null);
          }
        };

        const startSecondary = () => {
          if (hedgeStarted || settled) return;
          hedgeStarted = true;
          secondaryFn().then(finish).catch(() => finish(null));
        };

        const hedgeTimer = setTimeout(startSecondary, 4000);
        primaryFn().then(finish).catch(() => finish(null));
      });

      if (result) {
        return res.status(200).json(result);
      }
    } else {
      const firstResult = await primaryFn();
      if (firstResult) return res.status(200).json(firstResult);
      const secondResult = await secondaryFn();
      if (secondResult) return res.status(200).json(secondResult);
    }

    console.error(`[ExamDesk /api/gemini] All providers failed (geminiKeys=${geminiKeys.length}, groqKeys=${groqKeys.length}):`, errors.join(" | "));
    return res.status(502).json({ error: errors[0] || "All AI providers failed." });
  } catch (err) {
    console.error("[ExamDesk /api/gemini] Unexpected error:", err);
    return res.status(500).json({ error: String(err?.message || err) });
  }
}