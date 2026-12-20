// Vercel Serverless Function: api/yt-durations.js
// Fetches exact YouTube video lengths in batches of 50 using YouTube Data API v3.
// Set YOUTUBE_API_KEY in Vercel Project Settings -> Environment Variables.

const memCache = new Map(); // videoId -> { mins, ts }
const CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

function parseIsoDurationToMins(iso) {
  const m = String(iso || "").match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!m) return 0;
  const h = parseInt(m[1] || "0", 10);
  const min = parseInt(m[2] || "0", 10);
  const sec = parseInt(m[3] || "0", 10);
  const totalSec = h * 3600 + min * 60 + sec;
  if (totalSec <= 0) return 0;
  return Math.max(1, Math.round(totalSec / 60));
}

function sanitizeIds(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || "").split(",");
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const id = String(item || "").trim();
    if (/^[a-zA-Z0-9_-]{11}$/.test(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(204).end();

  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) {
    return res.status(503).json({
      ok: false,
      missingKey: true,
      error: "YOUTUBE_API_KEY is not configured in Vercel environment variables."
    });
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = {}; }
  }

  const ids = req.method === "POST"
    ? sanitizeIds(body?.ids)
    : sanitizeIds(req.query?.ids);

  if (!ids.length) {
    return res.status(200).json({ ok: true, durations: {} });
  }

  // Limit per request to keep edge runtime fast
  const targetIds = ids.slice(0, 250);
  const now = Date.now();
  const durations = {};
  const missing = [];

  for (const id of targetIds) {
    const cached = memCache.get(id);
    if (cached && now - cached.ts < CACHE_TTL_MS) {
      durations[id] = cached.mins;
    } else {
      missing.push(id);
    }
  }

  try {
    // Batch up to 50 video IDs per YouTube Data API v3 call (costs only 1 quota unit per batch)
    for (let i = 0; i < missing.length; i += 50) {
      const chunk = missing.slice(i, i + 50);
      const url = `https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id=${encodeURIComponent(chunk.join(","))}&key=${encodeURIComponent(apiKey)}`;
      const apiRes = await fetch(url);
      if (!apiRes.ok) {
        const errText = await apiRes.text().catch(() => "");
        return res.status(apiRes.status).json({
          ok: false,
          error: `YouTube API error (${apiRes.status})`,
          detail: errText.slice(0, 240)
        });
      }
      const data = await apiRes.json();
      const items = Array.isArray(data?.items) ? data.items : [];
      for (const item of items) {
        const id = item?.id;
        const mins = parseIsoDurationToMins(item?.contentDetails?.duration);
        if (id && mins > 0) {
          durations[id] = mins;
          memCache.set(id, { mins, ts: now });
        }
      }
    }

    res.setHeader("Cache-Control", "public, s-maxage=86400, stale-while-revalidate=604800");
    return res.status(200).json({ ok: true, durations });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err?.message || "Failed to fetch YouTube video durations."
    });
  }
}