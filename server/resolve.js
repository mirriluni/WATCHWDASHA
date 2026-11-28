// "Paste a page link, we find the video on it." Two stages:
//   1. a fast generic pass over the page HTML (and the first few iframes it
//      embeds): <video>/<source>, og:video, JSON-LD, and any .m3u8/.mp4 URL
//      sitting in inline scripts;
//   2. yt-dlp, if its binary is available (downloaded at build time on
//      Render, `pip install yt-dlp` locally) - it knows ~1800 sites.
// Streams found this way are then played in OUR player, which is what makes
// them syncable. Many hosts lock the stream to their own site (Referer) or
// send no CORS headers, so every result also gets a signed /api/stream proxy
// URL the client falls back to.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SECRET = process.env.STREAM_SECRET || randomUUID();
if (!process.env.STREAM_SECRET) console.warn('STREAM_SECRET not set - proxied stream links will stop working after a restart.');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const PAGE_TIMEOUT_MS = 12000;
const TOTAL_BUDGET_MS = 28000;
const MAX_IFRAMES = 6;

export class ResolveError extends Error {}

const b64 = s => Buffer.from(String(s), 'utf8').toString('base64url');
const unb64 = s => Buffer.from(String(s), 'base64url').toString('utf8');
const sign = payload => createHmac('sha256', SECRET).update(payload).digest('base64url');
export function signStream(url, referer = '') {
  const u = b64(url); const r = b64(referer);
  return `/api/stream?u=${u}&r=${r}&s=${sign(`${u}.${r}`)}`;
}
function verifySignature(u, r, s) {
  if (typeof u !== 'string' || typeof r !== 'string' || typeof s !== 'string') return false;
  const expected = Buffer.from(sign(`${u}.${r}`)); const given = Buffer.from(s);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// The proxy fetches arbitrary URLs on behalf of the client - never let it be
// pointed at anything on the inside of the network it runs in.
async function isPrivateHost(hostname) {
  const check = ip => {
    if (net.isIPv4(ip)) {
      const [a, b] = ip.split('.').map(Number);
      return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
    }
    const v6 = ip.toLowerCase();
    return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80') || v6.startsWith('::ffff:');
  };
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.internal')) return true;
  if (net.isIP(hostname)) return check(hostname);
  try { const addrs = await dns.lookup(hostname, { all: true }); return addrs.length === 0 || addrs.some(a => check(a.address)); } catch { return true; }
}
async function assertPublicUrl(raw) {
  let url; try { url = new URL(raw); } catch { throw new ResolveError('Это не похоже на ссылку'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new ResolveError('Ссылка должна начинаться с http(s)://');
  if (await isPrivateHost(url.hostname)) throw new ResolveError('Этот адрес недоступен');
  return url;
}

function fetchWithTimeout(url, { headers = {}, method = 'GET', timeout = PAGE_TIMEOUT_MS, signal } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  signal?.addEventListener('abort', () => ctl.abort(), { once: true });
  return fetch(url, { method, headers: { 'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'ru,en;q=0.8', ...headers }, redirect: 'follow', signal: ctl.signal })
    .finally(() => clearTimeout(timer));
}

const STREAM_URL_RE = /(?:https?:)?\/\/[^"'\s<>()]+?\.(?:m3u8|mp4)(?:\?[^"'\s<>()]*)?/gi;
const META_RE = /<meta[^>]+(?:property|name)=["'](?:og:video(?::url|:secure_url)?|twitter:player(?::stream)?)["'][^>]+content=["']([^"']+)["']/gi;
const META_RE_REV = /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:video(?::url|:secure_url)?|twitter:player(?::stream)?)["']/gi;
const JSONLD_RE = /"(?:contentUrl|embedUrl)"\s*:\s*"([^"]+)"/gi;
const IFRAME_RE = /<iframe[^>]+src=["']([^"']+)["']/gi;
const VIDEO_SRC_RE = /<(?:video|source)[^>]+src=["']([^"']+)["']/gi;
const JS_KEY_RE = /["'](?:file|src|hls|url|stream|source)["']\s*:\s*["'](\/\/[^"']+|https?:\/\/[^"']+)["']/gi;

const unescapeText = html => html.replace(/\\\//g, '/').replace(/\\u0026/g, '&').replace(/&amp;/g, '&');
const absolutize = (candidate, base) => { try { return new URL(candidate.startsWith('//') ? `https:${candidate}` : candidate, base).href; } catch { return null; } };
const looksLikeStream = u => /\.(m3u8|mp4)(\?|$)/i.test(u);
const looksLikeNoise = u => /\.(js|css|png|jpe?g|gif|svg|webp|woff2?|ico)(\?|$)/i.test(u) || /(preview|trailer|teaser|ad[sv]?\.|doubleclick|googlesyndication|\/ads\/)/i.test(u);
const scoreCandidate = u => (/\.m3u8/i.test(u) ? 100 : 50) + (/master|index|playlist/i.test(u) ? 10 : 0) + (/1080|720/.test(u) ? 2 : 0);

function collectFromHtml(html, pageUrl) {
  const text = unescapeText(html);
  const found = new Map();
  const add = (raw, why) => { const abs = absolutize(raw.trim(), pageUrl); if (abs && !looksLikeNoise(abs) && !found.has(abs)) found.set(abs, why); };
  for (const m of text.matchAll(VIDEO_SRC_RE)) add(m[1], 'video');
  for (const m of text.matchAll(META_RE)) add(m[1], 'meta');
  for (const m of text.matchAll(META_RE_REV)) add(m[1], 'meta');
  for (const m of text.matchAll(JSONLD_RE)) add(m[1], 'jsonld');
  for (const m of text.matchAll(JS_KEY_RE)) if (looksLikeStream(m[1])) add(m[1], 'js');
  for (const m of text.matchAll(STREAM_URL_RE)) add(m[0], 'regex');
  const iframes = []; for (const m of text.matchAll(IFRAME_RE)) { const abs = absolutize(m[1], pageUrl); if (abs && /^https?:/.test(abs) && !/about:blank/.test(abs)) iframes.push(abs); }
  return { candidates: [...found.keys()], iframes };
}

// A candidate only counts if the host actually serves media for it. Tried
// without Referer first (direct playback possible) and with it second (proxy
// needed) - that difference is what tells the client which to try first.
async function probeStream(url, referer, signal) {
  const attempt = async withReferer => {
    const headers = { Range: 'bytes=0-2047' };
    if (withReferer && referer) { headers.Referer = referer; try { headers.Origin = new URL(referer).origin; } catch { /* ignore */ } }
    try {
      const res = await fetchWithTimeout(url, { headers, timeout: 8000, signal });
      const type = (res.headers.get('content-type') || '').toLowerCase();
      const ok = res.ok || res.status === 206;
      if (!ok) return { ok: false, status: res.status };
      let isM3u8 = /mpegurl/.test(type) || /\.m3u8(\?|$)/i.test(url) || /\.m3u8(\?|$)/i.test(res.url);
      if (!isM3u8 && !/^video\//.test(type) && !/octet-stream|mp4/.test(type)) {
        const head = (await res.text()).slice(0, 200);
        if (head.startsWith('#EXTM3U')) isM3u8 = true; else return { ok: false, status: res.status, type };
      } else { try { res.body?.cancel(); } catch { /* ignore */ } }
      return { ok: true, status: res.status, provider: isM3u8 ? 'hls' : 'direct', finalUrl: res.url || url };
    } catch (error) { return { ok: false, error: error?.name || 'error' }; }
  };
  const direct = await attempt(false);
  if (direct.ok) return { ...direct, needsProxy: false };
  if (!referer) return direct;
  const viaReferer = await attempt(true);
  return viaReferer.ok ? { ...viaReferer, needsProxy: true } : viaReferer;
}

async function genericExtract(pageUrl, signal, depth = 0, seen = new Set(), budget = { iframes: 0 }) {
  if (depth > 2 || seen.has(pageUrl)) return null;
  seen.add(pageUrl);
  let html;
  try {
    const res = await fetchWithTimeout(pageUrl, { headers: depth ? { Referer: [...seen][0] } : {}, signal });
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (/mpegurl|^video\//.test(type)) return { url: res.url || pageUrl, referer: '', provider: /mpegurl/.test(type) ? 'hls' : 'direct', title: '' };
    html = await res.text();
  } catch { return null; }
  const { candidates, iframes } = collectFromHtml(html, pageUrl);
  const title = html.match(/<title[^>]*>([^<]{1,120})/i)?.[1]?.trim() || '';
  for (const url of candidates.filter(looksLikeStream).sort((a, b) => scoreCandidate(b) - scoreCandidate(a)).slice(0, 6)) {
    const probe = await probeStream(url, pageUrl, signal);
    if (probe.ok) return { url: probe.finalUrl, referer: pageUrl, provider: probe.provider, needsProxy: probe.needsProxy, title };
  }
  for (const url of candidates.filter(u => !looksLikeStream(u)).slice(0, 3)) {
    const probe = await probeStream(url, pageUrl, signal);
    if (probe.ok) return { url: probe.finalUrl, referer: pageUrl, provider: probe.provider, needsProxy: probe.needsProxy, title };
  }
  for (const src of iframes) {
    if (budget.iframes++ >= MAX_IFRAMES || signal?.aborted) break;
    const inner = await genericExtract(src, signal, depth + 1, seen, budget);
    if (inner) return { ...inner, title: inner.title || title };
  }
  return null;
}

function ytdlpBinary() {
  const candidates = [process.env.YTDLP_PATH, path.join(__dirname, '../bin/yt-dlp'), path.join(__dirname, '../bin/yt-dlp.exe')].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  return 'yt-dlp';
}
function ytdlpExtract(pageUrl, signal) {
  return new Promise(resolve => {
    // One URL our <video> can play on its own: a combined (audio+video) HLS
    // or progressive format. Split video+audio pairs (YouTube-style) can't
    // be fed to a single <video>, so they're only a last resort via HLS.
    const args = ['-J', '--no-warnings', '--no-playlist', '--no-check-certificates', '--socket-timeout', '10', '-f', 'b[protocol^=m3u8]/b[ext=mp4]/b/bv*[protocol^=m3u8]', '--user-agent', UA, pageUrl];
    let child;
    try { child = spawn(ytdlpBinary(), args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return resolve(null); }
    let out = ''; let err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 25000);
    signal?.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const info = JSON.parse(out);
        const url = info.url || info.requested_formats?.[0]?.url;
        if (!url) return resolve(null);
        const headers = info.http_headers || info.requested_formats?.[0]?.http_headers || {};
        const isHls = /^m3u8/.test(info.protocol || '') || /\.m3u8(\?|$)/i.test(url);
        resolve({ url, referer: headers.Referer || headers.referer || pageUrl, provider: isHls ? 'hls' : 'direct', needsProxy: true, title: info.title || '', viaYtDlp: true });
      } catch { if (err) console.warn('yt-dlp:', err.split('\n').find(l => /ERROR/.test(l)) || err.slice(0, 200)); resolve(null); }
    });
  });
}

export async function resolveStream(pageUrl) {
  const url = await assertPublicUrl(pageUrl);
  const ctl = new AbortController();
  const budget = setTimeout(() => ctl.abort(), TOTAL_BUDGET_MS);
  try {
    let found = await genericExtract(url.href, ctl.signal);
    if (!found && !ctl.signal.aborted) found = await ytdlpExtract(url.href, ctl.signal);
    if (!found) throw new ResolveError('Не нашли видео на этой странице. Если это онлайн-кинотеатр с защищённым плеером — вставьте прямую ссылку на поток (.m3u8 или .mp4): её видно в DevTools → Network → фильтр «m3u8».');
    await assertPublicUrl(found.url);
    return {
      provider: found.provider, type: 'html5', url: found.url, originalUrl: url.href, title: found.title || '',
      referer: found.referer || '', needsProxy: !!found.needsProxy,
      proxyUrl: signStream(found.url, found.referer || ''),
    };
  } finally { clearTimeout(budget); }
}

// Direct .m3u8/.mp4 links pasted by hand still get a proxy fallback (no
// Referer to spoof, but it fixes missing CORS headers for hls.js).
export function withProxy(video) {
  if (!video?.url || !['hls', 'direct'].includes(video.provider)) return video;
  return { ...video, proxyUrl: video.proxyUrl || signStream(video.url, video.referer || '') };
}

const HOP_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];
export async function streamHandler(req, res) {
  const { u, r, s } = req.query;
  if (!verifySignature(u, r, s)) return res.status(403).end('bad signature');
  const url = unb64(u); const referer = unb64(r);
  let target; try { target = await assertPublicUrl(url); } catch { return res.status(400).end('bad url'); }
  const headers = {};
  if (referer) { headers.Referer = referer; try { headers.Origin = new URL(referer).origin; } catch { /* ignore */ } }
  if (req.headers.range) headers.Range = req.headers.range;
  const ctl = new AbortController();
  req.on('close', () => ctl.abort());
  let upstream;
  try { upstream = await fetchWithTimeout(target.href, { headers, timeout: 20000, signal: ctl.signal }); }
  catch (error) { if (!res.headersSent) res.status(502).end('upstream failed'); return; }
  const type = (upstream.headers.get('content-type') || '').toLowerCase();
  const finalUrl = upstream.url || target.href;
  const isM3u8 = /mpegurl/.test(type) || /\.m3u8(\?|$)/i.test(finalUrl);
  res.set('Access-Control-Allow-Origin', '*');
  if (isM3u8 && upstream.ok) {
    // Every URI inside the playlist (segments, nested playlists, keys, init
    // maps) has to come back through here too, or the browser would hit the
    // origin host directly and run into the same Referer/CORS wall.
    const text = await upstream.text();
    const rewritten = text.split('\n').map(line => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${signStream(absolutize(uri, finalUrl) || uri, referer)}"`);
      return signStream(absolutize(t, finalUrl) || t, referer);
    }).join('\n');
    res.set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
    return res.status(200).send(rewritten);
  }
  res.status(upstream.status);
  for (const h of HOP_HEADERS) { const v = upstream.headers.get(h); if (v) res.set(h, v); }
  if (!upstream.body) return res.end();
  const body = Readable.fromWeb(upstream.body);
  body.on('error', () => { if (!res.headersSent) res.status(502); res.end(); });
  body.pipe(res);
}
