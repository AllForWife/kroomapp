// 🔎 點歌平板的 YouTube 搜尋：用玩家自己的網路把搜尋結果頁抓回來，交給頁面去讀（shared/yt-results.mjs）。全部玩家都從伺服器搜會被 YouTube 限流（2026-12-22）。
//  · 頁面只給歌名；網址由這裡組，不能拿來抓別的網站。不帶玩家的 YouTube 登入資料。
//  · YouTube 要求確認（轉去 google.com/sorry、429、403）就停：回 'limited' 並休息一分鐘，頁面改走伺服器。不重試、不去解那一頁。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const PER_MIN = 30, MAX = 6_000_000;
function createYtSearch({ fetch: f = (...a) => fetch(...a), now = Date.now } = {}) {
  let restUntil = 0, at = [];
  return async function ytSearch(raw) {
    const q = String(raw ?? '').trim().slice(0, 120), t = now(); if (!q) return { ok: false, why: 'empty' };
    at = at.filter((x) => t - x < 60_000);
    if (t < restUntil || at.length >= PER_MIN) return { ok: false, why: 'limited' };
    at.push(t);
    let url = `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&sp=EgIQAQ%253D%253D`;
    const limited = () => { restUntil = now() + 60_000; return { ok: false, why: 'limited' }; };
    try {
      for (let hop = 0; hop < 4; hop++) {
        const r = await f(url, { redirect: 'manual', signal: AbortSignal.timeout(9000), headers: { 'user-agent': UA, 'accept-language': 'zh-TW,zh;q=0.9,en;q=0.8', cookie: 'CONSENT=YES+1; SOCS=CAI' } });
        if (r.status === 429 || r.status === 403) return limited();
        const loc = r.status >= 300 && r.status < 400 ? r.headers.get('location') : '';
        if (loc) { const u = new URL(loc, url); if (u.protocol !== 'https:' || u.hostname !== 'www.youtube.com' || u.pathname.startsWith('/sorry')) return limited(); url = u.href; continue; }
        if (r.status !== 200) return { ok: false, why: 'http' };
        const html = await r.text(); return html.length > MAX ? { ok: false, why: 'http' } : { ok: true, html };
      }
      return limited();
    } catch { return { ok: false, why: 'net' }; }
  };
}
module.exports = { createYtSearch };
