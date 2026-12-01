import { createClient } from 'npm:@supabase/supabase-js@2';

const ALLOWED_ORIGINS = ['https://chois-lab.site', 'https://www.chois-lab.site'];
const MAX_THREADS = 40;
const MAX_MESSAGES_PER_THREAD = 30;
const MAX_BODY_CHARS = 20000;
const THROTTLE_MS = 60 * 1000;
const QUERY =
  'in:inbox category:primary newer_than:30d -from:(noreply OR no-reply OR donotreply OR notifications OR mailer-daemon OR imweb.me OR accounts.google.com OR onboarding@resend.dev)';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const adminEmails = (Deno.env.get('ADMIN_EMAILS') ?? 'choislab.studio@gmail.com').split(',').map((s) => s.trim().toLowerCase());
const ownAddrs = (Deno.env.get('OWN_MAIL_ADDRS') ?? 'choislab.studio@gmail.com').split(',').map((s) => normAddr(s));

const corsHeaders = (origin: string | null) => ({
  'Access-Control-Allow-Origin': origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
  'Access-Control-Allow-Headers': 'content-type, authorization, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  Vary: 'Origin',
});

const reply = (body: unknown, status: number, origin: string | null) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders(origin), 'Content-Type': 'application/json' } });

function normAddr(addr: string) {
  const a = addr.trim().toLowerCase();
  const at = a.indexOf('@');
  if (at < 0) return a;
  let local = a.slice(0, at);
  let domain = a.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.split('.').join('');
  return local + '@' + domain;
}

function parseAddress(raw: string) {
  const s = (raw ?? '').trim();
  const lt = s.lastIndexOf('<');
  const gt = s.lastIndexOf('>');
  if (lt >= 0 && gt > lt) {
    const name = s.slice(0, lt).trim().split('"').join('');
    return { name, email: s.slice(lt + 1, gt).trim() };
  }
  return { name: '', email: s };
}

function b64urlToText(data: string) {
  let b = data.split('-').join('+').split('_').join('/');
  while (b.length % 4) b += '=';
  const bin = atob(b);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function decodeEntities(s: string) {
  return s
    .split('&nbsp;').join(' ')
    .split('&lt;').join('<')
    .split('&gt;').join('>')
    .split('&quot;').join('"')
    .split('&#39;').join("'")
    .split('&amp;').join('&');
}

function htmlToText(html: string) {
  const nl = String.fromCharCode(10);
  let out = '';
  let inTag = false;
  let tag = '';
  for (const ch of html) {
    if (ch === '<') { inTag = true; tag = ''; continue; }
    if (ch === '>' && inTag) {
      inTag = false;
      const t = tag.toLowerCase().split(' ')[0].split('/').join('');
      if (t === 'br' || t === 'p' || t === 'div' || t === 'li' || t === 'tr') out += nl;
      continue;
    }
    if (inTag) tag += ch;
    else out += ch;
  }
  return decodeEntities(out).split(nl + nl + nl).join(nl + nl).trim();
}

type Part = { mimeType?: string; filename?: string; body?: { data?: string }; parts?: Part[] };

function collectParts(part: Part, acc: { plain: string; html: string; attach: boolean }) {
  if (part.filename) acc.attach = true;
  if (part.mimeType === 'text/plain' && part.body?.data && !part.filename) acc.plain += b64urlToText(part.body.data);
  else if (part.mimeType === 'text/html' && part.body?.data && !part.filename) acc.html += b64urlToText(part.body.data);
  for (const p of part.parts ?? []) collectParts(p, acc);
}

type GmailMessage = {
  id: string;
  internalDate: string;
  snippet?: string;
  payload: Part & { headers: { name: string; value: string }[] };
};

function header(msg: GmailMessage, name: string) {
  const h = msg.payload.headers.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
}

// 수신거부 헤더가 있거나 (광고) 제목이면 광고·뉴스레터로 보고 처음부터 "무시" 상태로 넣습니다.
function isBulk(msg: GmailMessage) {
  const subject = header(msg, 'Subject').trim();
  return header(msg, 'List-Unsubscribe') !== '' || header(msg, 'Precedence').toLowerCase() === 'bulk' || subject.startsWith('(광고)');
}

async function getAccessToken() {
  const raw = Deno.env.get('GMAIL_OAUTH_B64');
  if (!raw) throw new Error('GMAIL_OAUTH_B64 secret is missing');
  const cfg = JSON.parse(atob(raw.trim()));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.client_id,
      client_secret: cfg.client_secret,
      refresh_token: cfg.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error('gmail token refresh failed: ' + (data.error ?? res.status));
  return data.access_token as string;
}

async function gmail(token: string, path: string) {
  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/' + path, { headers: { Authorization: 'Bearer ' + token } });
  const data = await res.json();
  if (!res.ok) throw new Error('gmail api failed: ' + (data.error?.message ?? res.status));
  return data;
}

async function syncOnce() {
  const token = await getAccessToken();
  const list = await gmail(token, 'threads?maxResults=' + MAX_THREADS + '&q=' + encodeURIComponent(QUERY));
  const threads: { id: string; historyId: string }[] = list.threads ?? [];
  let imported = 0;
  let updated = 0;

  for (const t of threads) {
    const { data: existing } = await admin.from('email_threads').select('id, gmail_history_id, status, message_count').eq('gmail_thread_id', t.id).maybeSingle();
    if (existing && existing.gmail_history_id === t.historyId) continue;

    const full = await gmail(token, 'threads/' + t.id + '?format=full');
    const messages: GmailMessage[] = (full.messages ?? []).slice(-MAX_MESSAGES_PER_THREAD);
    if (!messages.length) continue;

    const rows = messages.map((m) => {
      const from = parseAddress(header(m, 'From'));
      const acc = { plain: '', html: '', attach: false };
      collectParts(m.payload, acc);
      const text = (acc.plain || htmlToText(acc.html)).slice(0, MAX_BODY_CHARS);
      return {
        gmail_message_id: m.id,
        direction: ownAddrs.includes(normAddr(from.email)) ? 'out' : 'in',
        from_addr: (from.name ? from.name + ' <' + from.email + '>' : from.email).slice(0, 500),
        to_addrs: header(m, 'To').slice(0, 2000),
        subject: header(m, 'Subject').slice(0, 500),
        body_text: text,
        sent_at: new Date(Number(m.internalDate)).toISOString(),
        has_attachments: acc.attach,
        fromParsed: from,
        bulk: isBulk(m),
        snippet: decodeEntities(m.snippet ?? ''),
      };
    });

    const firstIn = rows.find((r) => r.direction === 'in') ?? rows[0];
    const last = rows[rows.length - 1];
    const prevCount = existing?.message_count ?? 0;
    let status = existing?.status ?? (firstIn.bulk ? 'ignored' : 'new');
    if (existing && last.direction === 'in' && messages.length > prevCount && !firstIn.bulk) status = 'new';
    else if (last.direction === 'out' && (status === 'new' || status === 'seen')) status = 'replied';

    const threadRow = {
      gmail_thread_id: t.id,
      gmail_history_id: t.historyId,
      subject: firstIn.subject,
      from_name: firstIn.fromParsed.name.slice(0, 200),
      from_email: firstIn.fromParsed.email.slice(0, 320) || 'unknown',
      snippet: last.snippet.slice(0, 1000),
      message_count: (full.messages ?? []).length,
      last_message_at: last.sent_at,
      last_direction: last.direction,
      status,
    };
    const { data: saved, error } = await admin.from('email_threads').upsert(threadRow, { onConflict: 'gmail_thread_id' }).select('id').single();
    if (error || !saved) throw new Error('thread upsert failed: ' + (error?.message ?? 'no row'));

    const msgRows = rows.map((r) => ({
      thread_id: saved.id,
      gmail_message_id: r.gmail_message_id,
      direction: r.direction,
      from_addr: r.from_addr,
      to_addrs: r.to_addrs,
      subject: r.subject,
      body_text: r.body_text,
      sent_at: r.sent_at,
      has_attachments: r.has_attachments,
    }));
    const { error: mErr } = await admin.from('email_messages').upsert(msgRows, { onConflict: 'gmail_message_id' });
    if (mErr) throw new Error('message upsert failed: ' + mErr.message);

    if (existing) updated++;
    else imported++;
  }
  return { threads: threads.length, imported, updated };
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (req.method !== 'POST') return reply({ error: 'method not allowed' }, 405, origin);

  // 관리자 로그인으로 호출하면 즉시 실행, 그 외(예약 실행)는 1분에 한 번만 실행합니다. 응답에 메일 내용은 없습니다.
  const jwt = (req.headers.get('Authorization') ?? '').split(' ')[1] ?? '';
  let force = false;
  if (jwt) {
    const { data } = await admin.auth.getUser(jwt);
    const email = data?.user?.email?.toLowerCase() ?? '';
    force = !!email && adminEmails.includes(email);
  }

  const { data: state } = await admin.from('email_sync_state').select('last_synced_at').eq('id', 1).maybeSingle();
  if (!force && state?.last_synced_at && Date.now() - new Date(state.last_synced_at).getTime() < THROTTLE_MS) {
    return reply({ ok: true, skipped: true }, 200, origin);
  }

  try {
    const result = await syncOnce();
    await admin.from('email_sync_state').update({ last_synced_at: new Date().toISOString(), last_error: null }).eq('id', 1);
    return reply({ ok: true, ...result }, 200, origin);
  } catch (e) {
    console.error(e);
    await admin.from('email_sync_state').update({ last_synced_at: new Date().toISOString(), last_error: String(e).slice(0, 500) }).eq('id', 1);
    return reply({ ok: false, error: 'sync failed' }, 502, origin);
  }
});
