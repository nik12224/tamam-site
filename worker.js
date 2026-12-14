const EXACT_ALLOWED_ORIGINS = new Set([
  'https://tamam-site.tamam.workers.dev',
  'https://tamam-site.website.yandexcloud.net',
  'https://tamam-demos.website.yandexcloud.net'
]);

const SUBDOMAIN_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.(tamam\.workers\.dev|website\.yandexcloud\.net)$/i;
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;
const MAX_BODY_BYTES = 8192;

function getAllowedOrigin(origin) {
  if (!origin || typeof origin !== 'string') return '';
  if (EXACT_ALLOWED_ORIGINS.has(origin)) return origin;
  if (SUBDOMAIN_ORIGIN_RE.test(origin) || LOCAL_ORIGIN_RE.test(origin)) return origin;
  return '';
}

function buildCorsHeaders(origin) {
  const allowedOrigin = getAllowedOrigin(origin);
  const headers = new Headers({
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
  });
  if (allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
  }
  return { headers, allowedOrigin };
}

function jsonResponse(payload, status, extraHeaders) {
  const headers = new Headers(extraHeaders || {});
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(payload), { status, headers });
}

function cleanText(value, maxLen) {
  if (typeof value !== 'string') return '';
  const stripped = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  return stripped.slice(0, maxLen);
}

async function readJsonBody(request) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return { error: 'unsupported_content_type', status: 415 };
  }
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return { error: 'payload_too_large', status: 413 };
    }
  }
  if (!request.body) {
    return { error: 'empty_body', status: 400 };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      try { await reader.cancel(); } catch (_) {}
      return { error: 'payload_too_large', status: 413 };
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(merged);
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { error: 'invalid_json', status: 400 };
    }
    return { data };
  } catch (_) {
    return { error: 'invalid_json', status: 400 };
  }
}

async function sendTelegramNotification(env, lead) {
  const token = cleanText(env.TG_BOT_TOKEN, 200);
  const chatId = cleanText(env.TG_CHAT_ID, 64);
  if (!token || !chatId) return false;

  const lines = [
    'Новая заявка с сайта Tamam',
    `ID: ${lead.id}`,
    `Имя: ${lead.name}`,
    `Контакт: ${lead.contact}`,
    `Регион: ${lead.city}`
  ];
  if (lead.business) lines.push(`Ниша / задача: ${lead.business}`);
  if (lead.plan) lines.push(`Тариф: ${lead.plan}`);
  if (lead.calc) lines.push(`Калькулятор: ${lead.calc}`);
  if (lead.project) lines.push(`Проект: ${lead.project}`);
  if (lead.page) lines.push(`Страница: ${lead.page}`);
  if (lead.utm) lines.push(`UTM: ${lead.utm}`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
        disable_web_page_preview: true
      }),
      signal: controller.signal
    });
    return res.ok;
  } catch (err) {
    console.error(JSON.stringify({ event: 'tg_notify_error', error: String(err && err.message || err) }));
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function handleLeadPost(request, env) {
  const origin = request.headers.get('origin') || '';
  const { headers: corsHeaders, allowedOrigin } = buildCorsHeaders(origin);
  if (origin && !allowedOrigin) {
    return jsonResponse({ ok: false, error: 'origin_not_allowed' }, 403, corsHeaders);
  }

  const parsed = await readJsonBody(request);
  if (parsed.error) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status, corsHeaders);
  }
  const body = parsed.data;

  // Тихий honeypot для спам-ботов
  if (typeof body.website === 'string' && body.website.trim().length > 0) {
    return jsonResponse({ ok: true, id: 'accepted', savedToDb: false, sentToTg: false }, 200, corsHeaders);
  }

  const name = cleanText(body.name, 80);
  const contact = cleanText(body.contact, 64);
  if (name.length < 1 || contact.length < 3) {
    return jsonResponse({ ok: false, error: 'validation_failed' }, 400, corsHeaders);
  }

  const business = cleanText(body.business, 300);
  const plan = cleanText(body.plan, 120);
  const calc = cleanText(body.calc, 200);
  const project = cleanText(body.project, 120);
  const lang = cleanText(body.lang, 10) || 'ru';
  const currency = cleanText(body.currency, 10) || 'rub';
  const page = cleanText(body.page, 300);
  const utm = cleanText(body.utm, 300);

  const city = (lang === 'az' || currency === 'azn') ? 'Баку / АЗ' : 'РФ / онлайн';
  const id = crypto.randomUUID();
  const now = Date.now();

  const summaryParts = [];
  if (plan) summaryParts.push(`Тариф: ${plan}`);
  if (project) summaryParts.push(`Проект: ${project}`);
  if (calc) summaryParts.push(`Потери: ${calc}`);
  if (business) summaryParts.push(`Задача: ${business}`);
  const lastMsg = summaryParts.join(' | ').slice(0, 500);
  const extraJson = JSON.stringify({ lang, currency, project, page, utm });

  let savedToDb = false;
  if (env.DB && typeof env.DB.prepare === 'function') {
    try {
      await env.DB.prepare(
        'INSERT INTO leads (id, name, phone, city, niche, stage, approach, last_msg, pains, offer, links, extra, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(
        id,
        name,
        contact,
        city,
        business,
        'new',
        'Входящая с сайта',
        lastMsg,
        calc,
        plan,
        page,
        extraJson,
        now,
        now
      ).run();
      savedToDb = true;
    } catch (err) {
      console.error(JSON.stringify({ event: 'd1_insert_error', id, error: String(err && err.message || err) }));
    }
  }

  const sentToTg = await sendTelegramNotification(env, {
    id, name, contact, city, business, plan, calc, project, page, utm
  });

  console.log(JSON.stringify({ event: 'lead_created', id, savedToDb, sentToTg, city }));

  if (!savedToDb && !sentToTg) {
    return jsonResponse({ ok: false, error: 'delivery_failed' }, 500, corsHeaders);
  }

  return jsonResponse({ ok: true, id, savedToDb, sentToTg }, 200, corsHeaders);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/lead') {
      if (request.method === 'OPTIONS') {
        const origin = request.headers.get('origin') || '';
        const { headers, allowedOrigin } = buildCorsHeaders(origin);
        if (origin && !allowedOrigin) {
          return new Response(null, { status: 403, headers });
        }
        return new Response(null, { status: 204, headers });
      }
      if (request.method === 'POST') {
        return handleLeadPost(request, env);
      }
      return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);
    }

    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  }
};
