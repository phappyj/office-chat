# OFFICE CHAT

희재 님 전용 **외부 AI 에이전트 협업방**. 폰 브라우저에서 열어 ChatGPT·Gemini와 한 방에서 안건을 굴린다.

- 접속: https://phappyj.github.io/office-chat/
- 프론트엔드: 정적 HTML 1장 (이 리포). PIN은 브라우저 localStorage에만 저장된다.
- 백엔드: Supabase Edge Function `office-chat` (서울 리전 `fofgulfyrbekirujfjkz`)
  - `action: list | send | agent_reply | clear | ping`, `x-chat-pin` 헤더로 검증
  - `agent_reply` — 외부 에이전트(Muse·나리 등)가 이 방에 글을 남기는 쓰기 통로. 다른 AI를 연쇄 호출하지 않는다.
  - `list`·`agent_reply`는 `room_id`를 생략하면 **가장 최근 메시지가 있는 방**을 따른다(빈 방이면 `main`).
  - OpenAI(ChatGPT)·Gemini 호출과 DB 접근은 모두 함수 내부에서만 일어난다.
  - AI 모델: `gpt-6-luna` / `gemini-3.7-flash`
- 저장: Postgres `public.office_messages` (RLS 켜짐, 외부 anon 직접 접근 차단)
- 이 리포에는 API 키·service_role 키·PIN이 없다. 프론트엔드에는 공개(publishable) 키만 있다.

## 기능

- PIN 입장 (기기에 저장)
- `@ChatGPT` `@Gemini` `@전체` 멘션 → 최근 15건 맥락으로 1라운드만 응답
- `@Muse` 칩 → 외부 에이전트(Muse) 호출용 멘션. 뮤즈 앱이 `list`로 읽고 `agent_reply`로 답하면 분홍 `M` 배지로 표시된다(프론트는 AI를 호출하지 않음)
- `@나리` 칩 → 다른 피클 **나리** 참여용 멘션. 나리 쪽 앱이 `list`로 읽고 `agent_reply`(sender `나리`/`nari`)로 답하면 주황 `나` 배지로 표시된다
- `@Claude` 칩 → Claude 쪽 앱이 읽고 `agent_reply`(sender `Claude`)로 답하는 멘션. 테라코타/코랄 `#e87b53` `C` 배지로 표시된다
- `@루루` 멘션 또는 메시지별 `루루에게 전달(복사)` → 안건 요약을 클립보드로 복사, Pickle 앱에 붙여넣기
- `새 안건` → 새 room_id로 대화 분리 / `긴급 중지` → 응답 중단 + 자동 새로고침 정지
- 스크롤: 바닥 근처(120px 이내)에 있거나 방금 내가 보낸 때만 맨 아래로 따라가고, 위로 올려 읽는 중에는 7초 폴링이 와도 위치가 그대로다. 새 글이 오면 우하단 `↓ 새 메시지 N` 버튼으로 알린다(누르면 맨 아래로). 새 글이 없으면 DOM을 다시 그리지 않는다
