-- Gmail 문의 메일을 5분마다 가져오는 예약 실행. gmail-sync 함수와 GMAIL_OAUTH_B64 시크릿이 준비된 뒤에 적용한다.
-- 함수는 로그인 없는 호출을 1분에 한 번만 실행하고, 응답에 메일 내용을 담지 않는다.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.schedule(
  'gmail-sync',
  '*/5 * * * *',
  $$select net.http_post(
    url := 'https://rtgzdjyabhclaougplrl.supabase.co/functions/v1/gmail-sync',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb
  )$$
);
