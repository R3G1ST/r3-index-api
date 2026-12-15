/**
 * R3 Index API — тонкий прокси к GitHub Search + очередь добавления репозиториев.
 *
 * Переменные и секреты:
 *   SITE_ORIGIN   — https://r3g1st.github.io
 *   GITHUB_REPO   — R3G1ST/store-global
 *   AUTO_INGEST   — "true" включает авто-добавление топ-2 результатов поиска
 *   GITHUB_TOKEN  — секрет; classic PAT со scope repo (repository_dispatch)
 *   CACHE         — KV namespace
 */

const API = 'https://api.github.com'
const DAY = 86_400_000

function cors(env) {
  return {
    'access-control-allow-origin': env.SITE_ORIGIN || '*',
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type, accept, authorization',
    'access-control-max-age': '86400',
  }
}

function json(data, status, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...cors(env) },
  })
}

async function github(path, env, init = {}, token = env.GITHUB_TOKEN) {
  return fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      authorization: `Bearer ${token}`,
      'user-agent': 'r3-index-api',
      ...(init.headers || {}),
    },
  })
}

function randomId(bytes = 24) {
  const data = crypto.getRandomValues(new Uint8Array(bytes))
  return btoa(String.fromCharCode(...data))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function siteUrl(env) {
  return (env.SITE_URL || env.SITE_ORIGIN || '').replace(/\/+$/, '')
}

function safeRedirect(value, env) {
  const fallback = siteUrl(env)
  if (!value) return fallback
  return value.startsWith(env.SITE_ORIGIN || fallback) ? value : fallback
}

async function sessionFrom(request, env) {
  if (!env.DB) return null
  const header = request.headers.get('authorization') || ''
  const id = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!id) return null
  const row = await env.DB.prepare(
    'SELECT token, login, created_at FROM sessions WHERE id = ?',
  )
    .bind(id)
    .first()
  if (!row || Date.now() - Number(row.created_at) > 30 * DAY) return null
  return { id, token: row.token, login: row.login }
}

// In-memory лимиты и кэш: не тратят квоту KV (на free-плане 1000 записей/день).
const buckets = new Map()
const searchCache = new Map()

async function rateLimit(env, ip) {
  const minute = Math.floor(Date.now() / 60_000)
  const key = `${ip}:${minute}`
  const current = buckets.get(key) ?? 0
  if (current >= 40) return false
  buckets.set(key, current + 1)
  if (buckets.size > 4000) {
    for (const item of buckets.keys()) {
      if (!item.endsWith(`:${minute}`)) buckets.delete(item)
    }
  }
  return true
}

async function dispatch(repo, env, defer = false) {
  if (!env.DB || !env.GITHUB_TOKEN) return false
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return false

  const key = repo.toLowerCase()
  const queued = await env.DB.prepare(
    'SELECT repo FROM queue WHERE repo = ? AND queued_at > ?',
  )
    .bind(key, Date.now() - 7 * DAY)
    .first()
  if (queued) return true

  const response = await github(`/repos/${env.GITHUB_REPO}/dispatches`, env, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event_type: 'add-repo', client_payload: { repo, defer } }),
  })

  if (!response.ok) return false
  await env.DB.prepare('INSERT OR REPLACE INTO queue (repo, queued_at) VALUES (?, ?)')
    .bind(key, Date.now())
    .run()
  return true
}

async function autoIngest(items, env) {
  if (!env.DB || env.AUTO_INGEST !== 'true') return

  const now = Date.now()
  const last = await env.DB.prepare('SELECT value FROM meta WHERE key = ?')
    .bind('lastAuto')
    .first()
  if (last && now - Number(last.value) < 5 * 60_000) return

  const day = new Date().toISOString().slice(0, 10)
  const key = `daily:${day}`
  const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first()
  const count = Number(row?.value ?? 0)
  if (count >= 25) return

  const item = items.find((entry) => (entry.stargazers_count ?? 0) >= 5)
  if (!item) return

  // defer: добавить в curated и дождаться плановой пересборки, а не запускать её сразу
  if (await dispatch(item.full_name, env, true)) {
    await env.DB.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
      .bind(key, String(count + 1))
      .run()
    await env.DB.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
      .bind('lastAuto', String(now))
      .run()
  }
}

async function search(request, env) {
  const url = new URL(request.url)
  const q = (url.searchParams.get('q') || '').trim()
  if (q.length < 2) return json({ items: [] }, 200, env)

  const cacheKey = q.toLowerCase()
  const cached = searchCache.get(cacheKey)
  if (cached && Date.now() - cached.at < 10 * 60_000) {
    return json({ items: cached.items }, 200, env)
  }

  const response = await github(
    `/search/repositories?q=${encodeURIComponent(`${q} in:name,description stars:>=5`)}&sort=stars&order=desc&per_page=6`,
    env,
  )
  if (!response.ok) {
    return json({ error: 'github', status: response.status }, response.status, env)
  }
  const payload = await response.json()
  const items = payload.items ?? []
  searchCache.set(cacheKey, { at: Date.now(), items })
  if (searchCache.size > 500) searchCache.delete(searchCache.keys().next().value)
  await autoIngest(items, env)
  return json({ items }, 200, env)
}

async function repoInfo(request, env) {
  const url = new URL(request.url)
  const full = (url.searchParams.get('full') || '').trim()
  if (!/^[\w.-]+\/[\w.-]+$/.test(full)) return json({ error: 'bad repo' }, 400, env)

  const [repoResponse, releaseResponse] = await Promise.all([
    github(`/repos/${full}`, env),
    github(`/repos/${full}/releases/latest`, env),
  ])
  if (!repoResponse.ok) return json({ error: 'not found' }, repoResponse.status, env)
  return json(
    {
      repo: await repoResponse.json(),
      release: releaseResponse.ok ? await releaseResponse.json() : null,
    },
    200,
    env,
  )
}

async function suggest(request, env) {
  if (!env.DB) return json({ error: 'queue not configured' }, 503, env)
  let body
  try {
    body = await request.json()
  } catch {
    return json({ error: 'bad json' }, 400, env)
  }
  const repo = String(body?.repo ?? '').trim()
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return json({ error: 'bad repo' }, 400, env)

  const ok = await dispatch(repo, env)
  return json({ queued: ok }, ok ? 200 : 502, env)
}

async function authLogin(request, env) {
  if (!env.DB || !env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return json({ error: 'oauth not configured' }, 503, env)
  }
  const url = new URL(request.url)
  const redirect = safeRedirect(url.searchParams.get('redirect'), env)
  const state = randomId(18)
  await env.DB.prepare('INSERT OR REPLACE INTO states (state, redirect, created_at) VALUES (?, ?, ?)')
    .bind(state, redirect, Date.now())
    .run()

  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: `${url.origin}/auth/callback`,
    scope: 'read:user public_repo',
    state,
  })
  return Response.redirect(`https://github.com/login/oauth/authorize?${params}`, 302)
}

async function authCallback(request, env) {
  const url = new URL(request.url)
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const stateRow =
    state && env.DB
      ? await env.DB.prepare('SELECT redirect FROM states WHERE state = ? AND created_at > ?')
          .bind(state, Date.now() - 600_000)
          .first()
      : null
  const redirect = stateRow?.redirect ?? null
  const fallback = siteUrl(env)

  if (!code || !redirect) {
    return Response.redirect(`${fallback}/#auth=error`, 302)
  }

  const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
    }),
  })
  const tokens = await tokenResponse.json()
  if (!tokens.access_token) {
    return Response.redirect(`${fallback}/#auth=error`, 302)
  }

  const userResponse = await github('/user', env, {}, tokens.access_token)
  if (!userResponse.ok) {
    return Response.redirect(`${fallback}/#auth=error`, 302)
  }
  const user = await userResponse.json()

  const session = randomId(32)
  await env.DB.prepare(
    'INSERT OR REPLACE INTO sessions (id, token, login, created_at) VALUES (?, ?, ?, ?)',
  )
    .bind(session, tokens.access_token, user.login, Date.now())
    .run()
  await env.DB.prepare('DELETE FROM states WHERE state = ?').bind(state).run()
  return Response.redirect(`${redirect}#session=${session}`, 302)
}

async function authMe(request, env) {
  const session = await sessionFrom(request, env)
  if (!session) return json({ error: 'unauthorized' }, 401, env)

  const response = await github('/user', env, {}, session.token)
  if (!response.ok) return json({ error: 'github' }, 502, env)
  const user = await response.json()
  return json(
    {
      user: {
        login: user.login,
        name: user.name,
        avatar_url: user.avatar_url,
        html_url: user.html_url,
        public_repos: user.public_repos,
        followers: user.followers,
        bio: user.bio,
      },
    },
    200,
    env,
  )
}

async function authLogout(request, env) {
  const session = await sessionFrom(request, env)
  if (session && env.DB) {
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(session.id).run()
  }
  return json({ ok: true }, 200, env)
}

async function myRepos(request, env) {
  const session = await sessionFrom(request, env)
  if (!session) return json({ error: 'unauthorized' }, 401, env)
  const response = await github(
    '/user/repos?per_page=100&sort=updated&affiliation=owner',
    env,
    {},
    session.token,
  )
  if (!response.ok) return json({ error: 'github' }, response.status, env)
  return json({ items: await response.json() }, 200, env)
}

async function myStars(request, env) {
  const session = await sessionFrom(request, env)
  if (!session) return json({ error: 'unauthorized' }, 401, env)
  const response = await github(
    '/user/starred?per_page=100&sort=created&direction=desc',
    env,
    {},
    session.token,
  )
  if (!response.ok) return json({ error: 'github' }, response.status, env)
  return json({ items: await response.json() }, 200, env)
}

async function starRepo(request, env) {
  const session = await sessionFrom(request, env)
  if (!session) return json({ error: 'unauthorized' }, 401, env)

  let body
  try {
    body = await request.json()
  } catch {
    return json({ error: 'bad json' }, 400, env)
  }
  const repo = String(body?.repo ?? '').trim()
  const on = Boolean(body?.on)
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return json({ error: 'bad repo' }, 400, env)

  const response = await github(
    `/user/starred/${repo}`,
    env,
    { method: on ? 'PUT' : 'DELETE', headers: { 'content-length': '0' } },
    session.token,
  )
  return json({ ok: response.ok, status: response.status }, response.ok ? 200 : 502, env)
}

async function sha256(value) {
  const data = new TextEncoder().encode(value)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function translate(request, env) {
  let body
  try {
    body = await request.json()
  } catch {
    return json({ error: 'bad json' }, 400, env)
  }

  const text = String(body?.text ?? '').slice(0, 4500)
  const target = body?.target === 'en' ? 'en' : 'ru'
  if (text.trim().length < 2) return json({ translated: text }, 200, env)

  const hash = await sha256(`v2:${target}:${text}`)
  if (env.DB) {
    const cached = await env.DB.prepare('SELECT translated FROM translations WHERE hash = ?')
      .bind(hash)
      .first()
    if (cached?.translated) return json({ translated: cached.translated, cached: true }, 200, env)
  }

  const query = encodeURIComponent(text)
  let translated = ''

  for (let attempt = 0; attempt < 3 && !translated; attempt++) {
    try {
      const response = await fetch(
        `https://translate.googleapis.com/translate_a/single?client=at&sl=auto&tl=${target}&dt=t&q=${query}`,
        {
          headers: { 'user-agent': 'Mozilla/5.0 (compatible; R3Index/1.0)' },
          signal: AbortSignal.timeout(8000),
        },
      )
      if (response.ok) {
        const data = await response.json()
        translated = (data?.[0] ?? []).map((part) => part?.[0] ?? '').join('')
      }
    } catch {
      /* пробуем запасной эндпоинт */
    }

    if (!translated) {
      try {
        const response = await fetch(
          `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${target}&q=${query}`,
          {
            headers: { 'user-agent': 'Mozilla/5.0 (compatible; R3Index/1.0)' },
            signal: AbortSignal.timeout(8000),
          },
        )
        if (response.ok) {
          const data = await response.json()
          const first = data?.[0]
          translated = Array.isArray(first)
            ? Array.isArray(first[0])
              ? first.map((part) => part[0] ?? '').join('')
              : String(first[0] ?? '')
            : String(first ?? '')
        }
      } catch {
        /* ниже вернём 502 */
      }
    }

    if (!translated && attempt === 0) {
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }

  if (!translated) return json({ error: 'empty' }, 502, env)
  if (env.DB) {
    await env.DB.prepare(
      'INSERT OR REPLACE INTO translations (hash, target, translated, created_at) VALUES (?, ?, ?, ?)',
    )
      .bind(hash, target, translated, Date.now())
      .run()
  }
  return json({ translated, cached: false }, 200, env)
}

async function workerCounters(env) {
  const result = {
    ok: true,
    db: Boolean(env.DB),
    oauth: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
    github: Boolean(env.GITHUB_TOKEN),
    autoIngest: env.AUTO_INGEST === 'true',
    queue: 0,
    translations: 0,
    sessions: 0,
    lastAuto: null,
  }
  if (env.DB) {
    const queue = await env.DB.prepare('SELECT COUNT(*) AS n FROM queue').first()
    const translations = await env.DB.prepare('SELECT COUNT(*) AS n FROM translations').first()
    const sessions = await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE created_at > ?')
      .bind(Date.now() - 30 * DAY)
      .first()
    const lastAuto = await env.DB.prepare('SELECT value FROM meta WHERE key = ?')
      .bind('lastAuto')
      .first()
    result.queue = Number(queue?.n ?? 0)
    result.translations = Number(translations?.n ?? 0)
    result.sessions = Number(sessions?.n ?? 0)
    result.lastAuto = lastAuto?.value ? Number(lastAuto.value) : null
  }
  return result
}

async function ingestAdminStats(request, env) {
  if (!env.DB) return json({ error: 'db' }, 503, env)
  const auth = request.headers.get('authorization') || ''
  if (!env.STATS_TOKEN || auth !== `Bearer ${env.STATS_TOKEN}`) {
    return json({ error: 'forbidden' }, 403, env)
  }
  const text = await request.text()
  if (text.length > 2_000_000) return json({ error: 'too large' }, 413, env)
  try {
    JSON.parse(text)
  } catch {
    return json({ error: 'bad json' }, 400, env)
  }
  await env.DB.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
    .bind('admin_stats', text)
    .run()
  return json({ ok: true }, 200, env)
}

async function adminStats(request, env) {
  const session = await sessionFrom(request, env)
  if (!session) return json({ error: 'unauthorized' }, 401, env)

  const adminLogin = String(env.ADMIN_LOGIN || 'R3G1ST').toLowerCase()
  if (String(session.login || '').toLowerCase() !== adminLogin) {
    return json({ error: 'forbidden' }, 403, env)
  }

  let stats = null
  if (env.DB) {
    const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?')
      .bind('admin_stats')
      .first()
    if (row?.value) {
      try {
        stats = JSON.parse(row.value)
      } catch {
        stats = null
      }
    }
  }
  return json({ stats, worker: await workerCounters(env) }, 200, env)
}

async function triggerIndex(env) {
  if (!env.GITHUB_TOKEN) return
  const now = Date.now()
  if (env.DB) {
    const last = await env.DB.prepare('SELECT value FROM meta WHERE key = ?')
      .bind('lastIndexDispatch')
      .first()
    if (last && now - Number(last.value) < 10 * 60_000) return
  }

  const runsResponse = await github(
    `/repos/${env.GITHUB_REPO}/actions/workflows/index.yml/runs?per_page=5`,
    env,
  )
  if (runsResponse.ok) {
    const data = await runsResponse.json()
    const busy = (data.workflow_runs ?? []).some((run) =>
      ['in_progress', 'queued', 'requested', 'waiting', 'pending'].includes(run.status),
    )
    if (busy) return
  }

  const response = await github(
    `/repos/${env.GITHUB_REPO}/actions/workflows/index.yml/dispatches`,
    env,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ref: 'main' }),
    },
  )
  if (response.ok && env.DB) {
    await env.DB.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
      .bind('lastIndexDispatch', String(now))
      .run()
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(triggerIndex(env))
  },

  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors(env) })
    }

    const ip = request.headers.get('cf-connecting-ip') || 'anon'
    if (!(await rateLimit(env, ip))) {
      return json({ error: 'rate limit' }, 429, env)
    }

    const url = new URL(request.url)
    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        return json(
          {
            ok: true,
            db: Boolean(env.DB),
            oauth: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
            github: Boolean(env.GITHUB_TOKEN),
            autoIngest: env.AUTO_INGEST === 'true',
          },
          200,
          env,
        )
      }
      if (request.method === 'GET' && url.pathname === '/search') {
        return await search(request, env)
      }
      if (request.method === 'GET' && url.pathname === '/repo') {
        return await repoInfo(request, env)
      }
      if (request.method === 'POST' && url.pathname === '/suggest') {
        return await suggest(request, env)
      }
      if (request.method === 'GET' && url.pathname === '/auth/login') {
        return await authLogin(request, env)
      }
      if (request.method === 'GET' && url.pathname === '/auth/callback') {
        return await authCallback(request, env)
      }
      if (request.method === 'GET' && url.pathname === '/auth/me') {
        return await authMe(request, env)
      }
      if (request.method === 'POST' && url.pathname === '/auth/logout') {
        return await authLogout(request, env)
      }
      if (request.method === 'GET' && url.pathname === '/me/repos') {
        return await myRepos(request, env)
      }
      if (request.method === 'GET' && url.pathname === '/me/stars') {
        return await myStars(request, env)
      }
      if (request.method === 'POST' && url.pathname === '/star') {
        return await starRepo(request, env)
      }
      if (request.method === 'POST' && url.pathname === '/translate') {
        return await translate(request, env)
      }
      if (request.method === 'POST' && url.pathname === '/admin/stats') {
        return await ingestAdminStats(request, env)
      }
      if (request.method === 'GET' && url.pathname === '/admin/stats') {
        return await adminStats(request, env)
      }
    } catch (error) {
      return json({ error: String(error) }, 500, env)
    }

    return json({ error: 'not found' }, 404, env)
  },
}
