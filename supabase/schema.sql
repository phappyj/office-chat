-- OFFICE CHAT: 외부 AI 에이전트 협업방 메시지 저장소
create table if not exists public.office_messages (
  id uuid primary key default gen_random_uuid(),
  room_id text not null default 'main',
  sender text not null,
  role text not null,
  content text not null default '',
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists office_messages_room_created_idx
  on public.office_messages (room_id, created_at desc);

alter table public.office_messages enable row level security;

-- 외부(anon/authenticated)는 직접 읽기/쓰기 불가. Edge Function의 service_role만 접근.
drop policy if exists office_messages_no_client_access on public.office_messages;
revoke all on public.office_messages from anon, authenticated;
