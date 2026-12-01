-- 메일로 직접 온 문의(Gmail)를 어드민 문의함에서 보기 위한 테이블.
-- 폼 문의(inquiries)는 필수 항목과 제약이 많아 별도 테이블로 둔다.
-- 가져오기는 Edge Function(gmail-sync)이 서비스 키로 처리하므로 anon 접근은 모두 막고, 로그인한 본인만 읽는다.

create table public.email_threads (
  id uuid primary key default gen_random_uuid(),
  gmail_thread_id text not null unique,
  gmail_history_id text,
  subject text check (char_length(subject) <= 500),
  from_name text check (char_length(from_name) <= 200),
  from_email text not null check (char_length(from_email) <= 320),
  snippet text check (char_length(snippet) <= 1000),
  message_count integer not null default 0,
  last_message_at timestamptz,
  last_direction text not null default 'in' check (last_direction in ('in', 'out')),
  status text not null default 'new' check (status in ('new', 'seen', 'replied', 'hold', 'ignored')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.email_messages (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references public.email_threads (id) on delete cascade,
  gmail_message_id text not null unique,
  direction text not null check (direction in ('in', 'out')),
  from_addr text check (char_length(from_addr) <= 500),
  to_addrs text check (char_length(to_addrs) <= 2000),
  subject text check (char_length(subject) <= 500),
  body_text text check (char_length(body_text) <= 50000),
  sent_at timestamptz,
  has_attachments boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.email_sync_state (
  id integer primary key default 1 check (id = 1),
  last_synced_at timestamptz,
  last_error text
);
insert into public.email_sync_state (id) values (1);

create index email_threads_status_last_idx on public.email_threads (status, last_message_at desc);
create index email_messages_thread_idx on public.email_messages (thread_id, sent_at);

create trigger email_threads_touch before update on public.email_threads for each row execute function public.touch_updated_at();

alter table public.email_threads enable row level security;
alter table public.email_messages enable row level security;
alter table public.email_sync_state enable row level security;

revoke all on public.email_threads from anon;
revoke all on public.email_messages from anon;
revoke all on public.email_sync_state from anon;

create policy "owner reads email threads" on public.email_threads for select to authenticated using (true);
create policy "owner updates email threads" on public.email_threads for update to authenticated using (true) with check (true);
create policy "owner deletes email threads" on public.email_threads for delete to authenticated using (true);
create policy "owner reads email messages" on public.email_messages for select to authenticated using (true);
create policy "owner reads email sync state" on public.email_sync_state for select to authenticated using (true);
