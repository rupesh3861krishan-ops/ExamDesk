async function fetchSingleRssQuery(queryText) {
  if (!queryText) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3800);
  try {
    const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(queryText)}&hl=en-IN&gl=IN&ceid=IN:en`;
    const r = await fetch(rssUrl, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0" }
    });
    clearTimeout(timer);
    if (!r.ok) return [];
    const xml = await r.text();
    const items = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/g;
    let m;
    while ((m = itemRegex.exec(xml)) !== null && items.length < 20) {
      const block = m[1];
      const titleM = block.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>|<title>([\s\S]*?)<\/title>/);
      const dateM = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
      const title = (titleM?.[1] || titleM?.[2] || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
      const pubDate = (dateM?.[1] || "").trim().slice(0, 16);
      const low = title.toLowerCase();
      if (title && !/(bankersadda|adda247|testbook|oliveboard|finology|gktoday|affairscloud|jagran\s*josh)/i.test(low)) {
        items.push({ title, line: `- ${title}${pubDate ? ` (${pubDate})` : ""}` });
      }
    }
    return items;
  } catch {
    clearTimeout(timer);
    return [];
  }
}

async function fetchVerifiedNewsContext(queryText) {
  if (!queryText) return "";
  const queries = String(queryText).split("|").map(q => q.trim()).filter(Boolean).slice(0, 3);
  if (!queries.length) return "";
  const results = await Promise.all(queries.map(fetchSingleRssQuery));
  const seen = new Set();
  const merged = [];
  for (const list of results) {
    for (const it of list) {
      const key = it.title.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(it.line);
      if (merged.length >= 36) break;
    }
    if (merged.length >= 36) break;
  }
  return merged.join("\n");
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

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
  const { system, prompt, jsonMode = false, caSearchQuery = "" } = bodyObj;
  if (!prompt) return res.status(400).json({ error: "Missing prompt" });

  let finalPrompt = String(prompt);
  if (caSearchQuery) {
    const newsLines = await fetchVerifiedNewsContext(String(caSearchQuery));
    if (newsLines) {
      finalPrompt = `${finalPrompt}\n\nLIVE GOOGLE NEWS INDIA HEADLINES FOR REFERENCE (use these together with your verified knowledge of that month/period for SSC & Railway exams; cover all requested categories with real, authentic events and NEVER write "No verified major update in fetched headlines"):\n${newsLines}`;
    }
  }

  const startIdx = Math.floor(Math.random() * keys.length);
  const rotatedKeys = keys.map((_, i) => keys[(startIdx + i) % keys.length]);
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
      contents: [{ role: "user", parts: [{ text: finalPrompt }] }],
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

        if (r.status === 404 || r.status === 400) break;
        if (![429, 403, 500, 502, 503, 504].includes(r.status)) break;
      } catch (err) {
        clearTimeout(timer);
        lastStatus = err?.name === "AbortError" ? 504 : 502;
        lastError = err?.message || "Network error";
      }
    }
  }

  return res.status(lastStatus).json({ error: lastError });
};