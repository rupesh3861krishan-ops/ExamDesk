module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  // Support 5 comma-separated keys in GEMINI_API_KEYS (or single GEMINI_API_KEY)
  const rawKeys = process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || "";
  const keys = rawKeys
    .split(/[\n,;]+/)
    .map(k => k.trim())
    .filter(Boolean);

  if (keys.length === 0) {
    return res.status(503).json({ error: "No Gemini API keys configured" });
  }

  let bodyObj = req.body || {};
  if (typeof bodyObj === "string") {
    try { bodyObj = JSON.parse(bodyObj); } catch { bodyObj = {}; }
  }
  const { system, prompt, jsonMode = false } = bodyObj;
  if (!prompt) return res.status(400).json({ error: "Missing prompt" });

  // Spread load evenly across all keys by starting at a random key index
  const startIdx = Math.floor(Math.random() * keys.length);
  const rotatedKeys = keys.map((_, i) => keys[(startIdx + i) % keys.length]);

  // Active Dec 2026 Free-Tier Gemini models (2.5-flash was retired Dec 1, 2026)
  const models = ["gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.1-flash-lite"];

  let lastStatus = 429;
  let lastError = "All Gemini API keys busy";

  for (const model of models) {
    const genConfig = {
      thinkingConfig: { thinkingLevel: "minimal" }
    };
    if (jsonMode) {
      genConfig.responseMimeType = "application/json";
    }

    const payload = {
      contents: [{ role: "user", parts: [{ text: String(prompt) }] }],
      generationConfig: genConfig
    };
    if (system) {
      payload.systemInstruction = { parts: [{ text: String(system) }] };
    }

    for (const apiKey of rotatedKeys) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const r = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify(payload)
        });
        clearTimeout(timer);

        const rawText = await r.text();
        let data = {};
        try { data = JSON.parse(rawText); } catch {}

        if (r.ok) {
          const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
          if (text.trim()) {
            return res.status(200).json({ text, model });
          }
        }

        lastStatus = r.status || 500;
        lastError = data?.error?.message || `HTTP ${lastStatus}`;

        // If model not found (404) or bad request (400), move to next model immediately
        if (r.status === 404 || r.status === 400) {
          break;
        }
        // Only rotate to next key on quota/rate/auth/server errors
        if (![429, 403, 500, 502, 503, 504].includes(r.status)) {
          break;
        }
      } catch (err) {
        clearTimeout(timer);
        lastStatus = err?.name === "AbortError" ? 504 : 502;
        lastError = err?.message || "Network error";
      }
    }
  }

  // Trigger automatic Pollinations fallback in index.html
  return res.status(lastStatus).json({ error: lastError });
};