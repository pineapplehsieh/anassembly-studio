# Cloudflare 設定說明

這個資料夾放的是把「後台登入」和「訪客統計」從 Netlify 搬到 Cloudflare Worker 的程式。
`worker.js` 的內容跟原本 `netlify/functions/` 底下三支函式一樣，只是改成 Cloudflare 的寫法。

全程都在 Cloudflare 與 GitHub 的網頁上操作，不需要安裝任何東西。
**密碼、Client Secret、API key 都只貼在 Cloudflare 的設定頁，不要貼到聊天或任何檔案。**

## A. 搬登入與統計到 Cloudflare Worker

1. 到 <https://dash.cloudflare.com> 註冊／登入（免費帳號即可）。
2. 左邊選 **Workers & Pages** → **Create** → **Create Worker**，名稱填 `anassembly-api` → **Deploy**。
3. 部署完按 **Edit code**，把裡面的範例全部刪掉，貼上這個資料夾的 `worker.js` 全部內容 → 右上 **Deploy**。
4. 先在 GitHub 新建一個登入用的 OAuth App（讓原本的 Netlify 登入先不受影響）：
   GitHub 右上頭像 → **Settings** → 最下面 **Developer settings** → **OAuth Apps** → **New OAuth App**
   - Application name：`Anassembly Admin (Cloudflare)`
   - Homepage URL：`https://pineapplehsieh.github.io/anassembly-studio/`
   - Authorization callback URL：`https://anassembly-api.<你的帳號>.workers.dev/callback`
     （Worker 的網址在 Worker 頁面右上角可以看到）
   - 建好之後按 **Generate a new client secret**，記下 Client ID 與 Client Secret。
5. 回到 Cloudflare 的 Worker 頁面 → **Settings** → **Variables and Secrets** → **Add**，加四筆：

   | 名稱 | 類型 | 值 |
   |---|---|---|
   | `OAUTH_GITHUB_CLIENT_ID` | Text | 第 4 步新 OAuth App 的 Client ID |
   | `OAUTH_GITHUB_CLIENT_SECRET` | **Secret** | 第 4 步的 Client Secret |
   | `GOATCOUNTER_SITE` | Text | `anassembly` |
   | `GOATCOUNTER_API_TOKEN` | **Secret** | 跟 Netlify 上設定的 GoatCounter API key 同一個 |

   （GoatCounter API key 如果找不到：GoatCounter 後台 → 右上 Settings → API → 建立一個新的。）
6. 把 Worker 的網址（不是機密）告訴我，我會把它填進 `admin/index.html` 的 `WORKER_BASE` 並測試。
   確認後台可以正常登入、看得到統計之後，Netlify 那邊就可以停用。

## B. Cloudflare Web Analytics（真實訪客的載入速度）

1. Cloudflare 左邊選 **Analytics & Logs** → **Web Analytics** → **Add a site**。
2. Hostname 填 `pineapplehsieh.github.io`，選 **Manual**（手動貼程式碼）。
3. 畫面會給一段 `<script ... data-cf-beacon='{"token": "xxxxxxxx"}'>`，把引號裡那串 token 告訴我
   （這個 token 本來就會出現在網頁原始碼裡，不是機密）。
4. 我會把它填進 `index.html` 的 `CF_BEACON_TOKEN`。之後在這個頁面可以看到真實訪客的
   LCP、INP、CLS 等載入指標。

注意：Cloudflare 預設不統計歐盟與英國的流量；GoatCounter 照常統計所有人的瀏覽次數。
