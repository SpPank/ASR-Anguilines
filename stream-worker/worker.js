// Encrypted HLS stream for "A Separate Reality (Anguilines)" — the Cloudflare version of server.py.
//
//   /stream.m3u8     the playlist (a file deployed with the Worker); its key link is rewritten on every request into a signed link that
//                    expires after KEY_TTL seconds
//   /key?t=...       the AES-128 key (a Worker secret): only for a valid, unexpired signed link
//   /seg_00000.tkv   the encrypted chunks (files deployed with the Worker, reachable only through this code)
//   /tape/...        the desktop player's version (build_tape.py): index.json, with the same kind of key link, and its
//                    encrypted video (v_00000.tkv) and sound (a_00000.tkv) files
//
// Everything is answered only for requests from the allowed site(s) (ALLOWED_ORIGINS in wrangler.toml).
// A deterrent, not DRM: the browser has to receive the key to play the video.

const KEY_TTL = 300; // seconds a signed key link stays valid
const SEG = /^\/(seg_\d{5}|tape\/[va]_\d{5})\.tkv$/;
const enc = new TextEncoder();

async function sign(secret, exp) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(String(exp))));
  return [...mac.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function tokenOk(secret, tok) {
  const [exp, sig] = (tok || "").split(".");
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  const want = await sign(secret, Number(exp));
  if (want.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

function hexToBytes(hex) {
  return new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get("Origin") || "";
    const allowed = env.ALLOWED_ORIGINS.split(",").map((s) => s.trim());
    const ok = allowed.includes(origin);
    const cors = ok ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : { Vary: "Origin" };

    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: ok ? 204 : 403,
        headers: { ...cors, "Access-Control-Allow-Methods": "GET", "Access-Control-Max-Age": "86400" },
      });
    }
    if (req.method !== "GET") return new Response(null, { status: 405 });
    if (!ok) return new Response("Forbidden", { status: 403, headers: cors });

    if (url.pathname === "/stream.m3u8") {
      const obj = await env.ASSETS.fetch(new Request(new URL("/stream.m3u8", url)));
      if (!obj.ok) return new Response("Not found", { status: 404, headers: cors });
      const exp = Math.floor(Date.now() / 1000) + KEY_TTL;
      const text = (await obj.text()).replace(
        'URI="key"',
        `URI="${url.origin}/key?t=${exp}.${await sign(env.TOKEN_SECRET, exp)}"`,
      );
      return new Response(text, {
        headers: { ...cors, "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === "/tape/index.json") {
      const obj = await env.ASSETS.fetch(new Request(new URL("/tape/index.json", url)));
      if (!obj.ok) return new Response("Not found", { status: 404, headers: cors });
      const exp = Math.floor(Date.now() / 1000) + KEY_TTL;
      const index = await obj.json();
      index.key = `${url.origin}/key?t=${exp}.${await sign(env.TOKEN_SECRET, exp)}`;
      return new Response(JSON.stringify(index), {
        headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === "/key") {
      if (!(await tokenOk(env.TOKEN_SECRET, url.searchParams.get("t"))))
        return new Response("Forbidden", { status: 403, headers: cors });
      return new Response(hexToBytes(env.STREAM_KEY_HEX), {
        headers: { ...cors, "Content-Type": "application/octet-stream", "Cache-Control": "no-store" },
      });
    }

    if (SEG.test(url.pathname)) {
      const obj = await env.ASSETS.fetch(new Request(new URL(url.pathname, url)));
      if (!obj.ok) return new Response("Not found", { status: 404, headers: cors });
      return new Response(obj.body, {
        headers: { ...cors, "Content-Type": "application/octet-stream", "Cache-Control": "private, max-age=3600" },
      });
    }

    return new Response("Not found", { status: 404, headers: cors });
  },
};
