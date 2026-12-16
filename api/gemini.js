// ExamDesk Vercel Serverless Function — place at: api/gemini.js
// Required Vercel Environment Variable: GEMINI_API_KEY
// Uses CommonJS so it works on Vercel even without package.json ("type": "module")

const MODELS = ["gemini-2.5-flash", "gemini-2.0-flash"];

async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
  if (!apiKey) {
    return res.status(500).json({ error: "Missing GEMINI_API_KEY in Vercel environment variables." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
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
          "You have live Google Search enabled via the google_search tool. ALWAYS search the live web for real, verified, up-to-date Indian and global news before answering.",
          "Never say you lack internet access when Google Search results are available. Focus strictly on high-yield SSC (CGL, CHSL, MTS, GD) & Railway (RRB NTPC, Group D) exam facts: exact names, dates, venues, figures, ministries, awards, treaties, sports winners, and Important Days.",
          jsonMode ? "Return ONLY a valid raw JSON array with no markdown code fences or extra prose." : ""
        ].filter(Boolean).join("\n")
      : system;

    const userPromptText = useSearch && caSearchQuery
      ? `${prompt}\n\n[Search Focus Keywords: ${caSearchQuery.replace(/\|/g, " ; ")}]`
      : prompt;

    let lastErr = "Gemini request failed.";

    for (const model of MODELS) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const payload = {
        contents: [{ role: "user", parts: [{ text: userPromptText }] }],
        generationConfig: {
          temperature,
          maxOutputTokens: jsonMode ? 4096 : 2500
        }
      };

      if (systemInstructionText) {
        payload.systemInstruction = {
          parts: [{ text: systemInstructionText }]
        };
      }

      if (useSearch) {
        // Official Gemini native live Google Search grounding (real-time web search)
        payload.tools = [{ google_search: {} }];
      } else if (jsonMode) {
        payload.generationConfig.responseMimeType = "application/json";
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 50000);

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
          lastErr = data?.error?.message || `HTTP ${apiRes.status}`;
          continue;
        }

        const parts = data?.candidates?.[0]?.content?.parts || [];
        const text = parts
          .map(p => (typeof p?.text === "string" ? p.text : ""))
          .join("")
          .trim();

        if (text) {
          return res.status(200).json({
            text,
            model,
            grounded: useSearch
          });
        }
        lastErr = "Empty response from Gemini.";
      } catch (err) {
        clearTimeout(timeout);
        lastErr = err?.name === "AbortError" ? "Gemini request timed out." : String(err?.message || err);
      }
    }

    return res.status(502).json({ error: lastErr });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}

module.exports = handler;
module.exports.config = { maxDuration: 60 };