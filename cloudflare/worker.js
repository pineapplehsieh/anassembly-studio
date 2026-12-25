// Cloudflare Worker：取代原本 Netlify 上的三支小函式（auth / callback / stats）。
//
//   GET /auth      — OAuth 第一步：導到 GitHub 授權頁
//   GET /callback  — OAuth 第二步：GitHub 導回來，用 code 換 token，再用 postMessage 交給後台頁面
//   GET /stats     — 讀 GoatCounter 的訪客統計，整理成後台儀表板要用的格式
//
// 在 Cloudflare 的 Worker 設定頁（Settings → Variables and Secrets）需要設定四個值：
//   OAUTH_GITHUB_CLIENT_ID      — GitHub OAuth App 的 Client ID                （一般文字變數）
//   OAUTH_GITHUB_CLIENT_SECRET  — GitHub OAuth App 的 Client Secret            （Secret，加密）
//   GOATCOUNTER_SITE            — GoatCounter 網站代碼，例如 anassembly         （一般文字變數）
//   GOATCOUNTER_API_TOKEN       — GoatCounter 帳號設定裡產生的 API key          （Secret，加密）
// 這些值都是你自己貼在 Cloudflare 的設定頁，不會出現在這個檔案、也不會進 GitHub。
//
// 後台頁面在 pineapplehsieh.github.io，Worker 在 workers.dev，是不同網域，
// 所以 /stats 要回 CORS 許可標頭；只開放給自己的網站網域。
const ALLOWED_ORIGIN = "https://pineapplehsieh.github.io";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/auth") return handleAuth(url, env);
      if (url.pathname === "/callback") return await handleCallback(url, env);
      if (url.pathname === "/stats") return await handleStats(request, env);
    } catch (err) {
      return new Response("Worker error: " + (err && err.message || err), { status: 500 });
    }
    return new Response("Anassembly API OK. 可用的路徑：/auth、/callback、/stats", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },
};

/* ---------- /auth ---------- */
function handleAuth(url, env) {
  if (!env.OAUTH_GITHUB_CLIENT_ID) {
    return new Response("缺少變數 OAUTH_GITHUB_CLIENT_ID", { status: 500 });
  }
  const params = new URLSearchParams({
    client_id: env.OAUTH_GITHUB_CLIENT_ID,
    redirect_uri: `${url.origin}/callback`,
    scope: "repo,user",
  });
  return Response.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`, 302);
}

/* ---------- /callback ---------- */
// 跟 Decap CMS 溝通用的 postMessage 協定是固定格式，後台頁面照這個格式接收。
async function handleCallback(url, env) {
  const code = url.searchParams.get("code");
  let messageType = "success";
  let payload;

  if (!code) {
    messageType = "error";
    payload = { message: "缺少授權碼（code）" };
  } else if (!env.OAUTH_GITHUB_CLIENT_ID || !env.OAUTH_GITHUB_CLIENT_SECRET) {
    messageType = "error";
    payload = { message: "缺少變數 OAUTH_GITHUB_CLIENT_ID / OAUTH_GITHUB_CLIENT_SECRET" };
  } else {
    try {
      const resp = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          client_id: env.OAUTH_GITHUB_CLIENT_ID,
          client_secret: env.OAUTH_GITHUB_CLIENT_SECRET,
          code,
        }),
      });
      const data = await resp.json();
      if (data.error) {
        messageType = "error";
        payload = { message: data.error_description || data.error };
      } else {
        payload = { token: data.access_token, provider: "github" };
      }
    } catch (err) {
      messageType = "error";
      payload = { message: err.message };
    }
  }

  const payloadJson = JSON.stringify(payload).replace(/</g, "\\u003c");
  const html = `<!DOCTYPE html>
<html>
<body>
<script>
(function () {
  function receiveMessage(e) {
    window.opener.postMessage(
      'authorization:github:${messageType}:${payloadJson}',
      e.origin
    );
    window.removeEventListener("message", receiveMessage, false);
  }
  window.addEventListener("message", receiveMessage, false);
  window.opener.postMessage("authorizing:github", "*");
})();
</script>
${messageType === "success" ? "Authorized. 這個視窗會自動關閉…" : "登入失敗，這個視窗可以直接關閉。"}
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/* ---------- /stats ---------- */
// GoatCounter 的 API 限制「每秒最多 4 個請求」，超過會回 429。所以請求一律排隊、
// 間隔至少 MIN_GAP_MS 才送下一個，被限流時也會依照對方建議的等待時間自動重試。
const FAR_PAST = "2020-01-01T00:00:00Z";
const MIN_GAP_MS = 300;
const MAX_TRIES = 4;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isoDaysAgo(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}

function corsHeaders(request) {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function json(request, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(request) },
  });
}

async function handleStats(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });

  const site = env.GOATCOUNTER_SITE;
  const token = env.GOATCOUNTER_API_TOKEN;
  if (!site || !token) {
    return json(request, 500, { error: "缺少變數 GOATCOUNTER_SITE / GOATCOUNTER_API_TOKEN" });
  }

  let lastRequestAt = 0;
  async function gcFetch(path, params) {
    const qs = new URLSearchParams(params || {});
    const url = `https://${site}.goatcounter.com/api/v0${path}?${qs.toString()}`;
    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
      const wait = lastRequestAt + MIN_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastRequestAt = Date.now();

      const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
      if (res.ok) return res.json();

      const text = await res.text().catch(() => "");
      if (res.status === 429 && attempt < MAX_TRIES) {
        const m = /try again in ([\d.]+)\s*ms/i.exec(text);
        await sleep(Math.max(m ? Math.ceil(parseFloat(m[1])) + 100 : 0, 600));
        continue;
      }
      const brief = text.replace(/\s+/g, " ").slice(0, 160);
      throw new Error(`GoatCounter ${path} ${res.status}: ${brief}`);
    }
  }

  try {
    const now = new Date().toISOString();

    // 上面四個數字是核心，任何一個失敗就整個回報錯誤。
    const today = await gcFetch("/stats/total", { start: isoDaysAgo(0), end: now });
    const last7 = await gcFetch("/stats/total", { start: isoDaysAgo(7), end: now });
    const last30 = await gcFetch("/stats/total", { start: isoDaysAgo(30), end: now });
    const allTime = await gcFetch("/stats/total", { start: FAR_PAST, end: now });

    // 熱門頁面是附加資訊，失敗的話不要拖垮上面的數字，只把原因帶回去給後台顯示。
    let topPages = [];
    let topPagesError = null;
    try {
      const hits = await gcFetch("/stats/hits", { start: FAR_PAST, end: now, limit: 10 });
      topPages = (hits.hits || []).map((h) => ({ path: h.path, title: h.title, count: h.count }));
    } catch (err) {
      topPagesError = err.message;
    }

    // 每日瀏覽次數（最近 90 天，每天一筆；沒有紀錄的日子由後台補 0）。
    let daily = [];
    let dailyError = null;
    try {
      const series = await gcFetch("/stats/total", { start: isoDaysAgo(89), end: now });
      daily = (series.stats || []).map((s) => ({ day: String(s.day).slice(0, 10), count: s.daily || 0 }));
    } catch (err) {
      dailyError = err.message;
    }

    // 每一天各頁面被瀏覽幾次（最近 90 天）：後台點圖上的某一天就能列出那天看了哪些頁面。
    let dailyPages = {};
    let dailyPagesError = null;
    let dailyPagesMore = false;
    try {
      const hits = await gcFetch("/stats/hits", { start: isoDaysAgo(89), end: now, limit: 100, daily: "true" });
      dailyPagesMore = !!hits.more;
      (hits.hits || []).forEach((h) => {
        if (h.event) return;
        (h.stats || []).forEach((s) => {
          const c = s.daily != null ? s.daily : (Array.isArray(s.hourly) ? s.hourly.reduce((a, b) => a + b, 0) : 0);
          if (!c) return;
          const day = String(s.day).slice(0, 10);
          (dailyPages[day] = dailyPages[day] || []).push({ path: h.path, count: c });
        });
      });
      Object.keys(dailyPages).forEach((d) => dailyPages[d].sort((a, b) => b.count - a.count));
    } catch (err) {
      dailyPagesError = err.message;
    }

    return json(request, 200, {
      today: today.total,
      last7Days: last7.total,
      last30Days: last30.total,
      allTime: allTime.total,
      topPages,
      topPagesError,
      daily,
      dailyError,
      dailyPages,
      dailyPagesError,
      dailyPagesMore,
      dashboardUrl: `https://${site}.goatcounter.com`,
    });
  } catch (err) {
    return json(request, 502, { error: err.message });
  }
}
