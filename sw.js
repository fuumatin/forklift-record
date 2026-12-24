// 叉车记录 web v3.11（显示版本）：只缓存网页外壳，记录和照片永远走 Google Drive。
// 缓存名用独立的 forklift-web-v3-151（不能跟旧版重名，旧缓存才会被清掉）；新 SW 装好立刻接管（skipWaiting +
// clients.claim），只删自己 forklift- 前缀的旧缓存（不动同源其他 app）；页面再靠 controllerchange / 版本比对自动重载一次。
const CACHE = "forklift-web-v3-151";
/* cache143: 报错通知本身也可能失败（matchAll 拒绝/postMessage 抛错/
   当下没有页面），不再二次静默：① 错误另存 Cache Storage 的
   sw-error，页面下次打开读出来露红条（读后删除）；② postMessage
   逐个 try，失败 console.error 留痕；③ 两条路都失败也 console.error
   报双份真因，绝不假装通知成功。
   cache144: sw-error 存 JSON 数组追加——旧版单槽 put，后一条错误
   覆盖前一条没人看过的。读旧值失败也 console 留痕后照写新值。 */
/* cache145 中: sw-error 读-改-写串行化——旧版两条错误并发时
   都读到同一旧数组、各 push 自己、后 put 覆盖先 put，先到的
   错误没人看过就丢了。现在 store 排队逐个追加。 */
let swErrorStoreChain = Promise.resolve();
function notifySwError(message){
  const store = swErrorStoreChain.then(() => caches.open(CACHE)).then(async c => {
    let msgs = [];
    try {
      const hit = await c.match("sw-error");
      if (hit) {
        const raw = await hit.text();
        try { const a = JSON.parse(raw);
          msgs = Array.isArray(a) ? a.map(String) : [raw];
        } catch (e) { msgs = raw ? [raw] : []; }
      }
    } catch (err) {
      console.error("[Forklift SW] sw-error readback failed", err);
    }
    if (!msgs.includes(message)) msgs.push(message);
    await c.put("sw-error", new Response(JSON.stringify(msgs),
      { headers: { "Content-Type": "application/json; charset=utf-8" } }));
  }).catch(err => { console.error(
      "[Forklift SW] sw-error store failed", message, err);
      throw err; });
  swErrorStoreChain = store.catch(() => {});
  const post = self.clients.matchAll({ type: "window" }).then(list => {
    let sent = 0, lastErr = null;
    list.forEach(c => { try {
      c.postMessage({ type: "sw-error", message }); sent++;
    } catch (err) { lastErr = err;
      console.error("[Forklift SW] sw-error postMessage failed", err); } });
    if (!sent && lastErr) throw lastErr;
    return sent;
  }).catch(err => { console.error(
    "[Forklift SW] sw-error notify failed", message, err); throw err; });
  return Promise.allSettled([store, post]).then(results => {
    if (results.every(r => r.status === "rejected"))
      console.error("[Forklift SW] sw-error undeliverable", message,
        results.map(r => r.reason));
  });
}
/* cache142/143: caches.put 失败不再浮动 Promise 静默消失——
   console + 通知页面露错（页面红条 updateErrors 分槽）。 */
function cachePut(request, response){
  return caches.open(CACHE).then(c => c.put(request, response))
    .catch(err => {
      console.warn("[Forklift SW] cache put failed", err);
      return notifySwError("新版缓存写入失败：" + String(err && err.message || err));
    });
}
const SHELL = ["./", "index.html", "manifest.json", "icon-192.png", "icon-512.png", "apple-touch-icon.png"];
self.addEventListener("install", e => {
  // cache82: reload bypasses the HTTP cache, so an old
  // index.html can never be stored as the new shell.
  e.waitUntil(caches.open(CACHE)
    .then(c => c.addAll(SHELL.map(u => new Request(u, { cache: "reload" }))))
    .then(() => self.skipWaiting())
    .catch(async err => {
      /* cache144 高1: 安装失败绝不吞——旧版 catch 后 waitUntil
         resolve，浏览器当安装成功走 activate，把旧的好缓存全删
         掉只剩残缺新外壳，离线打不开页面还假报恢复。现在：
         ① 通知页面露错；② 清掉残缺新外壳（保留 sw-error）；
         ③ rethrow 让 install 真失败，旧 SW 继续服务、旧缓存
         不动，下次打开浏览器会重试安装。 */
      console.warn("[Forklift SW] install failed", err);
      await notifySwError("新版缓存安装失败：" + String(err && err.message || err));
      try {
        const c = await caches.open(CACHE);
        await Promise.all(SHELL.map(u => c.delete(u)));
      } catch (e2) {
        console.error("[Forklift SW] partial shell cleanup failed", e2);
      }
      throw err;
    }));
});
self.addEventListener("activate", e => {
  /* cache145 中: activate 失败绝不吞——旧版 catch 后 waitUntil
     resolve，浏览器当启用成功，旧缓存没删/没 claim 也假装好。
     现在：每个旧缓存都试删、claim 照试，任一失败通知页面后
     rethrow，activate 真失败留痕。 */
  e.waitUntil((async () => {
    const errors = [];
    try {
      const keys = await caches.keys();
      const results = await Promise.allSettled(keys
        .filter(k => k.startsWith("forklift-") && k !== CACHE)
        .map(k => caches.delete(k)));
      for (const r of results)
        if (r.status === "rejected") errors.push(r.reason);
    } catch (err) { errors.push(err); }
    try { await self.clients.claim(); }
    catch (err) { errors.push(err); }
    if (errors.length) {
      console.warn("[Forklift SW] activate failed", errors);
      await notifySwError("新版启用失败："
        + errors.map(err => String(err && err.message || err)).join("；"));
      throw errors[0];
    }
  })());
});
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  // Google 登录和 Drive 请求不缓存，永远走网络
  if (url.origin !== location.origin) return;
  // 自动更新的版本检查请求直走网络，不进缓存（每次带时间戳，进缓存只会堆垃圾）
  if (url.searchParams.has("update-check")) return;
  const isPage = e.request.mode === "navigate" ||
    url.pathname.endsWith("/") || url.pathname.endsWith("/index.html");
  if (!isPage) {
    // cache70: static shell assets (icons/manifest) are
    // stale-while-revalidate - instant from cache, refreshed in the
    // background. The cache name bumps every release, so a new
    // version never serves stale assets for long.
    e.respondWith(
      caches.match(e.request, { ignoreSearch: true }).then(hit => {
        const network = fetch(e.request.url).then(resp => {
          if (resp.ok) e.waitUntil(cachePut(e.request, resp.clone()));
          return resp;
        }).catch(err => {
          if (hit) return hit;
          console.warn("[Forklift SW] static fetch failed", err);
          return new Response("离线且没有缓存，请连网后刷新", { status: 503 });
        });
        return hit || network;
      })
    );
    return;
  }
  // cache82: network-first with a 4s timeout - a very slow
  // (but not offline) network falls back to the cached
  // shell instead of spinning forever.
  const network = Promise.race([
    fetch(e.request.url, { cache: "no-store" }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("sw-timeout")), 4000))
  ]);
  e.respondWith(
    // 页面 network-first 且绕过 HTTP 缓存：有网永远拿到最新版，离线/超时才用缓存外壳
    network.then(resp => {
      if (resp.ok) e.waitUntil(cachePut(e.request, resp.clone()));
      return resp;
    }).catch(err => caches.match(e.request, { ignoreSearch: true })
      .then(hit => hit || caches.match("index.html"))
      .then(hit => hit || new Response(
        "离线且没有缓存（" + String(err && err.message || err) + "），请连网后刷新",
        { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } })))
  );
});

// 急件通知点击：聚焦已有页面并让它打开那笔记录；没有页面就新开带 #record= 的链接。
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const uuid = (e.notification.data && e.notification.data.uuid) || "";
  /* cache151 低: focus 失败不只通知报错——逐个页面试 focus，
     全失败就新开带 #record= 的窗口真打开记录。 */
  e.waitUntil((async () => {
    const list = await clients.matchAll(
      { type: "window", includeUncontrolled: true });
    for (const client of list) {
      if (!("focus" in client)) continue;
      try {
        await client.focus();
        if (uuid) client.postMessage({ type: "open-record", uuid: uuid });
        return;
      } catch (err) {
        console.warn("[Forklift SW] notification focus failed", err);
      }
    }
    const opened = await clients.openWindow(
      uuid ? "./#record=" + encodeURIComponent(uuid) : "./");
    if (!opened) throw new Error("openWindow returned null");
  })().catch(async err => {
      /* cache145: 同 activate——通知页面后 rethrow，不吞。 */
      console.warn("[Forklift SW] notification click failed", err);
      await notifySwError("通知点开失败：" + String(err && err.message || err));
      throw err;
    }));
});
