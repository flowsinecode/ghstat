/* gh//stat — GitHub profile analyzer. No keys, no build step. */
(function () {
  'use strict';

  var GH = 'https://api.github.com';
  var CONTRIB = 'https://github-contributions-api.jogruber.de';
  var MAX_REPO_PAGES = 4;
  var CACHE_TTL = 5 * 60 * 1000;
  var LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var PALETTE = ['#3dffa2', '#67e8f9', '#ffc857', '#ff9f5a', '#ff7ad9', '#a99bff'];
  var LANG_COLORS = {
    JavaScript: '#f1e05a', TypeScript: '#4f8ff7', Python: '#4b8bbe', C: '#9aa5ad', 'C++': '#f34b7d',
    'C#': '#3fbf6f', Go: '#00add8', Rust: '#f0a273', Java: '#d98a3f', Kotlin: '#b18cff', Swift: '#f05138',
    Ruby: '#e0566f', PHP: '#8a7fd6', Shell: '#89e051', HTML: '#e34c26', CSS: '#9a7fe0', SCSS: '#cf649a',
    Vue: '#41b883', Svelte: '#ff5a3c', Dart: '#2bb7c9', Elixir: '#b07bc9', Haskell: '#8f7fe0', Lua: '#5b8cff',
    Scala: '#e05666', Zig: '#ec915c', Nix: '#7e7eff', Dockerfile: '#5fb3d9', Makefile: '#7d968c',
    'Jupyter Notebook': '#f08a3c', Astro: '#ff7a3c', 'Objective-C': '#6b8fe0', Perl: '#3fb6d9', R: '#5b8cff',
    Clojure: '#6fcf6f', 'Emacs Lisp': '#b07bc9', PowerShell: '#5b9bd5', TeX: '#7fb069', Solidity: '#b58b62',
    'Vim Script': '#5fd35f', OCaml: '#f0a030', Julia: '#d67fd6'
  };

  var DATE_FMT = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  var DAY_FMT = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

  var BTN_IDLE = 'bench<span class="btn-key">↵</span>';
  var BTN_BUSY = 'reading<span class="btn-key">…</span>';

  var els = {
    form: document.getElementById('searchForm'),
    input: document.getElementById('q'),
    btn: document.getElementById('benchBtn'),
    status: document.getElementById('status'),
    notice: document.getElementById('notice'),
    result: document.getElementById('result'),
    log: document.getElementById('log'),
    logLines: document.getElementById('logLines'),
    logSummary: document.getElementById('logSummary'),
    quota: document.getElementById('quota'),
    quotaFill: document.getElementById('quotaFill'),
    quotaText: document.getElementById('quotaText'),
    quotaReset: document.getElementById('quotaReset'),
    chips: document.getElementById('chips'),
    tip: document.getElementById('heatTip'),
    year: document.getElementById('year')
  };

  var cache = new Map();
  var controller = null;
  var quota = { limit: 60, remaining: null, reset: null };
  var resetTimer = null;
  var runReqs = 0;
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- small helpers ---------- */

  function AppError(kind, message) {
    this.name = 'AppError';
    this.kind = kind;
    this.message = message;
  }
  AppError.prototype = Object.create(Error.prototype);
  AppError.prototype.constructor = AppError;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmtInt(n) { return Math.round(Number(n) || 0).toLocaleString('en-US'); }

  function fmtCompact(n) {
    n = Number(n) || 0;
    if (n < 1000) return String(Math.round(n));
    if (n < 1e6) return trimZero((n / 1e3).toFixed(n < 1e4 ? 1 : 0)) + 'k';
    if (n < 1e9) return trimZero((n / 1e6).toFixed(1)) + 'M';
    return trimZero((n / 1e9).toFixed(1)) + 'B';
  }
  function trimZero(s) { return s.replace(/\.0$/, ''); }

  function fmtDate(iso) {
    var d = new Date(iso);
    return isNaN(d.getTime()) ? '—' : DATE_FMT.format(d);
  }
  function fmtDay(dateStr) {
    var d = new Date(dateStr + 'T00:00:00Z');
    return isNaN(d.getTime()) ? dateStr : DAY_FMT.format(d);
  }
  function ageString(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    var ms = Date.now() - d.getTime();
    var years = ms / (365.25 * 24 * 3600 * 1000);
    if (years >= 1) { var y = Math.floor(years); return y + (y === 1 ? ' yr' : ' yrs'); }
    var months = Math.max(1, Math.floor(ms / (30.44 * 24 * 3600 * 1000)));
    return months + ' mo';
  }
  function timeAgo(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    var s = Math.max(1, Math.floor((Date.now() - d.getTime()) / 1000));
    if (s < 60) return 'just now';
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm ago';
    var h = Math.floor(m / 60);
    if (h < 24) return h + 'h ago';
    var days = Math.floor(h / 24);
    if (days < 30) return days + 'd ago';
    var mo = Math.floor(days / 30.44);
    if (mo < 12) return mo + ' mo ago';
    var y = days / 365.25;
    return (y < 10 ? y.toFixed(1).replace(/\.0$/, '') : String(Math.round(y))) + 'y ago';
  }
  function fmtDur(secs) {
    var m = Math.floor(secs / 60);
    var s = secs % 60;
    if (m >= 60) return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
    return m + 'm ' + String(s).padStart(2, '0') + 's';
  }
  function parseLogin(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return '';
    s = s.replace(/^@+/, '');
    s = s.replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/^(www\.)?github\.com\//i, '');
    return s.split(/[/?#\s]/)[0];
  }
  function normalizeUrl(raw) {
    var s = String(raw || '').trim();
    if (!s) return null;
    var candidate = /^https?:\/\//i.test(s) ? s : 'https://' + s;
    try {
      var u = new URL(candidate);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      if (u.hostname.indexOf('.') === -1) return null;
      return u.href;
    } catch (e) { return null; }
  }
  function prettyUrl(href) {
    try {
      var u = new URL(href);
      var path = u.pathname !== '/' ? u.pathname : '';
      return (u.hostname.replace(/^www\./, '') + path).replace(/\/$/, '');
    } catch (e) { return href; }
  }
  function avatarUrl(url, size) {
    var s = String(url || '');
    if (!s) return '';
    return s + (s.indexOf('?') === -1 ? '?' : '&') + 's=' + size;
  }
  function icon(name) {
    return '<svg class="icon" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
  }
  function langColor(name, idx) {
    return LANG_COLORS[name] || PALETTE[(idx || 0) % PALETTE.length];
  }

  /* ---------- quota counter (from GitHub response headers) ---------- */

  function setQuota(limit, remaining, reset) {
    if (limit != null && !isNaN(limit)) quota.limit = limit;
    if (remaining != null && !isNaN(remaining)) quota.remaining = remaining;
    if (reset != null && !isNaN(reset)) quota.reset = reset;
    renderQuota();
    if (!resetTimer) resetTimer = setInterval(renderQuota, 1000);
  }

  function renderQuota() {
    var limit = quota.limit;
    var remaining = quota.remaining;
    if (remaining == null) {
      els.quotaText.textContent = '-- / ' + limit;
      return;
    }
    var pct = Math.max(0, Math.min(100, (remaining / limit) * 100));
    els.quotaFill.style.width = pct + '%';
    els.quotaText.innerHTML = '<b>' + remaining + '</b> / ' + limit;
    els.quota.classList.toggle('is-low', remaining > 0 && remaining <= Math.max(5, Math.ceil(limit * 0.15)));
    els.quota.classList.toggle('is-empty', remaining <= 0);
    if (quota.reset) {
      var secs = Math.max(0, Math.round(quota.reset - Date.now() / 1000));
      els.quotaReset.textContent = secs > 0 ? 'resets in ' + fmtDur(secs) : 'resets now';
    }
  }

  /* ---------- request log ---------- */

  function logLine(kind, method, message, code) {
    els.log.hidden = false;
    var now = new Date();
    var t = now.toTimeString().slice(0, 8);
    var row = document.createElement('div');
    row.className = 'log-line is-new ' + (kind || 'info');
    row.innerHTML = '<span class="t">[' + t + ']</span>' +
      '<span class="m">' + (method ? '<b>' + esc(method) + '</b> ' : '') + esc(message) + '</span>' +
      '<span class="code">' + esc(code || '') + '</span>';
    els.logLines.appendChild(row);
    while (els.logLines.children.length > 40) els.logLines.removeChild(els.logLines.firstChild);
    els.logLines.scrollTop = els.logLines.scrollHeight;
  }

  function clearLog() {
    els.logLines.innerHTML = '';
    els.log.hidden = true;
    runReqs = 0;
    els.logSummary.textContent = '';
  }

  function updateLogSummary() {
    els.logSummary.textContent = runReqs
      ? runReqs + ' GitHub request' + (runReqs === 1 ? '' : 's') + ' this lookup'
      : '';
  }

  function setIdleLog() {
    clearLog();
    logLine('info', '', 'gh//stat ready — type a handle above or pick an example', 'v1.0');
  }

  /* ---------- GitHub API ---------- */

  function ghGet(path, signal) {
    runReqs++;
    updateLogSummary();
    return fetch(GH + path, {
      signal: signal,
      headers: { 'Accept': 'application/vnd.github+json' }
    }).then(function (res) {
      var h = res.headers;
      if (h.has('x-ratelimit-remaining')) {
        setQuota(
          h.get('x-ratelimit-limit') != null ? Number(h.get('x-ratelimit-limit')) : null,
          Number(h.get('x-ratelimit-remaining')),
          h.get('x-ratelimit-reset') != null ? Number(h.get('x-ratelimit-reset')) : null
        );
      }
      var quotaText = quota.remaining == null ? '' : ' · quota ' + quota.remaining + '/' + quota.limit;
      var kind = res.ok ? 'ok' : (res.status === 404 ? 'warn' : 'err');
      logLine(kind, 'GET', path, res.status + quotaText);
      if (res.ok) return res;

      return res.json().catch(function () { return null; }).then(function (body) {
        var apiMsg = body && body.message ? body.message : '';
        if (res.status === 404) throw new AppError('notfound', apiMsg || 'Not found.');
        if (res.status === 403 || res.status === 429) {
          if (h.get('x-ratelimit-remaining') === '0') {
            throw new AppError('ratelimit', 'The GitHub request limit is used up for this IP. GitHub allows 60 requests per hour without a key.');
          }
          throw new AppError('forbidden', apiMsg || 'GitHub refused the request. This can be a secondary limit. Wait a moment and try again.');
        }
        throw new AppError('http', apiMsg || ('GitHub answered with status ' + res.status + '.'));
      });
    }, function (err) {
      if (err && err.name === 'AbortError') throw err;
      logLine('err', 'GET', path, 'NETWORK');
      throw new AppError('network', 'The browser could not reach GitHub. Check your connection and try again.');
    });
  }

  function wait(ms, signal) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(resolve, ms);
      if (signal) {
        signal.addEventListener('abort', function () {
          clearTimeout(t);
          var e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
        }, { once: true });
      }
    });
  }

  function fetchContrib(login, signal, attempt) {
    attempt = attempt || 1;
    var path = '/v4/' + encodeURIComponent(login) + '?y=last';
    return fetch(CONTRIB + path, { signal: signal, cache: 'no-store' }).then(function (res) {
      if (!res.ok) {
        // The chart service reads GitHub pages, so it can fail once by chance. Try one more time.
        if (attempt < 2) {
          return wait(800, signal).then(function () { return fetchContrib(login, signal, attempt + 1); });
        }
        logLine('warn', 'GET', 'contrib-api' + path, String(res.status) + ' · skipped');
        return null;
      }
      return res.json().then(function (data) {
        var days = data && Array.isArray(data.contributions) ? data.contributions.filter(function (d) {
          return d && typeof d.date === 'string' && typeof d.count === 'number';
        }) : [];
        if (!days.length) {
          logLine('warn', 'GET', 'contrib-api' + path, '200 · empty');
          return null;
        }
        days.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
        var total = data.total && Number.isFinite(data.total.lastYear)
          ? data.total.lastYear
          : days.reduce(function (s, d) { return s + d.count; }, 0);
        logLine('ok', 'GET', 'contrib-api' + path, '200 · not in GitHub quota');
        return { days: days, total: total };
      });
    }).catch(function (err) {
      if (err && err.name === 'AbortError') throw err;
      logLine('warn', 'GET', 'contrib-api' + path, 'FAILED · chart skipped');
      return null;
    });
  }

  function fetchAllRepos(login, signal) {
    var enc = encodeURIComponent(login);
    var repos = [];
    var page = 1;
    var truncated = false;

    function next() {
      return ghGet('/users/' + enc + '/repos?per_page=100&type=owner&page=' + page, signal).then(function (res) {
        return res.json().then(function (batch) {
          if (Array.isArray(batch)) repos.push.apply(repos, batch);
          var link = res.headers.get('link') || '';
          var hasNext = /rel="next"/.test(link);
          if (hasNext && page < MAX_REPO_PAGES) { page++; return next(); }
          truncated = hasNext;
          return { repos: repos, truncated: truncated };
        });
      });
    }
    return next();
  }

  /* ---------- summarise ---------- */

  function summarize(profile, repoInfo, contrib) {
    var repos = repoInfo.repos || [];
    var own = repos.filter(function (r) { return !r.fork && !r.private; });
    var forkCount = repos.length - own.length;
    var totalStars = 0, totalForks = 0;
    repos.forEach(function (r) {
      totalStars += Number(r.stargazers_count) || 0;
      totalForks += Number(r.forks_count) || 0;
    });

    var basis = own.length ? own : repos;
    var counts = new Map();
    var withLang = 0;
    basis.forEach(function (r) {
      if (r.language) {
        withLang++;
        counts.set(r.language, (counts.get(r.language) || 0) + 1);
      }
    });
    var languages = Array.from(counts.entries()).sort(function (a, b) {
      return b[1] - a[1] || (a[0] < b[0] ? -1 : 1);
    });

    var topRepos = repos.slice().sort(function (a, b) {
      return (Number(b.stargazers_count) || 0) - (Number(a.stargazers_count) || 0) ||
        (Number(b.forks_count) || 0) - (Number(a.forks_count) || 0) ||
        (a.name < b.name ? -1 : 1);
    }).slice(0, 6);

    var act = null;
    if (contrib && contrib.days && contrib.days.length) {
      var days = contrib.days;
      var activeDays = 0, longest = 0, run = 0, total = 0, best = { count: 0, date: null };
      days.forEach(function (d) {
        total += d.count;
        if (d.count > 0) {
          activeDays++;
          run++;
          if (run > longest) longest = run;
          if (d.count > best.count) best = { count: d.count, date: d.date };
        } else {
          run = 0;
        }
      });
      var current = 0;
      var i = days.length - 1;
      if (i >= 0 && days[i].count === 0) i--; // today may still be open
      while (i >= 0 && days[i].count > 0) { current++; i--; }
      var heat = buildHeat(days);
      act = {
        days: days,
        total: total,
        activeDays: activeDays,
        longest: longest,
        current: current,
        best: best,
        cols: heat.cols,
        cells: heat.cells,
        monthLabels: heat.monthLabels
      };
    }

    return {
      totalStars: totalStars,
      totalForks: totalForks,
      languages: languages,
      langBasisCount: withLang,
      langBasis: own.length ? 'original' : 'all analyzed',
      topRepos: topRepos,
      act: act,
      reposAnalyzed: repos.length,
      ownCount: own.length,
      forkCount: forkCount,
      truncated: !!repoInfo.truncated
    };
  }

  function buildHeat(days) {
    var first = new Date(days[0].date + 'T00:00:00Z');
    var startDow = first.getUTCDay(); // 0 = Sunday
    var cells = [];
    var months = [];
    var i;

    function pushLabel(col, label, partial) {
      var prev = months[months.length - 1];
      if (prev && col - prev.col < 3) {
        if (prev.partial) months.pop(); else return;
      }
      months.push({ col: col, label: label, partial: partial });
    }

    for (i = 0; i < startDow; i++) cells.push('<span class="heat-cell is-empty"></span>');

    for (i = 0; i < days.length; i++) {
      var d = days[i];
      var lvl = Math.max(0, Math.min(4, Math.round(Number(d.level) || 0)));
      cells.push('<span class="heat-cell" data-level="' + lvl + '" data-count="' + (Number(d.count) || 0) +
        '" data-date="' + esc(d.date) + '"></span>');
      var dt = new Date(d.date + 'T00:00:00Z');
      if (!isNaN(dt.getTime()) && (i === 0 || dt.getUTCDate() === 1)) {
        var col = Math.floor((startDow + i) / 7);
        pushLabel(col, MONTHS[dt.getUTCMonth()], i === 0 && dt.getUTCDate() !== 1);
      }
    }

    var cols = Math.max(1, Math.ceil((startDow + days.length) / 7));
    var tail = cols * 7 - (startDow + days.length);
    for (i = 0; i < tail; i++) cells.push('<span class="heat-cell is-empty"></span>');

    return { cells: cells.join(''), cols: cols, monthLabels: months };
  }

  /* ---------- cards ---------- */

  function metaItem(name, html) {
    return '<li>' + icon(name) + '<span>' + html + '</span></li>';
  }
  function miniStat(value, label) {
    return '<div class="mini"><b>' + esc(value) + '</b><span>' + esc(label) + '</span></div>';
  }

  function profileCard(p) {
    var isOrg = p.type === 'Organization';
    var tags = ['<span class="tag' + (isOrg ? ' org' : '') + '">' + (isOrg ? 'organization' : 'user') + '</span>'];
    if (p.hireable) tags.push('<span class="tag ghost">open to work</span>');
    if (p.site_admin) tags.push('<span class="tag ghost">github staff</span>');

    var meta = [];
    meta.push(metaItem('calendar', 'joined ' + esc(fmtDate(p.created_at)) + ' · ' + esc(ageString(p.created_at))));
    if (p.location) meta.push(metaItem('pin', esc(p.location)));
    if (p.company) meta.push(metaItem('building', esc(p.company)));
    var blog = normalizeUrl(p.blog);
    if (blog) {
      meta.push(metaItem('link', '<a href="' + esc(blog) + '" target="_blank" rel="noopener noreferrer">' +
        esc(prettyUrl(blog)) + '</a>'));
    }
    if (p.twitter_username) {
      meta.push(metaItem('external', '<a href="https://x.com/' + encodeURIComponent(p.twitter_username) +
        '" target="_blank" rel="noopener noreferrer">@' + esc(p.twitter_username) + '</a>'));
    }

    var mini = [];
    mini.push(miniStat(fmtCompact(p.followers), 'followers'));
    if (!isOrg) mini.push(miniStat(fmtCompact(p.following), 'following'));
    mini.push(miniStat(fmtCompact(p.public_repos), 'public repos'));

    var ghUrl = normalizeUrl(p.html_url) || ('https://github.com/' + encodeURIComponent(p.login));

    return '' +
      '<article class="card profile" style="--i:0">' +
        '<div class="avatar-wrap">' +
          '<img src="' + esc(avatarUrl(p.avatar_url, 240)) + '" alt="Avatar of ' + esc(p.login) +
            '" width="108" height="108" loading="eager" onerror="this.style.visibility=\'hidden\'">' +
          '<span class="avatar-status" aria-hidden="true"></span>' +
        '</div>' +
        '<div class="profile-main">' +
          '<div class="tags">' + tags.join('') + '</div>' +
          '<h2>' + esc(p.name || p.login) + '<span class="handle">@' + esc(p.login) + '</span></h2>' +
          (p.bio ? '<p class="bio">' + esc(p.bio) + '</p>' : '') +
          '<ul class="meta-list">' + meta.join('') + '</ul>' +
        '</div>' +
        '<div class="profile-side">' +
          '<div class="mini-stats">' + mini.join('') + '</div>' +
          '<a class="btn-ghost" href="' + esc(ghUrl) + '" target="_blank" rel="noopener noreferrer">open on github ' +
            icon('external') + '</a>' +
        '</div>' +
      '</article>';
  }

  function kpis(p, s) {
    var repoNote = s.truncated
      ? 'first ' + fmtInt(s.reposAnalyzed) + ' of ' + fmtInt(p.public_repos) + ' repos'
      : 'across ' + fmtInt(s.reposAnalyzed) + ' public repo' + (s.reposAnalyzed === 1 ? '' : 's');
    var items = [
      { label: 'total stars', value: fmtCompact(s.totalStars), sub: repoNote, accent: true },
      { label: 'total forks', value: fmtCompact(s.totalForks), sub: 'on owned repos' },
      { label: 'public repos', value: fmtCompact(p.public_repos),
        sub: fmtInt(s.ownCount) + ' original · ' + fmtInt(s.forkCount) + ' forked' },
      { label: 'account age', value: ageString(p.created_at), sub: 'joined ' + fmtDate(p.created_at) }
    ];
    return '<div class="kpis">' + items.map(function (k) {
      return '<div class="kpi' + (k.accent ? ' kpi-accent' : '') + '">' +
        '<span class="kpi-label">' + k.label + '</span>' +
        '<b class="kpi-value">' + esc(k.value) + '</b>' +
        '<span class="kpi-sub">' + esc(k.sub) + '</span>' +
      '</div>';
    }).join('') + '</div>';
  }

  function rawDisplay(f) {
    switch (f.key) {
      case 'followers':
      case 'stars':
      case 'repos': return fmtCompact(f.raw);
      case 'contributions':
      case 'consistency': return fmtInt(f.raw);
      case 'languages': return String(f.raw);
      default: return String(f.raw);
    }
  }

  function benchCard(b) {
    var rows = b.factors.map(function (f, i) {
      var on = f.available;
      var rawText = on ? rawDisplay(f) : (b.isOrg ? 'n/a for orgs' : 'no chart');
      var ptsText = on ? '<b>' + f.points.toFixed(1) + '</b> / ' + f.weight : '— / ' + f.weight;
      return '' +
        '<div class="factor' + (on ? '' : ' is-off') + '" style="--i:' + i + '">' +
          '<div class="factor-top">' +
            '<span class="factor-name">' + esc(f.label) + '</span>' +
            '<span class="factor-raw">' + esc(rawText) + '</span>' +
            '<span class="factor-pts">' + ptsText + '</span>' +
          '</div>' +
          '<div class="factor-bar">' + (on ? '<i style="--w:' + f.points.toFixed(1) + '%"></i>' : '') + '</div>' +
        '</div>';
    }).join('');

    var note;
    if (b.isOrg) {
      note = 'Organizations have no contribution chart. This grade uses the other four factors, re-balanced to 100 points. The grade is for fun.';
    } else if (!b.hasContrib) {
      note = 'The contribution chart did not load, so this grade uses the other four factors, re-balanced to 100 points. The grade is for fun.';
    } else {
      note = 'Weights and scales are listed in the benchmark protocol at the bottom of this page. The grade is for fun. It is not an official GitHub score.';
    }

    return '' +
      '<article class="card bench tone-' + b.tone + '" style="--i:1">' +
        '<header class="card-head">' +
          '<span class="card-kicker"><i>//</i> benchmark</span><span class="card-rule"></span><span class="card-idx">01</span>' +
        '</header>' +
        '<div class="bench-top">' +
          '<div class="grade">' +
            '<span class="grade-label">grade</span>' +
            '<span class="grade-letter">' + esc(b.grade) + '</span>' +
            '<span class="grade-title">' + esc(b.title) + '</span>' +
          '</div>' +
          '<div class="score">' +
            '<span class="score-num">' + b.score.toFixed(1) + '</span>' +
            '<span class="score-den">/ 100 points</span>' +
          '</div>' +
        '</div>' +
        '<div class="factors">' + rows + '</div>' +
        '<p class="bench-note">' + esc(note) + '</p>' +
      '</article>';
  }

  function activityCard(s, p) {
    var head = '<header class="card-head"><span class="card-kicker"><i>//</i> contributions · last 12 months</span>' +
      '<span class="card-rule"></span><span class="card-idx">02</span></header>';
    var a = s.act;
    if (!a) {
      var msg = p.type === 'Organization'
        ? 'Organizations do not have a contribution chart on GitHub. This card is skipped, and the grade is re-balanced.'
        : 'The contribution chart service did not answer. The rest of the profile is complete. Try again in a moment.';
      return '<article class="card activity" style="--i:2">' + head + '<p class="empty">' + esc(msg) + '</p></article>';
    }

    var cellsHtml = '<span class="heat-cell"></span><span>Mon</span><span class="heat-cell"></span>' +
      '<span>Wed</span><span class="heat-cell"></span><span>Fri</span><span class="heat-cell"></span>';
    var monthsHtml = a.monthLabels.map(function (m) {
      return '<span class="heat-month" style="--col:' + m.col + '">' + esc(m.label) + '</span>';
    }).join('');
    var legend = '<i class="heat-cell" data-level="0"></i><i class="heat-cell" data-level="1"></i>' +
      '<i class="heat-cell" data-level="2"></i><i class="heat-cell" data-level="3"></i><i class="heat-cell" data-level="4"></i>';
    var bestText = a.best.count > 0 ? fmtInt(a.best.count) : '—';
    var aria = fmtInt(a.total) + ' contributions in the last 12 months. ' + fmtInt(a.activeDays) +
      ' active days. Longest streak: ' + a.longest + ' days.';

    return '' +
      '<article class="card activity" style="--i:2">' + head +
        '<div class="activity-top">' +
          '<div class="act-total">' + fmtInt(a.total) + '<small>contributions · last 12 months</small></div>' +
          '<div class="act-facts">' +
            '<span><b>' + fmtInt(a.activeDays) + '</b> active days</span>' +
            '<span><b>' + a.longest + '</b> longest streak</span>' +
            '<span><b>' + a.current + '</b> current streak</span>' +
            '<span><b>' + bestText + '</b> best day</span>' +
          '</div>' +
        '</div>' +
        '<div class="heat-scroll" id="heatScroll" tabindex="0" aria-label="Contribution chart, scrolls sideways">' +
          '<div class="heat-inner">' +
            '<div class="heat-days" aria-hidden="true">' + cellsHtml + '</div>' +
            '<div class="heat-main">' +
              '<div class="heat-months" style="--cols:' + a.cols + '" aria-hidden="true">' + monthsHtml + '</div>' +
              '<div class="heat-grid" role="img" aria-label="' + esc(aria) + '">' + a.cells + '</div>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="heat-legend" aria-hidden="true"><span>less</span>' + legend + '<span>more</span></div>' +
      '</article>';
  }

  function langCard(s) {
    var head = '<header class="card-head"><span class="card-kicker"><i>//</i> languages</span>' +
      '<span class="card-rule"></span><span class="card-idx">03</span></header>';
    if (!s.languages.length) {
      return '<article class="card langs" style="--i:3">' + head +
        '<p class="empty">No language data in the analyzed repositories.</p></article>';
    }
    var total = s.langBasisCount || 1;
    var top = s.languages.slice(0, 6);
    var extra = s.languages.slice(6);
    var extraRepos = extra.reduce(function (sum, entry) { return sum + entry[1]; }, 0);

    var rows = top.map(function (entry, i) {
      var name = entry[0], n = entry[1];
      var pct = (n / total) * 100;
      var color = langColor(name, i);
      return '' +
        '<li class="lang" style="--i:' + i + '">' +
          '<div class="lang-top">' +
            '<span class="lang-name"><i style="background:' + color + '"></i>' + esc(name) + '</span>' +
            '<span class="lang-val"><b>' + pct.toFixed(pct < 10 ? 1 : 0) + '%</b>' +
              '<small>' + fmtInt(n) + ' repo' + (n === 1 ? '' : 's') + '</small></span>' +
          '</div>' +
          '<div class="lang-bar"><i style="--w:' + pct.toFixed(1) + '%;--c:' + color + '"></i></div>' +
        '</li>';
    }).join('');

    var more = extra.length
      ? '<p class="lang-note">+ ' + extra.length + ' more language' + (extra.length === 1 ? '' : 's') +
        ' across ' + fmtInt(extraRepos) + ' repo' + (extraRepos === 1 ? '' : 's') + '.</p>'
      : '';

    return '' +
      '<article class="card langs" style="--i:3">' + head +
        '<ul class="lang-list">' + rows + '</ul>' +
        more +
        '<p class="lang-note">Share by primary language of ' + esc(s.langBasis) + ' repos. ' +
          s.languages.length + (s.languages.length === 1 ? ' language' : ' languages') + ' in total.</p>' +
      '</article>';
  }

  function reposCard(s) {
    var head = '<header class="card-head"><span class="card-kicker"><i>//</i> top repositories</span>' +
      '<span class="card-rule"></span><span class="card-idx">04</span></header>';
    if (!s.topRepos.length) {
      return '<article class="card repos" style="--i:4">' + head +
        '<p class="empty">No public repositories yet.</p></article>';
    }
    var rows = s.topRepos.map(function (r, i) {
      var url = normalizeUrl(r.html_url) || ('https://github.com/' + encodeURIComponent(r.full_name || r.name || ''));
      var meta = '' +
        '<span>' + icon('star') + fmtCompact(r.stargazers_count) + '</span>' +
        '<span>' + icon('fork') + fmtCompact(r.forks_count) + '</span>' +
        (r.language ? '<span class="repo-lang"><i style="background:' + langColor(r.language, i) + '"></i>' +
          esc(r.language) + '</span>' : '') +
        '<span class="repo-upd">updated ' + esc(timeAgo(r.pushed_at || r.updated_at)) + '</span>' +
        (r.archived ? '<span class="repo-arch">archived</span>' : '');
      return '' +
        '<li class="repo" style="--i:' + i + '">' +
          '<span class="repo-rank">' + String(i + 1).padStart(2, '0') + '</span>' +
          '<div class="repo-main">' +
            '<a class="repo-name" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(r.name) +
              (r.fork ? '<span class="repo-fork">fork</span>' : '') + '</a>' +
            (r.description ? '<p class="repo-desc">' + esc(r.description) + '</p>' : '') +
            '<div class="repo-meta">' + meta + '</div>' +
          '</div>' +
        '</li>';
    }).join('');

    var note = s.truncated
      ? 'Sorted by stars. Only the first ' + fmtInt(s.reposAnalyzed) + ' of ' + fmtInt(s.truncatedTotal) +
        ' repos (4 pages of 100) were analyzed to save the shared quota.'
      : 'Sorted by stars across ' + fmtInt(s.reposAnalyzed) + ' public repo' + (s.reposAnalyzed === 1 ? '' : 's') + '.';

    return '<article class="card repos" style="--i:4">' + head +
      '<ol class="repo-list">' + rows + '</ol>' +
      '<p class="repos-note">' + esc(note) + '</p>' +
    '</article>';
  }

  /* ---------- render ---------- */

  function render(data, opts) {
    var p = data.profile;
    var s = data.summary;
    var b = data.bench;

    hideTip();
    els.result.innerHTML = [
      profileCard(p),
      kpis(p, s),
      '<div class="grid">',
        benchCard(b),
        activityCard(s, p),
        langCard(s),
        reposCard(s),
      '</div>'
    ].join('');
    els.result.hidden = false;

    var sc = document.getElementById('heatScroll');
    if (sc) sc.scrollLeft = sc.scrollWidth;

    if (opts && opts.scroll && window.scrollY > 80) {
      var top = els.result.getBoundingClientRect().top + window.scrollY - 76;
      window.scrollTo({ top: Math.max(0, top), behavior: reduceMotion ? 'auto' : 'smooth' });
    }
  }

  /* ---------- tooltip ---------- */

  function showTip(cell) {
    var count = Number(cell.dataset.count) || 0;
    var tip = els.tip;
    tip.textContent = count + ' contribution' + (count === 1 ? '' : 's') + ' · ' + fmtDay(cell.dataset.date);
    var r = cell.getBoundingClientRect();
    tip.style.left = '0px';
    var w = tip.offsetWidth;
    var x = r.left + r.width / 2;
    x = Math.max(w / 2 + 8, Math.min(window.innerWidth - w / 2 - 8, x));
    tip.style.left = Math.round(x) + 'px';
    tip.style.top = Math.round(r.top - 8) + 'px';
    tip.classList.add('show');
  }
  function hideTip() {
    els.tip.classList.remove('show');
  }

  /* ---------- status + errors ---------- */

  function setBusy(busy) {
    els.btn.disabled = !!busy;
    els.btn.innerHTML = busy ? BTN_BUSY : BTN_IDLE;
  }

  function setLoading(login) {
    els.status.className = 'status show';
    els.status.innerHTML = '<span class="loader" aria-hidden="true"></span>' +
      '<span>fetching <b>@' + esc(login) + '</b> from GitHub…</span>';
  }

  function clearStatus() {
    els.status.className = 'status';
    els.status.innerHTML = '';
  }

  function showError(err) {
    var kind = (err && err.kind) || 'http';
    var titles = {
      input: 'ERR · bad input',
      notfound: 'ERR 404 · not found',
      ratelimit: 'ERR 403 · rate limit reached',
      network: 'ERR · network',
      forbidden: 'ERR 403 · request refused',
      http: 'ERR · request failed'
    };
    var hints = {
      input: 'Use letters, numbers, and hyphens. Example: torvalds',
      notfound: 'Check the spelling. Organizations work too. Example: vercel.',
      ratelimit: 'GitHub allows 60 requests per hour for each IP without a key. The counter in the top bar shows the time to reset.',
      network: 'The browser could not reach the API. Check your connection, or turn off a strict content blocker for this page.',
      forbidden: 'GitHub can block a request that comes too fast. Wait a few seconds and try again.',
      http: 'Try again in a moment.'
    };
    els.notice.hidden = false;
    els.notice.innerHTML = '<div class="notice" role="alert">' +
      '<span class="notice-code">' + esc(titles[kind] || titles.http) + '</span>' +
      '<p class="notice-msg">' + esc((err && err.message) || 'Something went wrong.') + '</p>' +
      '<p class="notice-hint">' + esc(hints[kind] || hints.http) + '</p>' +
    '</div>';
  }

  function clearNotice() {
    els.notice.hidden = true;
    els.notice.innerHTML = '';
  }

  /* ---------- data flow ---------- */

  function loadAll(login, signal) {
    var enc = encodeURIComponent(login);
    return ghGet('/users/' + enc, signal).then(function (res) {
      return res.json();
    }).then(function (profile) {
      if (!profile || !profile.login) throw new AppError('http', 'GitHub sent an unexpected answer. Try again.');
      var isOrg = profile.type === 'Organization';
      return Promise.all([
        fetchAllRepos(login, signal),
        isOrg ? Promise.resolve(null) : fetchContrib(login, signal)
      ]).then(function (results) {
        var repoInfo = results[0];
        var contrib = results[1];
        var summary = summarize(profile, repoInfo, contrib);
        summary.truncatedTotal = profile.public_repos || repoInfo.repos.length;
        var bench = window.GhBench.compute({
          type: profile.type,
          followers: profile.followers || 0,
          totalStars: summary.totalStars,
          contributions: summary.act ? summary.act.total : null,
          activeDays: summary.act ? summary.act.activeDays : null,
          publicRepos: profile.public_repos || 0,
          languages: summary.languages.length
        });
        return { profile: profile, repoInfo: repoInfo, summary: summary, bench: bench };
      });
    }).catch(function (err) {
      if (err && err.kind === 'notfound') {
        throw new AppError('notfound', 'GitHub has no user or organization named "' + login + '".');
      }
      throw err;
    });
  }

  function run(raw, opts) {
    var login = parseLogin(raw);
    clearNotice();

    if (!login) {
      showError({ kind: 'input', message: 'Type a GitHub username or organization first.' });
      els.input.focus();
      return;
    }
    if (!LOGIN_RE.test(login)) {
      showError({ kind: 'input', message: '"' + login + '" does not look like a GitHub handle.' });
      els.input.focus();
      return;
    }

    if (opts && opts.push) {
      var h = '#' + encodeURIComponent(login);
      if (location.hash !== h) history.pushState(null, '', h);
    }

    if (controller) controller.abort();
    controller = new AbortController();
    var signal = controller.signal;

    els.input.value = login;
    els.result.hidden = true;
    els.result.innerHTML = '';
    hideTip();
    clearLog();

    var key = login.toLowerCase();
    var cached = cache.get(key);
    if (cached && Date.now() - cached.time < CACHE_TTL) {
      logLine('info', '', 'cache hit · @' + cached.data.profile.login + ' (fresh for 5 minutes)', 'no requests used');
      clearStatus();
      setBusy(false);
      render(cached.data, { scroll: true });
      return;
    }

    setBusy(true);
    setLoading(login);

    loadAll(login, signal).then(function (data) {
      if (signal.aborted) return;
      cache.set(key, { time: Date.now(), data: data });
      clearStatus();
      setBusy(false);
      render(data, { scroll: true });
    }).catch(function (err) {
      if (err && err.name === 'AbortError') return;
      clearStatus();
      setBusy(false);
      var kind = (err && err.kind) || 'http';
      logLine('err', '', kind === 'ratelimit' ? 'rate limit reached — stop lookup' : 'lookup failed', kind.toUpperCase());
      if (kind === 'ratelimit' && quota.reset) {
        var secs = Math.max(0, Math.round(quota.reset - Date.now() / 1000));
        err.message = err.message + ' Resets in ' + fmtDur(secs) + '.';
      }
      showError(err);
    });
  }

  function resetView() {
    if (controller) controller.abort();
    clearNotice();
    clearStatus();
    setBusy(false);
    els.result.hidden = true;
    els.result.innerHTML = '';
    hideTip();
    setIdleLog();
    els.input.value = '';
  }

  function route() {
    var raw = '';
    try { raw = decodeURIComponent(location.hash.slice(1) || ''); } catch (e) { raw = ''; }
    var login = parseLogin(raw);
    if (login) run(login, { push: false });
    else resetView();
  }

  /* ---------- init ---------- */

  function init() {
    if (els.year) els.year.textContent = String(new Date().getFullYear());

    els.form.addEventListener('submit', function (e) {
      e.preventDefault();
      run(els.input.value, { push: true });
    });

    els.chips.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-user]');
      if (btn) run(btn.dataset.user, { push: true });
    });

    els.result.addEventListener('mouseover', function (e) {
      var cell = e.target.closest ? e.target.closest('.heat-cell[data-date]') : null;
      if (cell && els.result.contains(cell)) showTip(cell);
    });
    els.result.addEventListener('mouseout', function (e) {
      var cell = e.target.closest ? e.target.closest('.heat-cell[data-date]') : null;
      if (cell) hideTip();
    });
    window.addEventListener('scroll', hideTip, { passive: true });

    window.addEventListener('popstate', route);
    window.addEventListener('hashchange', route);

    renderQuota();
    route();

    if (window.matchMedia && window.matchMedia('(pointer:fine)').matches) {
      setTimeout(function () {
        if (!location.hash) els.input.focus({ preventScroll: true });
      }, 300);
    }
  }

  init();
})();
