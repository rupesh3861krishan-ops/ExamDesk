module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

  const id = String(req.query?.id || "").trim();
  if (!/^[a-zA-Z0-9_-]{10,80}$/.test(id)) {
    return res.status(400).json({ error: "Invalid PDF ID" });
  }

  try {
    let targetUrl = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`;
    let upstream = await fetch(targetUrl, { redirect: "follow" });
    let contentType = upstream.headers.get("content-type") || "";

    // Handle Google Drive virus-scan interstitial HTML if returned for larger PDFs
    if (upstream.ok && contentType.includes("text/html")) {
      const html = await upstream.text();
      const confirmMatch = html.match(/confirm=([0-9A-Za-z_-]+)/);
      const uuidMatch = html.match(/uuid=([0-9A-Za-z_-]+)/);
      if (confirmMatch) {
        targetUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=${encodeURIComponent(confirmMatch[1])}` +
          (uuidMatch ? `&uuid=${encodeURIComponent(uuidMatch[1])}` : "");
        upstream = await fetch(targetUrl, { redirect: "follow" });
        contentType = upstream.headers.get("content-type") || "";
      }
    }

    if (!upstream.ok || !contentType.includes("pdf")) {
      return res.status(502).json({ error: "Upstream PDF unavailable" });
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.status(200).send(buf);
  } catch (err) {
    return res.status(502).json({ error: err?.message || "PDF proxy error" });
  }
};