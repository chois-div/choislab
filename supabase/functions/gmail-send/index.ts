import { createClient } from 'npm:@supabase/supabase-js@2';

const ALLOWED_ORIGINS = ['https://chois-lab.site', 'https://www.chois-lab.site'];
const MAX_BODY_CHARS = 10000;
const MAX_SENDS_PER_HOUR = 20;

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const adminEmails = (Deno.env.get('ADMIN_EMAILS') ?? 'choislab.studio@gmail.com').split(',').map((s) => s.trim().toLowerCase());
const ownAddrs = (Deno.env.get('OWN_MAIL_ADDRS') ?? 'choislab.studio@gmail.com').split(',').map((s) => normAddr(s));

const CR = String.fromCharCode(13);
const LF = String.fromCharCode(10);
const CRLF = CR + LF;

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

function bytesToBase64(bytes: Uint8Array) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function base64Url(s: string) {
  return s.split('+').join('-').split('/').join('_').split('=').join('');
}

function stripBreaks(s: string) {
  return s.split(CR).join(' ').split(LF).join(' ').trim();
}

function isAscii(s: string) {
  for (const ch of s) if (ch.charCodeAt(0) > 126 || ch.charCodeAt(0) < 32) return false;
  return true;
}

// 제목 같은 헤더의 한글은 RFC 2047 방식(=?UTF-8?B?...?=)으로 인코딩합니다. 한 조각은 75자 제한이 있어 45바이트씩 나눕니다.
function encodeHeader(value: string) {
  const s = stripBreaks(value);
  if (isAscii(s)) return s;
  const enc = new TextEncoder();
  const words: string[] = [];
  let chunk = '';
  for (const ch of s) {
    if (enc.encode(chunk + ch).length > 45) {
      words.push('=?UTF-8?B?' + bytesToBase64(enc.encode(chunk)) + '?=');
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push('=?UTF-8?B?' + bytesToBase64(enc.encode(chunk)) + '?=');
  return words.join(CRLF + ' ');
}

function wrap76(b64: string) {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join(CRLF);
}

function buildRawMessage(opts: { to: string; subject: string; inReplyTo: string; references: string; body: string }) {
  const enc = new TextEncoder();
  const text = opts.body.split(CRLF).join(LF).split(CR).join(LF).split(LF).join(CRLF);
  const headers = [
    'To: ' + stripBreaks(opts.to),
    'Subject: ' + encodeHeader(opts.subject),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  if (opts.inReplyTo) headers.push('In-Reply-To: ' + stripBreaks(opts.inReplyTo));
  if (opts.references) headers.push('References: ' + stripBreaks(opts.references));
  return headers.join(CRLF) + CRLF + CRLF + wrap76(bytesToBase64(enc.encode(text))) + CRLF;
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

type Header = { name: string; value: string };
type MetaMessage = { id: string; payload: { headers: Header[] } };

function headerOf(msg: MetaMessage, name: string) {
  const h = msg.payload.headers.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
}

function addressOf(from: string) {
  const lt = from.lastIndexOf('<');
  const gt = from.lastIndexOf('>');
  return lt >= 0 && gt > lt ? from.slice(lt + 1, gt).trim() : from.trim();
}

let sendTimes: number[] = [];

Deno.serve(async (req) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (req.method !== 'POST') return reply({ error: 'method not allowed' }, 405, origin);

  // 관리자 로그인 사용자만 보낼 수 있습니다.
  const jwt = (req.headers.get('Authorization') ?? '').split(' ')[1] ?? '';
  const { data: userData, error: userError } = await admin.auth.getUser(jwt);
  const email = userData?.user?.email?.toLowerCase() ?? '';
  if (userError || !email || !adminEmails.includes(email)) return reply({ error: 'forbidden' }, 403, origin);

  let threadId = '';
  let body = '';
  try {
    const input = await req.json();
    threadId = String(input?.thread_id ?? '');
    body = String(input?.body ?? '').trim();
  } catch (_e) {
    return reply({ error: 'bad request' }, 400, origin);
  }
  if (!threadId || threadId.length > 64) return reply({ error: 'bad request' }, 400, origin);
  if (!body) return reply({ error: 'empty body' }, 400, origin);
  if (body.length > MAX_BODY_CHARS) return reply({ error: 'body too long' }, 400, origin);

  const now = Date.now();
  sendTimes = sendTimes.filter((t) => now - t < 60 * 60 * 1000);
  if (sendTimes.length >= MAX_SENDS_PER_HOUR) return reply({ error: 'rate limited' }, 429, origin);

  // 받는 사람은 화면 입력이 아니라 DB에 저장된 문의 스레드의 상대방 주소로만 정합니다.
  const { data: thread } = await admin.from('email_threads').select('id, gmail_thread_id, subject, from_email').eq('id', threadId).maybeSingle();
  if (!thread) return reply({ error: 'thread not found' }, 404, origin);
  const to = addressOf(thread.from_email);
  if (!to || to.indexOf('@') < 0 || ownAddrs.includes(normAddr(to))) return reply({ error: 'invalid recipient' }, 400, origin);

  try {
    const token = await getAccessToken();
    const metaRes = await fetch(
      'https://gmail.googleapis.com/gmail/v1/users/me/threads/' + encodeURIComponent(thread.gmail_thread_id) +
        '?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References&metadataHeaders=From',
      { headers: { Authorization: 'Bearer ' + token } },
    );
    const meta = await metaRes.json();
    if (!metaRes.ok) throw new Error('thread lookup failed: ' + (meta.error?.message ?? metaRes.status));
    const inbound = ((meta.messages ?? []) as MetaMessage[]).filter((m) => !ownAddrs.includes(normAddr(addressOf(headerOf(m, 'From')))));
    const last = inbound.length ? inbound[inbound.length - 1] : null;
    const messageId = last ? headerOf(last, 'Message-ID') : '';
    const refs = last ? headerOf(last, 'References') : '';

    const base = (thread.subject ?? '').trim();
    const subject = base.toLowerCase().startsWith('re:') ? base : 'Re: ' + base;
    const raw = buildRawMessage({ to, subject, inReplyTo: messageId, references: (refs + ' ' + messageId).trim(), body });

    const sendRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw: base64Url(bytesToBase64(new TextEncoder().encode(raw))), threadId: thread.gmail_thread_id }),
    });
    const sent = await sendRes.json();
    if (!sendRes.ok) throw new Error('send failed: ' + (sent.error?.message ?? sendRes.status));

    sendTimes.push(now);
    await admin.from('email_threads').update({ status: 'replied', last_direction: 'out', last_message_at: new Date().toISOString() }).eq('id', thread.id);
    return reply({ ok: true, to, subject, gmail_message_id: sent.id }, 200, origin);
  } catch (e) {
    console.error(e);
    return reply({ ok: false, error: 'send failed' }, 502, origin);
  }
});
