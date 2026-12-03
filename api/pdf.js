module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

  const id = String(req.query?.id || "").trim();
  if (!/^[a-zA-Z0-9_-]{10,80}$/.test(id)) {
    return res.status(400).json({ error: "Invalid PDF ID" });
  }

  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
  };

  try {
    let targetUrl = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`;
    let upstream = await fetch(targetUrl, { redirect: "follow", headers });
    let buf = Buffer.from(await upstream.arrayBuffer());
    let isPdf = buf.slice(0, 5).toString("ascii") === "%PDF-";

    if (!isPdf) {
      const text = buf.toString("utf8", 0, Math.min(buf.length, 32000));
      const confirmMatch = text.match(/confirm=([0-9A-Za-z_-]+)/) || text.match(/name="confirm"\s+value="([^"]+)"/);
      const uuidMatch = text.match(/uuid=([0-9A-Za-z_-]+)/) || text.match(/name="uuid"\s+value="([^"]+)"/);
      const confirmVal = confirmMatch ? confirmMatch[1] : "t";
      targetUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=${encodeURIComponent(confirmVal)}` +
        (uuidMatch ? `&uuid=${encodeURIComponent(uuidMatch[1])}` : "");
      upstream = await fetch(targetUrl, { redirect: "follow", headers });
      buf = Buffer.from(await upstream.arrayBuffer());
      isPdf = buf.slice(0, 5).toString("ascii") === "%PDF-";
    }

    if (!upstream.ok || !isPdf) {
      return res.status(502).json({ error: "Upstream PDF unavailable" });
    }

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.status(200).send(buf);
  } catch (err) {
    return res.status(502).json({ error: err?.message || "PDF proxy error" });
  }
};