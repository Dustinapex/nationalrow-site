// /api/lead — the one place every lead form on nationalrow.com sends to.
//
// What it does, in order:
//   1. Reads the form (normal forms, background "AJAX" forms and JSON all work).
//   2. Hidden trap fields (_honey / website) filled in?  -> a bot. Pretend success, send nothing.
//   3. If the form carried a Cloudflare Turnstile token, checks it on the server.
//   4. Basic sanity: needs a phone or an email that looks real.
//   5. Emails the lead through Resend from leads@nationalrow.com to info@nationalrow.com,
//      cc Dustin and Chris. Reply-To is the person who filled in the form.
//   6. If Resend is not set up yet or fails, falls back to FormSubmit so a lead is never dropped.
//   7. Every lead is also written to the Vercel function log, so it can be recovered
//      even if both email routes fail.
//
// Vercel environment variables:
//   RESEND_API_KEY        (required for Resend)  — created in the Resend dashboard
//   RESEND_FROM           (optional)             — default "National ROW Leads <leads@nationalrow.com>"
//   TURNSTILE_SECRET_KEY  (optional)             — only used when a form sends a Turnstile token

const SITE = 'https://nationalrow.com';
const PHONE = '(469) 484-7960';
const DEFAULT_THANKS = '/thank-you/';
const ALLOWED_HOSTS = ['nationalrow.com', 'www.nationalrow.com'];
const TO = ['info@nationalrow.com'];
const CC = ['dustin@apexfreedomfund.com', 'chris@apexfreedomfund.com'];
const FORMSUBMIT = 'https://formsubmit.co/ajax/info@nationalrow.com';
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
// Fields that are plumbing, not lead information.
const HIDDEN = new Set(['_honey', 'website', '_next', '_captcha', '_subject', '_template', '_cc', 'cf-turnstile-response']);

async function readForm(request) {
  const type = (request.headers.get('content-type') || '').toLowerCase();
  const out = [];
  if (type.includes('application/json')) {
    const obj = await request.json();
    for (const [k, v] of Object.entries(obj || {})) {
      if (Array.isArray(v)) v.forEach((x) => out.push([k, String(x)]));
      else if (v !== null && v !== undefined) out.push([k, String(v)]);
    }
  } else {
    const fd = await request.formData();
    for (const [k, v] of fd.entries()) if (typeof v === 'string') out.push([k, v]);
  }
  return out.map(([k, v]) => [String(k).slice(0, 80), String(v).slice(0, 5000)]).slice(0, 80);
}

const first = (pairs, ...keys) => {
  for (const key of keys) {
    const hit = pairs.find(([k, v]) => k === key && v.trim() !== '');
    if (hit) return hit[1].trim();
  }
  return '';
};

function wantsJson(request) {
  const accept = (request.headers.get('accept') || '').toLowerCase();
  const type = (request.headers.get('content-type') || '').toLowerCase();
  return accept.includes('application/json') || type.includes('application/json');
}

function safeNext(pairs) {
  try {
    const u = new URL(first(pairs, '_next'), SITE);
    if (ALLOWED_HOSTS.includes(u.hostname)) return u.pathname + u.search;
  } catch (e) {}
  return DEFAULT_THANKS;
}

function reply(request, ok, message, pairs) {
  if (wantsJson(request)) {
    return new Response(JSON.stringify(ok ? { success: 'true' } : { success: 'false', message }), {
      status: ok ? 200 : 400,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  }
  if (ok) return new Response(null, { status: 303, headers: { location: safeNext(pairs) } });
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>We couldn't send that</title>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 16px;line-height:1.5">
<h1 style="font-size:22px">We couldn't send your request</h1>
<p>${message}</p>
<p>Please go back and try again, or call or text <a href="tel:+14694847960">${PHONE}</a> and we'll take your details.</p>
<p><a href="javascript:history.back()">&larr; Go back</a></p></body>`;
  return new Response(html, { status: 400, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const label = (k) => k.replace(/_es$/, ' (ES)').replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

function phoneOk(v) {
  let d = v.replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  return d.length === 10 && /^[2-9]\d{2}[2-9]\d{6}$/.test(d) && !/^(\d)\1{9}$/.test(d);
}
const emailOk = (v) => /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(v);

async function verifyTurnstile(token, ip) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return { ok: true, why: 'no-secret-configured' };
  const body = new URLSearchParams({ secret, response: token });
  if (ip) body.set('remoteip', ip);
  try {
    const d = await (await fetch(SITEVERIFY, { method: 'POST', body })).json();
    if (!d.success) return { ok: false, why: (d['error-codes'] || []).join(',') || 'failed' };
    return { ok: true };
  } catch (e) {
    return { ok: true, why: 'siteverify-unreachable' }; // don't lose a lead because Cloudflare blinked
  }
}

async function sendResend(subject, html, text, replyTo) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { ok: false, why: 'no RESEND_API_KEY' };
  const payload = {
    from: process.env.RESEND_FROM || 'National ROW Leads <leads@nationalrow.com>',
    to: TO, cc: CC, subject, html, text,
  };
  if (replyTo) payload.reply_to = replyTo;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const t = await r.text();
    return r.ok ? { ok: true, id: t.slice(0, 80) } : { ok: false, why: r.status + ' ' + t.slice(0, 200) };
  } catch (e) {
    return { ok: false, why: String(e) };
  }
}

async function sendFormSubmit(subject, fields) {
  const fwd = new URLSearchParams();
  fwd.set('_subject', subject);
  fwd.set('_captcha', 'false');
  fwd.set('_template', 'table');
  fwd.set('_cc', CC.join(','));
  for (const [k, v] of fields) fwd.append(k, v);
  try {
    const r = await fetch(FORMSUBMIT, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', referer: SITE + '/', origin: SITE },
      body: fwd,
    });
    const t = await r.text();
    let d = {};
    try { d = JSON.parse(t); } catch (e) {}
    return r.ok && (d.success === true || d.success === 'true') ? { ok: true } : { ok: false, why: r.status + ' ' + t.slice(0, 120) };
  } catch (e) {
    return { ok: false, why: String(e) };
  }
}

export async function POST(request) {
  let pairs;
  try {
    pairs = await readForm(request);
  } catch (e) {
    return reply(request, false, 'The form data could not be read.', []);
  }

  // Honeypot: a person never sees these fields.
  if (pairs.some(([k, v]) => (k === '_honey' || k === 'website') && v.trim() !== '')) {
    console.log('lead blocked: honeypot');
    return reply(request, true, '', pairs);
  }

  // Turnstile, only when the form sent a token.
  const token = first(pairs, 'cf-turnstile-response');
  if (token) {
    const ip = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
    const check = await verifyTurnstile(token, ip);
    if (!check.ok) {
      console.log('lead blocked: turnstile', check.why);
      return reply(request, false, 'Our automatic check could not confirm the form was sent by a person.', pairs);
    }
  }

  // Reachable by phone or email.
  const phone = first(pairs, 'phone', 'phone_es', 'telefono');
  const email = first(pairs, 'email', 'email_es', 'correo');
  if (!(phone && phoneOk(phone)) && !(email && emailOk(email))) {
    console.log('lead blocked: no valid phone or email');
    return reply(request, false, 'Please include a valid phone number or email address.', pairs);
  }

  const fields = pairs.filter(([k, v]) => !HIDDEN.has(k) && v.trim() !== '');
  const subject = (first(pairs, '_subject') || 'New case review — National ROW').slice(0, 200);
  const page = request.headers.get('referer') || '';
  const received = new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }) + ' Central';
  const rows = fields.map(([k, v]) => `<tr><td style="padding:6px 10px;border:1px solid #ddd;background:#f5f7fa;font-weight:600;vertical-align:top">${esc(label(k))}</td><td style="padding:6px 10px;border:1px solid #ddd">${esc(v).replace(/\n/g, '<br>')}</td></tr>`).join('');
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#111">
<h2 style="font-size:18px;color:#033472;margin:0 0 10px">${esc(subject)}</h2>
<p style="margin:0 0 12px">Received ${esc(received)}${page ? ` from <a href="${esc(page)}">${esc(page)}</a>` : ''}. Reply to this email to answer the person directly.</p>
<table style="border-collapse:collapse;max-width:680px">${rows}</table></div>`;
  const text = `${subject}\nReceived ${received}${page ? ' from ' + page : ''}\n\n` + fields.map(([k, v]) => `${label(k)}: ${v}`).join('\n');

  // Backup record in the Vercel function log, in case every email route fails.
  console.log('LEAD ' + JSON.stringify({ received, page, fields }));

  const replyTo = email && emailOk(email) ? email : undefined;
  const r1 = await sendResend(subject, html, text, replyTo);
  if (r1.ok) {
    console.log('lead sent via resend', r1.id);
    return reply(request, true, '', pairs);
  }
  console.error('resend failed:', r1.why);

  const r2 = await sendFormSubmit(subject + ' (backup route)', fields.concat(page ? [['page', page]] : []));
  if (r2.ok) {
    console.log('lead sent via formsubmit backup');
    return reply(request, true, '', pairs);
  }
  console.error('formsubmit backup failed:', r2.why);
  return reply(request, false, 'Our email service could not be reached right now.', pairs);
}

export function GET() {
  return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
}
