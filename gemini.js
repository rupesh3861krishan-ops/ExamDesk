// ExamDesk Vercel Serverless Function — place at: api/gemini.js
// Rotates across ALL Gemini keys (Primary + Native Google Search Grounding)
// and ALL Groq keys (Automatic Fallback + Live Google News RSS for CA)
//
// Add in Vercel -> Settings -> Environment Variables (never hardcode keys in GitHub!):
//   GEMINI_API_KEYS = key1,key2,key3,key4,key5   (or GEMINI_API_KEY / GEMINI_API_KEY_1..5)
//   GROQ_API_KEYS   = gsk_1,gsk_2,gsk_3,gsk_4,gsk_5 (or GROQ_API_KEY / GROQ_API_KEY_1..5)

export const maxDuration = 60;

const GEMINI_MODELS = ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"];
const GROQ_MODELS = ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"];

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

async function fetchGoogleNewsRssSnippets(queryStr) {
  try {
    const queries = String(queryStr || "India current affairs today")
      .split("|")
      .map(s => s.trim())
      .filter(Boolean)
      .slice(0, 2);

    const headlines = [];
    const seen = new Set();

    for (const q of queries) {
      const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-IN&gl=IN&ceid=IN:en`;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 5000);
      try {
        const r = await fetch(rssUrl, { signal: ctrl.signal });
        clearTimeout(t);
        if (!r.ok) continue;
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
    }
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
    console.error("[ExamDesk /api/gemini] No GEMINI or GROQ keys found in Vercel env.");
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

    // -------------------------------------------------------------------------
    // 1. PRIMARY: ALL GEMINI KEYS (Random rotation + full failover across all keys)
    // -------------------------------------------------------------------------
    const callGemini = async (apiKey, model, enableSearch) => {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const generationConfig = {
        temperature,
        maxOutputTokens: jsonMode ? 4096 : 2500
      };
      if (model.startsWith("gemini-2.5")) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }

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
      const timeout = setTimeout(() => controller.abort(), 30000);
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
        return { ok: false, status: 504, error: err?.name === "AbortError" ? "Gemini timeout" : String(err?.message || err) };
      }
    };

    if (geminiKeys.length) {
      const startKeyIdx = Math.floor(Math.random() * geminiKeys.length);
      for (let kOff = 0; kOff < geminiKeys.length; kOff++) {
        const apiKey = geminiKeys[(startKeyIdx + kOff) % geminiKeys.length];
        for (const model of GEMINI_MODELS) {
          const attempt = await callGemini(apiKey, model, useSearch);
          if (attempt.ok) {
            return res.status(200).json({
              text: attempt.text,
              model: attempt.model,
              provider: "gemini",
              grounded: attempt.grounded
            });
          }
          errors.push(`gemini[k${(startKeyIdx + kOff) % geminiKeys.length + 1}]/${model}: ${attempt.status} ${attempt.error}`);
          if (useSearch && (attempt.status === 400 || attempt.status === 403)) {
            const retryNoSearch = await callGemini(apiKey, model, false);
            if (retryNoSearch.ok) {
              return res.status(200).json({
                text: retryNoSearch.text,
                model: retryNoSearch.model,
                provider: "gemini",
                grounded: false
              });
            }
          }
          // Move immediately to the next Gemini key on auth/quota error
          if (attempt.status === 401 || attempt.status === 403 || attempt.status === 429) break;
        }
      }
    }

    // -------------------------------------------------------------------------
    // 2. FALLBACK: ALL GROQ KEYS (Random rotation + full failover across all keys)
    // -------------------------------------------------------------------------
    if (groqKeys.length) {
      let groqPrompt = prompt;
      if (useSearch) {
        const rssHeadlines = await fetchGoogleNewsRssSnippets(caSearchQuery || prompt);
        if (rssHeadlines) {
          groqPrompt = `${prompt}\n\nLIVE NEWS HEADLINES (India, up to ${todayIST}) — USE ONLY THESE VERIFIED HEADLINES:\n${rssHeadlines}`;
        }
      }

      const startGroqIdx = Math.floor(Math.random() * groqKeys.length);
      for (let kOff = 0; kOff < groqKeys.length; kOff++) {
        const groqKey = groqKeys[(startGroqIdx + kOff) % groqKeys.length];
        for (const model of GROQ_MODELS) {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 30000);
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
                max_tokens: jsonMode ? 4096 : 2200,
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
              errors.push(`groq[k${(startGroqIdx + kOff) % groqKeys.length + 1}]/${model}: ${apiRes.status} ${data?.error?.message || "error"}`);
              if (apiRes.status === 401 || apiRes.status === 403 || apiRes.status === 429) break;
              continue;
            }
            const text = String(data?.choices?.[0]?.message?.content || "").trim();
            if (text) {
              return res.status(200).json({
                text,
                model,
                provider: "groq",
                grounded: Boolean(useSearch)
              });
            }
          } catch (err) {
            clearTimeout(timeout);
            errors.push(`groq[k${(startGroqIdx + kOff) % groqKeys.length + 1}]/${model}: ${err?.name === "AbortError" ? "timeout" : String(err?.message || err)}`);
          }
        }
      }
    }

    console.error(`[ExamDesk /api/gemini] All providers failed (geminiKeys=${geminiKeys.length}, groqKeys=${groqKeys.length}):`, errors.join(" | "));
    return res.status(502).json({ error: errors[0] || "All AI providers failed." });
  } catch (err) {
    console.error("[ExamDesk /api/gemini] Unexpected error:", err);
    return res.status(500).json({ error: String(err?.message || err) });
  }
}