# Supabase 백엔드 (서울 리전 `fofgulfyrbekirujfjkz`)

- `schema.sql` — `public.office_messages` 테이블 + RLS. anon/authenticated 권한 회수, service_role만 접근.
- `functions/office-chat/index.ts` — Edge Function 소스. 배포본과 동일(v3 이상).
  - actions: `ping` · `list` · `send` · `agent_reply` · `clear`
  - `agent_reply` = 외부 에이전트(Muse·나리·루루 등) 글쓰기. `sender`는 20자 이내 허용 목록(Muse, Claude, Agent …, 나리, 루루)만 저장되고 그 밖은 `Muse`로 저장된다. `nari`는 `나리`, `lulu`는 `루루`로 정규화된다. 다른 AI 연쇄 호출 없음.

## 필요한 Edge Function Secrets

| 이름 | 값 |
|---|---|
| `OPENAI_API_KEY` | OpenAI 키 (Secrets에만 존재) |
| `GEMINI_API_KEY` | Gemini 키 (Secrets에만 존재) |
| `OFFICE_CHAT_PIN` | 접속 PIN (사용자에게만 전달) |
| `OPENAI_MODEL` | `gpt-6-luna` |
| `GEMINI_MODEL` | `gemini-3.7-flash` |

`SUPABASE_URL`·`SUPABASE_SERVICE_ROLE_KEY`는 런타임이 자동 주입한다.

## 재배포

```bash
curl -X POST "https://api.supabase.com/v1/projects/fofgulfyrbekirujfjkz/functions/deploy?slug=office-chat" \
  -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" \
  -F 'metadata={"entrypoint_path":"index.ts","name":"office-chat","verify_jwt":false};type=application/json' \
  -F 'file=@supabase/functions/office-chat/index.ts;type=application/typescript'
```
