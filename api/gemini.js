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

  const { system, prompt, temperature = 0.5, jsonMode = false } = req.body || {};
  if (!prompt) return res.status(400).json({ error: "Missing prompt" });

  // Spread load evenly across all keys by starting at a random key index
  const startIdx = Math.floor(Math.random() * keys.length);
  const rotatedKeys = keys.map((_, i) => keys[(startIdx + i) % keys.length]);
  const models = ["gemini-2.5-flash", "gemini-2.5-flash-lite"];

  let lastStatus = 429;
  let lastError = "All Gemini API keys busy";

  for (const model of models) {
    const genConfig = { temperature };
    if (jsonMode) {
      genConfig.responseMimeType = "application/json";
    }
    // Disable thinking on 2.5-flash so 10-MCQ JSON generation completes in ~2-4s (well within Vercel's 10s limit)
    if (model === "gemini-2.5-flash") {
      genConfig.thinkingConfig = { thinkingBudget: 0 };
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
      const timer = setTimeout(() => controller.abort(), 8500);
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const r = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify(payload)
        });
        clearTimeout(timer);

        const data = await r.json();
        if (r.ok) {
          const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
          if (text.trim()) {
            return res.status(200).json({ text, model });
          }
        }

        lastStatus = r.status || 500;
        lastError = data?.error?.message || `HTTP ${lastStatus}`;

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