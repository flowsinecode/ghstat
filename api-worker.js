/* gh//stat worker: serves the static site and the public read-only JSON API.
   API: GET /api/score/{login} -> score and grade from official GitHub REST API data.
   GitHub rules: no key, one request at a time, stop at the rate limit, cache results. */
import './score.js';

var GH = 'https://api.github.com';
var LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
var MAX_REPO_PAGES = 4;
var CACHE_TTL_SECONDS = 300;
var CLIENT_LIMIT = 10;
var CLIENT_WINDOW_MS = 60 * 1000;
var SITE_LIMIT = 120; // page + asset requests per IP per minute: stops simple flood scripts
var SITE_BUCKET = 'site';
var API_BUCKET = 'api';
var CACHE_ORIGIN = 'https://ghstat.freebuff.site';
var SCORE_NOTE = 'Score uses followers, stars, public repos, and languages from the official GitHub REST API. Contributions are not included, so the score can differ from the score on the ghstat website.';

var API_INDEX = {
  name: 'gh//stat API',
  endpoints: {
    score: {
      method: 'GET',
      path: '/api/score/{login}',
      example: '/api/score/torvalds',
      queryExample: '/api/score?login=torvalds'
    }
  },
  docs: 'https://ghstat.freebuff.site/api/docs',
  result: 'Returns the score (0 to 100) and grade for a GitHub user or organization.',
  source: 'Official GitHub REST API. No contribution chart.',
  caching: 'Each result is cached for 5 minutes.',
  limits: 'Each IP gets up to 10 API requests per minute, and up to 120 site page requests per minute. GitHub allows 60 requests per hour without a key, or 5,000 per hour with a server token. When a limit is used up, the API returns 429 and a Retry-After header.'
};

var memCache = new Map();
var clientHits = new Map(); // best-effort limit per IP, per worker isolate

/* ---------- Discord alerts for critical events (secret DISCORD_WEBHOOK) ---------- */

var alertLast = new Map();
var blockEvents = [];
var BLOCK_WINDOW_MS = 60 * 1000;
var BLOCK_ALERT_COUNT = 25;
var BLOCK_ALERT_IPS = 5;
var BLOCK_ALERT_COOLDOWN_MS = 10 * 60 * 1000;
var ALERT_COOLDOWN_MS = 5 * 60 * 1000;
var GITHUB_ALERT_COOLDOWN_MS = 15 * 60 * 1000;
var ALERT_COLOR_RED = 15158332;
var ALERT_COLOR_ORANGE = 15105570;

function clip(value, max) {
  var s = String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').replace(/`/g, "'").replace(/@/g, 'at').trim();
  if (s.length > max) s = s.slice(0, max - 1) + '…';
  return s || '-';
}

function maskIp(ip) {
  if (!ip) return 'unknown';
  if (ip.indexOf(':') !== -1) {
    var groups = ip.split(':');
    return groups.slice(0, 4).join(':') + ':…';
  }
  var parts = ip.split('.');
  if (parts.length === 4) return parts[0] + '.' + parts[1] + '.' + parts[2] + '.x';
  return ip;
}

// Sends one embed to the Discord webhook. Best effort: failures never change the response.
// A cooldown per alert key stops a flood of messages from a flood of requests.
function sendAlert(env, ctx, key, cooldownMs, alert) {
  if (!env || typeof env.DISCORD_WEBHOOK !== 'string' || !env.DISCORD_WEBHOOK) return;
  var now = Date.now();
  var last = alertLast.get(key) || 0;
  if (now - last < cooldownMs) return;
  alertLast.set(key, now);
  if (alertLast.size > 300) {
    alertLast.forEach(function (t, k) {
      if (now - t > 24 * 60 * 60 * 1000) alertLast.delete(k);
    });
  }
  var payload = {
    username: 'gh//stat alerts',
    allowed_mentions: { parse: [] },
    embeds: [{
      title: clip(alert.title, 200),
      description: clip(alert.description || '', 800),
      color: alert.color || ALERT_COLOR_RED,
      fields: alert.fields || [],
      timestamp: new Date(now).toISOString(),
      footer: { text: 'gh//stat · ghstat.freebuff.site' }
    }]
  };
  var p = fetch(env.DISCORD_WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'ghstat-alerts' },
    body: JSON.stringify(payload)
  }).then(function (r) { return r.text(); }).catch(function () {});
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(p);
    return;
  }
  return p;
}

// Called on every 429 from our own limits. A single block is one noisy visitor.
// Many blocks from many IPs in one minute is a flood, and sends a DDoS alert.
function noteBlocked(env, ctx, bucket, ip, path) {
  var now = Date.now();
  blockEvents.push({ t: now, ip: ip || 'unknown' });
  while (blockEvents.length && now - blockEvents[0].t > BLOCK_WINDOW_MS) blockEvents.shift();
  if (blockEvents.length > 2000) blockEvents.splice(0, blockEvents.length - 2000);
  var count = blockEvents.length;
  var ips = new Set();
  for (var i = 0; i < count; i++) ips.add(blockEvents[i].ip);

  if (count >= BLOCK_ALERT_COUNT && ips.size >= BLOCK_ALERT_IPS) {
    var sample = [];
    for (var j = 0; j < count && sample.length < 5; j++) {
      var masked = maskIp(blockEvents[j].ip);
      if (sample.indexOf(masked) === -1) sample.push(masked);
    }
    sendAlert(env, ctx, 'flood', ALERT_COOLDOWN_MS, {
      title: 'Possible DDoS or traffic flood detected',
      description: count + ' requests were blocked by rate limits in the last 60 seconds, from ' + ips.size + ' IP addresses. Rate limits are holding. Check Cloudflare if this continues.',
      color: ALERT_COLOR_RED,
      fields: [
        { name: 'Blocked requests (60s)', value: String(count), inline: true },
        { name: 'IP addresses (60s)', value: String(ips.size), inline: true },
        { name: 'Sample IPs (masked)', value: sample.join(', ') || 'unknown', inline: false }
      ]
    });
    return;
  }

  sendAlert(env, ctx, 'blocked', BLOCK_ALERT_COOLDOWN_MS, {
    title: 'Request blocked by rate limit',
    description: 'One IP address hit a rate limit. One blocked visitor is normal. A burst of these means a script or a flood.',
    color: ALERT_COLOR_ORANGE,
    fields: [
      { name: 'IP (masked)', value: maskIp(ip), inline: true },
      { name: 'Route', value: bucket === API_BUCKET ? 'API' : 'Site', inline: true },
      { name: 'Path', value: clip(path || '/', 200), inline: false }
    ]
  });
}

function suspiciousReason(request, url) {
  var p = url.pathname;
  var low = p.toLowerCase();
  if (p.length > 300) return 'Very long path';
  if (low.indexOf('..') !== -1 || low.indexOf('%2e%2e') !== -1 || low.indexOf('\\') !== -1 || low.indexOf('%5c') !== -1 || low.indexOf('%00') !== -1) {
    return 'Path traversal pattern';
  }
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS' && request.method !== 'POST') {
    return 'Unusual method ' + request.method;
  }
  var isApi = p === '/api' || p.startsWith('/api/');
  if (request.method === 'POST' && !isApi) return 'POST to a static page';
  return '';
}

function noteSuspicious(env, ctx, request, url, reason) {
  sendAlert(env, ctx, 'suspicious', ALERT_COOLDOWN_MS, {
    title: 'Suspicious request detected',
    description: 'A request matched a suspicious pattern: ' + reason + '. No private data was returned.',
    color: ALERT_COLOR_ORANGE,
    fields: [
      { name: 'Method', value: clip(request.method, 20), inline: true },
      { name: 'IP (masked)', value: maskIp(request.headers.get('cf-connecting-ip')), inline: true },
      { name: 'Path', value: clip(url.pathname + (url.search || ''), 300), inline: false },
      { name: 'User agent', value: clip(request.headers.get('user-agent') || 'unknown', 200), inline: false }
    ]
  });
}

function ApiError(status, code, message, extra, headers) {
  this.name = 'ApiError';
  this.status = status;
  this.code = code;
  this.message = message;
  this.extra = extra || {};
  this.headers = headers || {};
}
ApiError.prototype = Object.create(Error.prototype);
ApiError.prototype.constructor = ApiError;

function intOrNull(value) {
  if (value == null || value === '') return null;
  var n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function respond(request, body, status, headers) {
  var h = new Headers(headers || {});
  if (!h.has('Content-Type')) h.set('Content-Type', 'application/json; charset=utf-8');
  if (!h.has('Access-Control-Allow-Origin')) h.set('Access-Control-Allow-Origin', '*');
  h.set('X-Content-Type-Options', 'nosniff');
  var payload = request.method === 'HEAD' ? null : body;
  return new Response(payload, { status: status, headers: h });
}

function errorResponse(request, status, code, message, extra, headers) {
  var err = { code: code, message: message };
  for (var k in (extra || {})) err[k] = extra[k];
  return respond(request, JSON.stringify({ error: err }), status, headers);
}

/* ---------- per-visitor limits (protect the shared GitHub quota and stop simple floods) ---------- */

function clientLimit(ip, bucket, limit) {
  if (!ip) return 0;
  var now = Date.now();
  var key = bucket + ':' + ip;
  var list = clientHits.get(key);
  if (!list) {
    list = [];
    clientHits.set(key, list);
  }
  while (list.length && now - list[0] > CLIENT_WINDOW_MS) list.shift();
  if (list.length >= limit) {
    return Math.max(1, Math.ceil((list[0] + CLIENT_WINDOW_MS - now) / 1000));
  }
  list.push(now);
  if (clientHits.size > 5000) {
    clientHits.forEach(function (v, k) {
      if (!v.length || now - v[v.length - 1] > CLIENT_WINDOW_MS) clientHits.delete(k);
    });
  }
  // Keep the map small if many new IPs arrive at once (a flood of spoofed or real addresses).
  if (clientHits.size > 20000) {
    var drop = clientHits.size - 20000;
    var it = clientHits.keys();
    while (drop-- > 0) {
      var oldest = it.next();
      if (oldest.done) break;
      clientHits.delete(oldest.value);
    }
  }
  return 0;
}

/* ---------- GitHub REST API (official, unauthenticated) ---------- */

function quotaHeaders(headers, state) {
  var q = state.quota;
  if (q.limit != null) headers['X-GitHub-RateLimit-Limit'] = String(q.limit);
  if (q.remaining != null) headers['X-GitHub-RateLimit-Remaining'] = String(q.remaining);
  if (q.reset != null) headers['X-GitHub-RateLimit-Reset'] = String(q.reset);
  return headers;
}

function rateLimitError(state, retryAfterSeconds) {
  var q = state.quota;
  var now = Math.floor(Date.now() / 1000);
  var wait = retryAfterSeconds;
  if (wait == null && q.reset != null) wait = q.reset - now;
  if (wait == null) wait = 60;
  wait = Math.max(1, Math.round(wait));

  var headers = { 'Retry-After': String(wait) };
  var extra = { retryAfterSeconds: wait };
  if (q.limit != null) extra.limit = q.limit;
  if (q.remaining != null) extra.remaining = q.remaining;
  if (q.reset != null) {
    headers['X-GitHub-RateLimit-Reset'] = String(q.reset);
    extra.reset = new Date(q.reset * 1000).toISOString();
  }
  quotaHeaders(headers, state);
  return new ApiError(429, 'rate_limited',
    'GitHub is limiting requests from ghstat now. Wait for the retry time, then try again.', extra, headers);
}

function ghGet(path, state, token) {
  var q = state.quota;
  if (q.remaining === 0) return Promise.reject(rateLimitError(state));

  var headers = {
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ghstat-api (+https://ghstat.freebuff.site/api)'
  };
  // Optional server token (secret GITHUB_TOKEN). It stays in the worker and raises
  // GitHub's limit from 60 to 5,000 requests per hour. We never share or rotate it to bypass limits.
  if (token) headers['Authorization'] = 'Bearer ' + token;

  return fetch(GH + path, { headers: headers }).then(function (res) {
    var h = res.headers;
    var limit = intOrNull(h.get('x-ratelimit-limit'));
    var remaining = intOrNull(h.get('x-ratelimit-remaining'));
    var reset = intOrNull(h.get('x-ratelimit-reset'));
    var retryAfter = intOrNull(h.get('retry-after'));
    if (limit != null) q.limit = limit;
    if (remaining != null) q.remaining = remaining;
    if (reset != null) q.reset = reset;

    if (res.ok) return res;

    if (res.status === 404) {
      return res.json().catch(function () { return null; }).then(function () {
        throw new ApiError(404, 'not_found', 'Not found.');
      });
    }

    if (res.status === 401) {
      return res.json().catch(function () { return null; }).then(function () {
        throw new ApiError(502, 'github_auth', 'GitHub refused the server token. Check the GITHUB_TOKEN secret.');
      });
    }

    if (res.status === 403 || res.status === 429) {
      return res.json().catch(function () { return null; }).then(function (body) {
        var apiMsg = body && typeof body.message === 'string' ? body.message : '';
        var limited = remaining === 0 || retryAfter != null || /rate limit/i.test(apiMsg);
        if (limited) {
          var wait = retryAfter;
          if (wait == null && remaining !== 0) wait = 60; // GitHub secondary limit: wait at least one minute.
          throw rateLimitError(state, wait);
        }
        throw new ApiError(502, 'github_error', 'GitHub refused the request. Try again in a moment.');
      });
    }

    throw new ApiError(502, 'github_error', 'GitHub answered with status ' + res.status + '. Try again in a moment.');
  }, function () {
    throw new ApiError(502, 'github_unreachable', 'The API could not reach GitHub. Try again in a moment.');
  });
}

/* ---------- score by the same benchmark as the site ---------- */

function computeScore(login, state, token) {
  var enc = encodeURIComponent(login);

  return ghGet('/users/' + enc, state, token).then(function (res) {
    return res.json().then(function (profile) {
      if (!profile || typeof profile.login !== 'string' || typeof profile.type !== 'string') {
        throw new ApiError(502, 'github_error', 'GitHub sent an unexpected answer. Try again in a moment.');
      }
      return profile;
    });
  }).then(function (profile) {
    var repos = [];
    var truncated = false;

    // One page at a time, with no parallel calls. Stop when GitHub says the quota is gone.
    function nextPage(page) {
      if (state.quota.remaining === 0) {
        if (page === 1) throw rateLimitError(state);
        truncated = true;
        return Promise.resolve();
      }
      var path = '/users/' + enc + '/repos?per_page=100&type=owner&page=' + page;
      return ghGet(path, state, token).then(function (res) {
        return res.json().catch(function () { return null; }).then(function (batch) {
          if (!Array.isArray(batch)) {
            throw new ApiError(502, 'github_error', 'GitHub sent an unexpected answer. Try again in a moment.');
          }
          for (var i = 0; i < batch.length; i++) {
            if (batch[i] && typeof batch[i] === 'object') repos.push(batch[i]);
          }
          var hasNext = /rel="next"/.test(res.headers.get('link') || '');
          if (!hasNext) return;
          if (page >= MAX_REPO_PAGES) {
            truncated = true;
            return;
          }
          return nextPage(page + 1);
        });
      });
    }

    return nextPage(1).then(function () {
      var totalStars = 0;
      var i;
      for (i = 0; i < repos.length; i++) totalStars += Number(repos[i].stargazers_count) || 0;

      var own = repos.filter(function (r) { return !r.fork && !r.private; });
      var basis = own.length ? own : repos;
      var langs = new Set();
      for (i = 0; i < basis.length; i++) {
        if (basis[i].language) langs.add(basis[i].language);
      }

      var bench = globalThis.GhBench.compute({
        type: profile.type,
        followers: Number(profile.followers) || 0,
        totalStars: totalStars,
        contributions: null,
        activeDays: null,
        publicRepos: Number(profile.public_repos) || 0,
        languages: langs.size
      });

      var factors = bench.factors.filter(function (f) { return f.available; }).map(function (f) {
        return {
          key: f.key,
          points: round1(f.points),
          weight: round1((f.weight / bench.totalWeight) * 100)
        };
      });

      return {
        login: profile.login,
        type: profile.type,
        score: bench.score,
        grade: bench.grade,
        title: bench.title,
        factors: factors,
        repos: { analyzed: repos.length, truncated: truncated, stars: totalStars, languages: langs.size },
        source: 'GitHub REST API',
        note: SCORE_NOTE
      };
    });
  });
}

/* ---------- cache (Cache API + a small in-memory map) ---------- */

function cacheKey(login) {
  return CACHE_ORIGIN + '/api/score/' + login.toLowerCase();
}

function memPut(key, entry) {
  memCache.delete(key);
  memCache.set(key, entry);
  if (memCache.size > 500) {
    var first = memCache.keys().next().value;
    if (first !== undefined) memCache.delete(first);
  }
}

function cacheGet(key) {
  var now = Date.now();
  var hit = memCache.get(key);
  if (hit) {
    if (hit.expires > now) {
      memCache.delete(key);
      memCache.set(key, hit);
      return Promise.resolve(hit);
    }
    memCache.delete(key);
  }
  if (typeof caches !== 'undefined' && caches.default) {
    return caches.default.match(key).then(function (res) {
      if (!res) return null;
      return res.text().then(function (body) {
        var entry = { expires: now + CACHE_TTL_SECONDS * 1000, status: res.status, body: body };
        memPut(key, entry);
        return entry;
      });
    }).catch(function () { return null; });
  }
  return Promise.resolve(null);
}

function cacheSet(key, status, body) {
  memPut(key, { expires: Date.now() + CACHE_TTL_SECONDS * 1000, status: status, body: body });
  if (typeof caches !== 'undefined' && caches.default) {
    return caches.default.put(key, new Response(body, {
      status: status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=' + CACHE_TTL_SECONDS
      }
    })).catch(function () {});
  }
  return Promise.resolve();
}

function cacheControlFor(entry) {
  var left = Math.max(1, Math.round((entry.expires - Date.now()) / 1000));
  return entry.status === 200 ? 'public, max-age=' + Math.min(CACHE_TTL_SECONDS, left) : 'public, max-age=60';
}

/* ---------- request handler ---------- */

function handleApi(request, url, path, env, ctx) {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Accept, Content-Type',
        'Access-Control-Max-Age': '86400',
        'Allow': 'GET, HEAD, OPTIONS'
      }
    });
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return errorResponse(request, 405, 'method_not_allowed', 'Use GET.', null,
      { 'Allow': 'GET, HEAD, OPTIONS', 'Cache-Control': 'no-store' });
  }

  if (path === '/api' || path === '/api/') {
    return respond(request, JSON.stringify(API_INDEX), 200, { 'Cache-Control': 'public, max-age=3600' });
  }

  if (path === '/api/docs' || path === '/api/docs/') {
    var docsUrl = new URL('/api-docs.html', url.origin);
    return env.ASSETS.fetch(new Request(docsUrl.toString(), { method: request.method }));
  }

  var rawLogin;
  if (path === '/api/score' || path === '/api/score/') {
    rawLogin = url.searchParams.get('login') || '';
  } else if (path.startsWith('/api/score/')) {
    var seg = path.slice('/api/score/'.length);
    if (seg.charAt(seg.length - 1) === '/') seg = seg.slice(0, -1);
    try {
      rawLogin = decodeURIComponent(seg);
    } catch (e) {
      rawLogin = '';
    }
  } else {
    return errorResponse(request, 404, 'not_found', 'Unknown API route. Use GET /api/score/{login}, or read the docs at /api/docs.', null,
      { 'Cache-Control': 'no-store' });
  }

  var login = String(rawLogin).trim();
  if (!login) {
    return errorResponse(request, 400, 'invalid_login', 'Give a GitHub login: /api/score/{login}.', null,
      { 'Cache-Control': 'no-store' });
  }
  if (!LOGIN_RE.test(login)) {
    return errorResponse(request, 400, 'invalid_login', 'That is not a valid GitHub login. Use letters, numbers, and hyphens.', null,
      { 'Cache-Control': 'no-store' });
  }

  var wait = clientLimit(request.headers.get('cf-connecting-ip'), API_BUCKET, CLIENT_LIMIT);
  if (wait > 0) {
    noteBlocked(env, ctx, API_BUCKET, request.headers.get('cf-connecting-ip'), path);
    return errorResponse(request, 429, 'rate_limited', 'Too many API requests from this IP. Slow down and try again shortly.',
      { retryAfterSeconds: wait }, { 'Retry-After': String(wait), 'Cache-Control': 'no-store' });
  }

  var key = cacheKey(login);
  return cacheGet(key).then(function (cached) {
    if (cached) {
      return respond(request, cached.body, cached.status, {
        'X-Ghstat-Cache': 'HIT',
        'Cache-Control': cacheControlFor(cached)
      });
    }

    var state = { quota: {} };
    var token = env && typeof env.GITHUB_TOKEN === 'string' ? env.GITHUB_TOKEN.trim() : '';
    return computeScore(login, state, token).then(function (payload) {
      var body = JSON.stringify(payload);
      return cacheSet(key, 200, body).then(function () {
        var q = state.quota;
        if (q.limit != null && q.remaining != null && q.remaining <= Math.max(5, Math.floor(q.limit * 0.02))) {
          sendAlert(env, ctx, 'github_quota:' + q.reset, 30 * 60 * 1000, {
            title: 'GitHub API quota is low',
            description: 'The server token is close to the GitHub hourly limit. The API keeps working until the limit hits zero, then new scores fail until the reset. Cached scores still work.',
            color: ALERT_COLOR_ORANGE,
            fields: [
              { name: 'Remaining', value: String(q.remaining), inline: true },
              { name: 'Limit', value: String(q.limit), inline: true },
              { name: 'Resets at', value: q.reset != null ? new Date(q.reset * 1000).toISOString() : 'unknown', inline: false }
            ]
          });
        }
        var headers = { 'X-Ghstat-Cache': 'MISS', 'Cache-Control': 'public, max-age=' + CACHE_TTL_SECONDS };
        quotaHeaders(headers, state);
        return respond(request, body, 200, headers);
      });
    }, function (err) {
      if (err instanceof ApiError) {
        if (err.status === 404) {
          var notFound = JSON.stringify({
            error: { code: 'not_found', message: 'GitHub has no user or organization named "' + login + '".' }
          });
          return cacheSet(key, 404, notFound).then(function () {
            return respond(request, notFound, 404, { 'X-Ghstat-Cache': 'MISS', 'Cache-Control': 'public, max-age=60' });
          });
        }
        if (err.code === 'rate_limited') {
          sendAlert(env, ctx, 'github_rate_limited', GITHUB_ALERT_COOLDOWN_MS, {
            title: 'GitHub rate limit reached',
            description: 'The API hit a GitHub rate limit. Cached scores still work. New or expired profiles fail until the limit resets.',
            color: ALERT_COLOR_RED,
            fields: [
              { name: 'Retry after', value: String(err.extra.retryAfterSeconds != null ? err.extra.retryAfterSeconds : '?') + ' s', inline: true },
              { name: 'GitHub remaining', value: String(err.extra.remaining != null ? err.extra.remaining : 'unknown'), inline: true },
              { name: 'Resets at', value: err.extra.reset || 'unknown', inline: false }
            ]
          });
        } else if (err.code === 'github_auth') {
          sendAlert(env, ctx, 'github_auth', GITHUB_ALERT_COOLDOWN_MS, {
            title: 'GitHub refused the server token',
            description: 'GitHub answered 401 to the GITHUB_TOKEN secret. Check or replace the token in Website → Secrets. Cached scores still work.',
            color: ALERT_COLOR_RED,
            fields: [ { name: 'Code', value: err.code, inline: true } ]
          });
        } else if (err.code === 'github_error' || err.code === 'github_unreachable') {
          sendAlert(env, ctx, 'github_error', GITHUB_ALERT_COOLDOWN_MS, {
            title: 'GitHub request failed',
            description: err.message,
            color: ALERT_COLOR_ORANGE,
            fields: [ { name: 'Code', value: err.code, inline: true } ]
          });
        }
        var headers = { 'Cache-Control': 'no-store', 'X-Ghstat-Cache': 'MISS' };
        quotaHeaders(headers, state);
        return errorResponse(request, err.status, err.code, err.message, err.extra, Object.assign(headers, err.headers));
      }
      sendAlert(env, ctx, 'worker_error', ALERT_COOLDOWN_MS, {
        title: 'Worker error',
        description: 'An unexpected error happened while computing a score. The visitor got a 500 error. Check the worker.',
        color: ALERT_COLOR_RED,
        fields: [ { name: 'Login', value: clip(login, 60), inline: true } ]
      });
      return errorResponse(request, 500, 'server_error', 'Something went wrong. Try again in a moment.', null,
        { 'Cache-Control': 'no-store' });
    });
  });
}

export default {
  fetch: function (request, env, ctx) {
    var url = new URL(request.url);
    var path = url.pathname;
    var suspicious = suspiciousReason(request, url);
    if (suspicious) noteSuspicious(env, ctx, request, url, suspicious);
    if (path === '/api' || path.startsWith('/api/')) {
      return handleApi(request, url, path, env, ctx);
    }
    // Flood guard for the site pages and files. One normal page view needs about 4 to 6 files.
    var ip = request.headers.get('cf-connecting-ip');
    var siteWait = clientLimit(ip, SITE_BUCKET, SITE_LIMIT);
    if (siteWait > 0) {
      noteBlocked(env, ctx, SITE_BUCKET, ip, path);
      return new Response('Too many requests from this IP. Slow down and try again shortly.\n', {
        status: 429,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Retry-After': String(siteWait),
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
          'X-Content-Type-Options': 'nosniff'
        }
      });
    }
    return env.ASSETS.fetch(request);
  }
};
