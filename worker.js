/**
 * MCAddon Studio - Discord proxy (Cloudflare Worker, module syntax)
 *
 * Why: a Discord webhook URL is a password. Keep it here, as a Worker secret, and let the
 * web app talk to this Worker instead of to Discord.
 *
 * Request (multipart/form-data, POST):
 *   payload_json   required  Discord message JSON (embeds, username, ...)
 *   files[0]       optional  pack_icon.png         (PNG, up to 2 MB)
 *   files[1]       optional  <name>.mcaddon        (up to MAX_FILE_BYTES, default 10 MB)
 *   target         optional  "primary" (default) or "failure"
 *   Files are recognised by file name, so "pack_icon.png" / "*.mcaddon" work under any field name.
 *
 * Configuration (Worker settings, never in code):
 *   DISCORD_WEBHOOK_URL           secret    success webhook (required)
 *   DISCORD_FAILURE_WEBHOOK_URL   secret    failure webhook (optional, falls back to the primary one)
 *   ALLOWED_ORIGIN                variable  "*" (default) or one or more exact origins, comma separated,
 *                                           for example "https://your-name.github.io"
 *   MAX_FILE_BYTES                variable  optional, default 10485760
 */

const WEBHOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/i;
const ICON_MAX = 2 * 1024 * 1024;
const PAYLOAD_MAX = 100 * 1024;
const DEFAULT_FILE_MAX = 10 * 1024 * 1024;
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export default {
  async fetch(request, env) {
    const cors = corsFor(request, env);
    const reply = (status, body, extra = {}) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors.headers, ...extra },
      });

    if (request.method === 'OPTIONS') {
      if (!cors.allowed) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: { ...cors.headers, 'Access-Control-Max-Age': '86400' } });
    }
    if (!cors.allowed) return reply(403, { ok: false, error: 'This origin is not allowed.' });
    if (request.method === 'GET') return reply(200, { ok: true, service: 'mcaddon-discord-proxy' });
    if (request.method !== 'POST') return reply(405, { ok: false, error: 'Use POST.' }, { Allow: 'POST, OPTIONS, GET' });

    const fileMax = Number(env.MAX_FILE_BYTES) > 0 ? Number(env.MAX_FILE_BYTES) : DEFAULT_FILE_MAX;
    const type = request.headers.get('Content-Type') || '';
    if (!/^multipart\/form-data/i.test(type)) return reply(415, { ok: false, error: 'Send multipart/form-data.' });
    const declared = Number(request.headers.get('Content-Length'));
    if (declared && declared > fileMax + ICON_MAX + PAYLOAD_MAX + 64 * 1024) return reply(413, { ok: false, error: 'The request is too large.' });

    let form;
    try { form = await request.formData(); } catch (_) { return reply(400, { ok: false, error: 'Could not read the form data.' }); }

    /* payload */
    const rawPayload = form.get('payload_json');
    if (typeof rawPayload !== 'string' || !rawPayload) return reply(400, { ok: false, error: 'payload_json is required.' });
    if (rawPayload.length > PAYLOAD_MAX) return reply(413, { ok: false, error: 'payload_json is too large.' });
    let payload;
    try { payload = JSON.parse(rawPayload); } catch (_) { return reply(400, { ok: false, error: 'payload_json is not valid JSON.' }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return reply(400, { ok: false, error: 'payload_json must be an object.' });

    /* files, recognised by name */
    let icon = null, addon = null;
    for (const [field, value] of form.entries()) {
      if (typeof value === 'string') continue;
      const name = String(value.name || '');
      if (name === 'pack_icon.png' || field === 'pack_icon.png') icon = value;
      else if (/\.mcaddon$/i.test(name) || field === 'mcaddon') addon = value;
    }
    if (icon) {
      if (icon.size > ICON_MAX) return reply(413, { ok: false, error: 'pack_icon.png is over 2 MB.' });
      const head = new Uint8Array(await icon.slice(0, 8).arrayBuffer());
      if (PNG_SIG.some((b, i) => head[i] !== b)) return reply(400, { ok: false, error: 'pack_icon.png is not a PNG image.' });
    }
    if (addon && addon.size > fileMax) return reply(413, { ok: false, error: `The .mcaddon is over the ${Math.round(fileMax / 1048576)} MB limit. Send the release link instead.` });

    /* webhook, chosen by target and kept server side */
    const target = String(form.get('target') || 'primary') === 'failure' ? 'failure' : 'primary';
    const hook = target === 'failure' ? (env.DISCORD_FAILURE_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL) : env.DISCORD_WEBHOOK_URL;
    if (!hook || !WEBHOOK_RE.test(hook)) return reply(500, { ok: false, error: 'The Worker has no valid Discord webhook configured.' });

    /* rebuild the message from an allow-list so callers cannot ping everyone */
    const out = sanitize(payload, { hasIcon: !!icon, hasAddon: !!addon, addonName: addon ? cleanName(addon.name) : '' });
    const fd = new FormData();
    fd.append('payload_json', JSON.stringify(out));
    if (icon) fd.append('files[0]', new Blob([await icon.arrayBuffer()], { type: 'image/png' }), 'pack_icon.png');
    if (addon) fd.append(icon ? 'files[1]' : 'files[0]', new Blob([await addon.arrayBuffer()], { type: 'application/octet-stream' }), cleanName(addon.name));

    let res;
    try { res = await fetch(hook + '?wait=true', { method: 'POST', body: fd }); }
    catch (_) { return reply(502, { ok: false, error: 'Could not reach Discord.' }); }

    if (res.ok) return reply(200, { ok: true, status: res.status, attached: !!addon });
    let detail = '';
    try { const j = await res.json(); detail = String(j.message || '').slice(0, 200); } catch (_) { /* not json */ }
    if (res.status === 429) {
      const wait = res.headers.get('Retry-After') || '5';
      return reply(429, { ok: false, error: 'Discord is rate limiting this webhook.', retryAfter: Number(wait) || 5 }, { 'Retry-After': wait });
    }
    return reply(502, { ok: false, status: res.status, error: detail || 'Discord refused the message.' });
  },
};

function corsFor(request, env) {
  const origin = request.headers.get('Origin') || '';
  const list = String(env.ALLOWED_ORIGIN || '*').split(',').map(s => s.trim()).filter(Boolean);
  const any = list.includes('*');
  const allowed = any || (origin !== '' && list.includes(origin));
  const headers = {
    'Access-Control-Allow-Origin': any ? '*' : (allowed ? origin : 'null'),
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
  return { allowed, headers };
}

function cleanName(name) {
  const base = String(name || 'addon.mcaddon').replace(/[^\w.\- ]+/g, '_').slice(0, 100);
  return /\.mcaddon$/i.test(base) ? base : base + '.mcaddon';
}

function sanitize(p, { hasIcon, hasAddon, addonName }) {
  const out = {};
  if (typeof p.username === 'string') out.username = p.username.slice(0, 80);
  if (typeof p.avatar_url === 'string' && /^https:\/\/\S+$/i.test(p.avatar_url)) out.avatar_url = p.avatar_url.slice(0, 500);
  if (typeof p.content === 'string' && p.content) out.content = p.content.slice(0, 2000);
  const roles = Array.isArray(p.allowed_mentions && p.allowed_mentions.roles)
    ? p.allowed_mentions.roles.filter(r => /^\d{15,25}$/.test(String(r))).map(String).slice(0, 3) : [];
  out.allowed_mentions = { parse: [], roles };
  out.embeds = (Array.isArray(p.embeds) ? p.embeds : []).slice(0, 10).map(e => {
    const embed = { ...e };
    if (embed.thumbnail && typeof embed.thumbnail.url === 'string' && embed.thumbnail.url.startsWith('attachment://') && !hasIcon) delete embed.thumbnail;
    if (embed.image && typeof embed.image.url === 'string' && embed.image.url.startsWith('attachment://') && !hasIcon) delete embed.image;
    delete embed.video; delete embed.provider;
    return embed;
  });
  const attachments = [];
  if (hasIcon) attachments.push({ id: 0, filename: 'pack_icon.png' });
  if (hasAddon) attachments.push({ id: hasIcon ? 1 : 0, filename: addonName });
  if (attachments.length) out.attachments = attachments;
  return out;
}
