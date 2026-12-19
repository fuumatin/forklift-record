// forklift-auth — 叉车记录 Web 长期登录 Worker
// 接口与 Web cache107 index.html 调用处对齐：
//   GET  /auth/start?return_to=<url>   → 302 Google OAuth (code, offline, consent)
//   GET  /auth/callback?code&state     → 换 token，refresh token 加密存 Cookie，302 回 return_to?auth=ok|error|denied
//   POST /auth/refresh (credentials)   → {access_token, expires_in, email} / 401
//   POST /auth/logout                  → 清 Cookie
//   GET  /health                       → {ok:true, configured:bool}
// 密钥只读 env：GOOGLE_CLIENT_SECRET / COOKIE_SECRET（Cloudflare secret），代码里没有真密钥。

const ALLOWED_ORIGIN = "https://orbitcomm1.github.io";
const DEFAULT_RETURN_TO = "https://orbitcomm1.github.io/forklift-record/";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPES = "openid email https://www.googleapis.com/auth/drive";
const SESSION_COOKIE = "forklift_session";
const STATE_COOKIE = "forklift_oauth_state";
const SESSION_MAX_AGE = 180 * 24 * 60 * 60; // 180 天
const STATE_MAX_AGE = 10 * 60; // 10 分钟

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") return preflight(request);

    try {
      if (path === "/health" && request.method === "GET") return health(env);
      if (path === "/auth/start" && request.method === "GET") return start(request, env, url);
      if (path === "/auth/callback" && request.method === "GET") return callback(request, env, url);
      if (path === "/auth/refresh" && request.method === "POST") return refresh(request, env);
      if (path === "/auth/logout" && request.method === "POST") return logout(request);
      return json(request, { error: "not_found" }, 404);
    } catch (e) {
      return json(request, { error: "server_error" }, 500);
    }
  },
};

function configured(env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.COOKIE_SECRET);
}

function health(env) {
  return new Response(JSON.stringify({ ok: true, configured: configured(env) }), {
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

// ---------- CORS：只允许 https://orbitcomm1.github.io + credentials ----------
function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  if (origin !== ALLOWED_ORIGIN) return {};
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function preflight(request) {
  const headers = corsHeaders(request);
  if (!headers["Access-Control-Allow-Origin"]) return new Response(null, { status: 403 });
  return new Response(null, { status: 204, headers });
}

function json(request, obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...corsHeaders(request),
      ...extraHeaders,
    },
  });
}

// ---------- return_to 白名单 ----------
function safeReturnTo(raw) {
  try {
    const u = new URL(raw || DEFAULT_RETURN_TO);
    if (u.origin !== ALLOWED_ORIGIN) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function withAuthFlag(returnTo, flag) {
  const u = new URL(returnTo);
  u.searchParams.set("auth", flag);
  return u.toString();
}

// ---------- Cookie ----------
// 不要加 Partitioned：callback 是 workers.dev 顶层导航设 Cookie，
// Web 在 github.io 跨站 POST /auth/refresh 时分区不同，分区 Cookie 读不到 → 登录循环。
function cookieHeader(name, value, maxAge) {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=None`;
}
function clearCookieHeader(name) {
  return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None`;
}
function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}

// ---------- 加密（AES-GCM，密钥由 COOKIE_SECRET 派生） ----------
const enc = new TextEncoder();
const dec = new TextDecoder();

function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64url(str) {
  const s = str.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function aesKey(env) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(env.COOKIE_SECRET));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await aesKey(env),
    enc.encode(JSON.stringify(obj))
  );
  return b64url(iv) + "." + b64url(ct);
}

async function unseal(env, value) {
  try {
    const [ivPart, ctPart] = String(value || "").split(".");
    if (!ivPart || !ctPart) return null;
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64url(ivPart) },
      await aesKey(env),
      unb64url(ctPart)
    );
    return JSON.parse(dec.decode(pt));
  } catch {
    return null;
  }
}

// ---------- /auth/start ----------
async function start(request, env, url) {
  const returnTo = safeReturnTo(url.searchParams.get("return_to"));
  if (!returnTo) return json(request, { error: "bad_return_to" }, 400);
  if (!configured(env)) return Response.redirect(withAuthFlag(returnTo, "error"), 302);

  const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const stateValue = await seal(env, { state, return_to: returnTo, exp: Date.now() + STATE_MAX_AGE * 1000 });

  const auth = new URL(GOOGLE_AUTH_URL);
  auth.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
  auth.searchParams.set("redirect_uri", new URL("/auth/callback", url.origin).toString());
  auth.searchParams.set("response_type", "code");
  auth.searchParams.set("scope", SCOPES);
  auth.searchParams.set("access_type", "offline");
  auth.searchParams.set("prompt", "consent");
  auth.searchParams.set("include_granted_scopes", "true");
  auth.searchParams.set("state", state);

  return new Response(null, {
    status: 302,
    headers: {
      Location: auth.toString(),
      "Set-Cookie": cookieHeader(STATE_COOKIE, stateValue, STATE_MAX_AGE),
      "cache-control": "no-store",
    },
  });
}

// ---------- /auth/callback ----------
async function callback(request, env, url) {
  const stateCookie = await unseal(env, readCookie(request, STATE_COOKIE));
  const returnTo = safeReturnTo(stateCookie?.return_to) || DEFAULT_RETURN_TO;
  const fail = (flag) =>
    new Response(null, {
      status: 302,
      headers: {
        Location: withAuthFlag(returnTo, flag),
        "Set-Cookie": clearCookieHeader(STATE_COOKIE),
        "cache-control": "no-store",
      },
    });

  if (url.searchParams.get("error")) return fail("denied");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !stateCookie || state !== stateCookie.state || Date.now() > stateCookie.exp) {
    return fail("error");
  }
  if (!configured(env)) return fail("error");

  const tokenResp = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: new URL("/auth/callback", url.origin).toString(),
      grant_type: "authorization_code",
    }),
  });
  const tok = await tokenResp.json().catch(() => null);
  if (!tokenResp.ok || !tok?.refresh_token) return fail("error");

  const email = emailFromIdToken(tok.id_token);
  const session = await seal(env, { refresh_token: tok.refresh_token, email });

  const headers = new Headers({
    Location: withAuthFlag(returnTo, "ok"),
    "cache-control": "no-store",
  });
  headers.append("Set-Cookie", cookieHeader(SESSION_COOKIE, session, SESSION_MAX_AGE));
  headers.append("Set-Cookie", clearCookieHeader(STATE_COOKIE));
  return new Response(null, { status: 302, headers });
}

function emailFromIdToken(idToken) {
  try {
    const payload = JSON.parse(dec.decode(unb64url(String(idToken).split(".")[1])));
    return String(payload.email || "");
  } catch {
    return "";
  }
}

// ---------- /auth/refresh ----------
async function refresh(request, env) {
  const session = await unseal(env, readCookie(request, SESSION_COOKIE));
  if (!session?.refresh_token) return json(request, { error: "no_session" }, 401);
  if (!configured(env)) return json(request, { error: "not_configured" }, 500);

  const tokenResp = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: session.refresh_token,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      grant_type: "refresh_token",
    }),
  });
  const tok = await tokenResp.json().catch(() => null);
  if (!tokenResp.ok || !tok?.access_token) {
    // refresh token 已失效/被撤销：清 Cookie，前端收到 401 会提示重新登录
    return json(request, { error: "refresh_failed" }, 401, {
      "Set-Cookie": clearCookieHeader(SESSION_COOKIE),
    });
  }

  // Google 偶尔轮换 refresh token，有新的就更新 Cookie
  const extra = {};
  if (tok.refresh_token && tok.refresh_token !== session.refresh_token) {
    const next = await seal(env, { refresh_token: tok.refresh_token, email: session.email || "" });
    extra["Set-Cookie"] = cookieHeader(SESSION_COOKIE, next, SESSION_MAX_AGE);
  }

  return json(
    request,
    {
      access_token: tok.access_token,
      expires_in: Number(tok.expires_in) || 3600,
      email: session.email || emailFromIdToken(tok.id_token),
    },
    200,
    extra
  );
}

// ---------- /auth/logout ----------
function logout(request) {
  return json(request, { ok: true }, 200, {
    "Set-Cookie": clearCookieHeader(SESSION_COOKIE),
  });
}
