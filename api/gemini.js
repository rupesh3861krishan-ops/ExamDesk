// ExamDesk Vercel Serverless Function — place at: api/gemini.js
// Fast responses (thinkingBudget: 0) + generous 55s wait + Native Google Search Grounding

export const maxDuration = 60;

const MODELS = ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"];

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

  const rawKeys =
    process.env.GEMINI_API_KEY ||
    process.env.GEMINI_API_KEYS ||
    process.env.GOOGLE_API_KEY ||
    process.env.GOOGLE_GEMINI_API_KEY ||
    process.env.VITE_GEMINI_API_KEY ||
    process.env.API_KEY ||
    "";
  const keys = rawKeys.split(/[\n,]+/).map(k => k.trim()).filter(Boolean);

  if (!keys.length) {
    return res.status(500).json({ error: "Missing GEMINI_API_KEY in Vercel environment variables." });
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
          "You have live Google Search enabled. Always search the live web for real, verified, up-to-date Indian and global news before answering.",
          "Focus strictly on high-yield SSC (CGL, CHSL, MTS, GD) & Railway (RRB NTPC, Group D) exam facts: exact names, dates, venues, figures, ministries, awards, treaties, sports winners, and Important Days.",
          jsonMode ? "Return ONLY a valid raw JSON array with no markdown code fences or extra prose." : ""
        ].filter(Boolean).join("\n")
      : system;

    const userPromptText = useSearch && caSearchQuery
      ? `${prompt}\n\n[Search Focus: ${caSearchQuery.replace(/\|/g, " ; ")}]`
      : prompt;

    const callModel = async (apiKey, model, enableSearch) => {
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
      const timeout = setTimeout(() => controller.abort(), 55000);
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
        if (text) return { ok: true, text, model, grounded: enableSearch };
        return { ok: false, status: 502, error: "Empty response from Gemini." };
      } catch (err) {
        clearTimeout(timeout);
        return { ok: false, status: 504, error: err?.name === "AbortError" ? "Timeout" : String(err?.message || err) };
      }
    };

    const startKeyIdx = Math.floor(Math.random() * keys.length);
    let lastErr = "Gemini request failed.";

    for (let kOff = 0; kOff < Math.min(keys.length, 2); kOff++) {
      const apiKey = keys[(startKeyIdx + kOff) % keys.length];
      for (const model of MODELS) {
        const attempt = await callModel(apiKey, model, useSearch);
        if (attempt.ok) {
          return res.status(200).json({ text: attempt.text, model: attempt.model, grounded: attempt.grounded });
        }
        lastErr = attempt.error;
        if (useSearch && (attempt.status === 400 || attempt.status === 403)) {
          const fallback = await callModel(apiKey, model, false);
          if (fallback.ok) {
            return res.status(200).json({ text: fallback.text, model: fallback.model, grounded: false });
          }
        }
      }
    }

    return res.status(502).json({ error: lastErr });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}