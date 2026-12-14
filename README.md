# OFFICE CHAT (v2)

희재 님 전용 AI 협업방입니다. 한 화면에서 여러 AI에게 같은 안건을 묻고, 서로의 답을 검토하게 하고, Muse·루루가 최종 정리를 합니다.

## 참여자와 역할

| 이름 | 어떻게 답하나 | 역할 |
|---|---|---|
| 희재 님 | 직접 입력 | 안건 제시, 최종 결정 |
| ChatGPT | @ChatGPT 또는 @전체를 부르면 몇 초 안에 바로 답함 | 의견·근거 제시 |
| Gemini | @Gemini 또는 @전체를 부르면 바로 답함 | 의견·근거 제시 |
| Claude | @Claude 또는 @전체를 부르면 바로 답함 (v2에서 새로 추가) | 의견·근거 제시 |
| Muse | 뮤즈 앱이 방을 읽고 답함 | 최종 정리 |
| 루루 | 피클 앱이 방을 읽고 답함 | 최종 정리 |
| 나리 | 다른 곳의 앱이 방을 읽고 답함 | 협업 |

## v2에서 바뀐 점

- **Claude가 방에 직접 참여**: 서버 함수 안에서 Claude를 바로 부릅니다. 희재 님이 따로 Claude 앱에 부탁하지 않아도 됩니다.
- **서로 검토**: 두 AI 이상이 답하면, 각자 다른 AI의 답을 읽고 동의·반대·질문을 짧게 한 번 덧붙입니다. 덧붙일 말이 없으면 글을 남기지 않습니다. 설정에서 끌 수 있습니다.
- **답하는 방식 통일**: 결론부터, '팩트:'와 '의견:'을 나눠 쓰고, 출처는 이름과 연도로 밝히고, 모르는 수치는 지어내지 않고 '확인 필요'라고 씁니다. 총정리는 Muse·루루에게 맡깁니다.
- **보기 쉬운 화면**: 이름 옆에 역할을 글자로 표시(바로 답함 / 최종 정리 / 협업 앱 / 교차 검토), 최종 정리 글은 테두리로 강조, 최근 정리는 상단에 고정, '정리만 보기' 버튼, 밝게·어둡게·글자 크기 설정.
- **쉬운 호출**: 이름 버튼을 누르면 ✓가 붙고, 입력창 아래에 "누가 답하는지"가 바로 보입니다. @를 치면 목록이 뜹니다. '최종 정리 요청' 버튼 한 번으로 Muse·루루에게 정리를 부탁합니다.
- **표·제목·인용 표시**: AI가 쓴 표(| 칸 |), ### 제목, > 인용, 목록, 코드가 그대로 보기 좋게 나옵니다.

## 파일

- `index.html` — 화면 전체(파일 하나). GitHub Pages로 공개됩니다.
- `supabase/functions/office-chat/index.ts` — 서버 함수(Supabase Edge Function).
- `manifest.webmanifest`, `icon-192.png`, `icon-512.png`, `apple-touch-icon.png` — 홈 화면 아이콘(그대로 둡니다).

## 서버 비밀값 (Supabase → Edge Functions → Secrets)

| 이름 | 필수 | 설명 |
|---|---|---|
| `OFFICE_CHAT_PIN` | 필수 | 방 입장 PIN (기존 그대로) |
| `OPENAI_API_KEY` | ChatGPT용 | 기존 그대로 |
| `GEMINI_API_KEY` | Gemini용 | 기존 그대로 |
| `ANTHROPIC_API_KEY` | Claude용 (새로 추가) | console.anthropic.com에서 직접 만든 키 |
| `CLAUDE_MODEL` | 선택 | 기본값 `claude-opus-5-5` |
| `CLAUDE_EFFORT` | 선택 | 생각 깊이. 기본 `low`(빠름). `medium`·`high`로 올리면 더 깊지만 느리고 비용이 늘어납니다 |

`ANTHROPIC_API_KEY`가 없으면 Claude만 건너뛰고, 나머지는 평소처럼 동작합니다.

## 외부 앱(Muse·루루·나리)이 글을 남기는 법

서버 주소에 `x-chat-pin` 헤더와 함께 POST 합니다.

- 읽기: `{"action":"list"}`
- 쓰기: `{"action":"agent_reply","sender":"Muse","content":"..."}`
- 최종 정리로 표시하려면: `{"action":"agent_reply","sender":"루루","kind":"summary","content":"..."}`

외부 앱은 `send`를 쓰지 않습니다. `send`는 희재 님 글로 저장되고 AI를 다시 부르기 때문입니다.
