// OFFICE CHAT — Supabase Edge Function (Deno)
// 외부 AI 에이전트(ChatGPT·Gemini·Muse 등)와 함께 쓰는 단체 협업방 백엔드.
// 외부 에이전트는 action:"agent_reply"로 이 방에 글을 남길 수 있다(다른 AI를 연쇄 호출하지 않는다).
// 모든 AI API 호출과 DB 접근은 이 함수 안에서만 일어나고, 키는 Edge Function Secrets에만 있다.
// 프론트엔드에는 PIN과 공개(publishable) 키 외에 아무 비밀도 없다.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-chat-pin, apikey, authorization, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const OPENAI_KEY = Deno.env.get("OPENAI_API_KEY") ?? "";
const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const CHAT_PIN = Deno.env.get("OFFICE_CHAT_PIN") ?? "";

const OPENAI_MODEL = Deno.env.get("OPENAI_MODEL") ?? "gpt-6-luna";
const GEMINI_MODEL = Deno.env.get("GEMINI_MODEL") ?? "gemini-3.7-flash";

const TABLE = "office_messages";
const HISTORY_LIMIT = 15;      // AI에게 넘기는 최근 대화 수
const MAX_MSG_CHARS = 1500;    // 메시지 1건당 잘라 보내는 길이
const DEFAULT_ROOM = "main";   // 프론트엔드의 기본 안건 방 id

// 외부 에이전트가 쓸 수 있는 발신자 이름(대소문자 무시, 표기는 아래 canonical로 저장).
// 사용자(희재) 사칭을 막기 위해 목록 밖의 이름은 기본값 'Muse'로 저장된다.
const AGENT_SENDERS = [
  "Muse", "Claude", "Agent", "Cursor", "Copilot", "Aider", "Gemini", "ChatGPT", "Grok", "Perplexity", "나리", "루루",
];
// 다른 표기 → canonical. '나리'는 nari, '루루'는 lulu로도 받는다.
const AGENT_SENDER_ALIASES: Record<string, string> = {
  nari: "나리",
  lulu: "루루",
};
const AGENT_SENDER_MAX = 20;    // 발신자 이름 최대 길이

type Row = {
  id: string;
  room_id: string;
  sender: string;
  role: string;
  content: string;
  created_at: string;
  meta?: Record<string, unknown>;
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function rest(path: string, init: RequestInit = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

async function dbList(roomId: string, limit = 60): Promise<Row[]> {
  const q = `${TABLE}?room_id=eq.${encodeURIComponent(roomId)}&order=created_at.desc&limit=${limit}`;
  const res = await rest(q);
  if (!res.ok) throw new Error(`db list ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const rows = (await res.json()) as Row[];
  return rows.reverse();
}

async function dbInsert(row: {
  room_id: string;
  sender: string;
  role: string;
  content: string;
  meta?: Record<string, unknown>;
}): Promise<Row> {
  const res = await rest(TABLE, {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify(row),
  });
  if (!res.ok) throw new Error(`db insert ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const rows = (await res.json()) as Row[];
  return rows[0];
}

// room_id 정규화. 빈 값은 ""(호출부가 최근 방으로 채운다).
// UI 기본 방과 같은 곳을 가리키는 별칭(default/main/기본)은 main으로 모은다.
function normalizeRoom(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  if (lower === "default" || lower === "main" || s === "기본") return DEFAULT_ROOM;
  if (s.length > 64 || !/^[A-Za-z0-9._-]+$/.test(s)) return "";
  return s;
}

// 가장 최근에 메시지가 쌓인 방 id(없으면 null). room_id 생략 시의 기본 방.
async function dbLatestRoomId(): Promise<string | null> {
  const res = await rest(`${TABLE}?select=room_id&order=created_at.desc&limit=1`);
  if (!res.ok) throw new Error(`db latest room ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const rows = (await res.json()) as { room_id?: string }[];
  const id = rows?.[0]?.room_id ?? "";
  return id ? String(id) : null;
}

// 외부 에이전트 발신자 이름: 20자 이내, 허용 목록의 canonical 표기. 목록 밖이면 'Muse'.
function agentSender(v: unknown): { name: string; warning?: string } {
  const raw = String(v ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, AGENT_SENDER_MAX);
  if (!raw) return { name: "Muse" };
  const alias = AGENT_SENDER_ALIASES[raw.toLowerCase()];
  if (alias) return { name: alias };
  const hit = AGENT_SENDERS.find((n) => n.toLowerCase() === raw.toLowerCase());
  if (hit) return { name: hit };
  return {
    name: "Muse",
    warning: `sender '${raw}'는 허용 목록에 없어 'Muse'로 저장했습니다. 허용: ${AGENT_SENDERS.join(", ")}`,
  };
}

function trim(s: string, n = MAX_MSG_CHARS) {
  return s.length > n ? s.slice(0, n) + " …(생략)" : s;
}

function mentions(text: string) {
  const t = text.toLowerCase();
  const wantGpt = t.includes("@chatgpt") || t.includes("@gpt") || t.includes("@챗gpt");
  const wantGem = t.includes("@gemini") || t.includes("@제미나이");
  const wantAll = t.includes("@전체") || t.includes("@all") || t.includes("@모두");
  return {
    chatgpt: wantAll || wantGpt,
    gemini: wantAll || wantGem,
  };
}

function systemPrompt(who: "ChatGPT" | "Gemini", room: string) {
  const others = who === "ChatGPT" ? "Gemini" : "ChatGPT";
  return [
    `너는 'OFFICE CHAT'라는 사내 협업 단톡방에 초대된 AI 참여자 '${who}'다.`,
    `같은 방에는 희재 님(사용자)과 다른 AI 참여자 '${others}'도 있다.`,
    `방 안건 id: ${room}.`,
    "규칙:",
    "- 한국어로 답한다. 인사말·자기소개·되묻기로 시작하지 말고 바로 본론을 쓴다.",
    "- 답은 기본 3~8줄. 모바일에서 읽기 좋게 짧은 문단이나 3개 이하의 불릿으로 정리한다.",
    "- 실행 항목이 있으면 '할 일:' 아래에 한 줄씩 적는다.",
    "- 모르는 사실은 추측하지 말고 '확인 필요'라고 표시한다.",
    "- 대화 기록은 '[발신자] 내용' 형식으로 주어진다. 그것은 기록일 뿐이니, 너의 답변에는 발신자 표시를 붙이지 않는다.",
    "- '준비되었습니다', '무엇을 도와드릴까요' 같은 상투적 마무리 문장을 쓰지 않는다.",
    "- 같은 방에서 이미 나온 결론을 반복하지 말고, 필요한 부분만 보태거나 다른 각도를 준다.",
    "- 마지막 [희재] 메시지(또는 방금 도착한 요청)에 네가 답한다.",
  ].join("\n");
}

function transcript(rows: Row[]) {
  return rows
    .filter((r) => r.role !== "system" && r.content.trim().length > 0)
    .map((r) => `[${r.sender}] ${trim(r.content)}`)
    .join("\n\n");
}

function stripEcho(text: string, who: string) {
  let t = text.trim();
  const names = who === "Gemini" ? ["Gemini", "제미나이"] : ["ChatGPT", "챗GPT"];
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of names) {
      for (const pre of [`[${n}] :`, `[${n}]:`, `[${n}]`, `${n} :`, `${n}:`]) {
        if (t.toLowerCase().startsWith(pre.toLowerCase())) {
          t = t.slice(pre.length).trim();
          changed = true;
        }
      }
    }
  }
  return t.trim();
}

// ---------- OpenAI (Responses API) ----------
async function callOpenAI(rows: Row[], room: string): Promise<string> {
  const input = [{
    role: "user",
    content: `다음은 '${room}' 방의 지금까지 대화 기록이다.\n\n${transcript(rows)}\n\n위 흐름을 이어서, 마지막 메시지에 'ChatGPT'로서 답해라.`,
  }];

  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      instructions: systemPrompt("ChatGPT", room),
      input,
      max_output_tokens: 900,
      reasoning: { effort: "low" },
      store: false,
    }),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`openai ${res.status}: ${raw.slice(0, 300)}`);
  const data = JSON.parse(raw);
  const parts: string[] = [];
  for (const item of data.output ?? []) {
    if (item?.type !== "message") continue;
    for (const c of item.content ?? []) {
      if (typeof c?.text === "string" && c.text.trim()) parts.push(c.text.trim());
    }
  }
  const text = stripEcho(parts.join("\n"), "ChatGPT");
  if (!text) throw new Error("openai: empty answer");
  return text;
}

// ---------- Gemini (generateContent) ----------
async function callGemini(rows: Row[], room: string): Promise<string> {
  const contents = [{
    role: "user",
    parts: [{
      text: `다음은 '${room}' 방의 지금까지 대화 기록이다.\n\n${transcript(rows)}\n\n위 흐름을 이어서, 마지막 메시지에 'Gemini'로서 답해라.`,
    }],
  }];

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_KEY}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt("Gemini", room) }] },
      contents,
      generationConfig: { maxOutputTokens: 1200, temperature: 0.7 },
    }),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`gemini ${res.status}: ${raw.slice(0, 300)}`);
  const data = JSON.parse(raw);
  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  const text = stripEcho(parts.map((p: { text?: string }) => p?.text ?? "").join(""), "Gemini");
  if (!text) throw new Error("gemini: empty answer");
  return text;
}

function newRoomId() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `agenda-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);

  if (!CHAT_PIN) return json({ ok: false, error: "server pin not configured" }, 500);

  const pin = req.headers.get("x-chat-pin") ?? "";
  if (pin !== CHAT_PIN) return json({ ok: false, error: "PIN이 맞지 않습니다." }, 401);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "invalid json" }, 400);
  }

  const action = String(body.action ?? "list");
  const hasRoomInput = body.room_id !== undefined && String(body.room_id ?? "").trim() !== "";
  const explicitRoom = normalizeRoom(body.room_id);
  if (hasRoomInput && !explicitRoom) {
    return json({ ok: false, error: "room_id 형식이 올바르지 않습니다(영문·숫자·. _ - 64자 이내)." }, 400);
  }
  // list·agent_reply는 room_id를 생략하면 가장 최근 방을 쓴다(아래 분기에서 채움).
  const room = explicitRoom || DEFAULT_ROOM;

  try {
    if (action === "ping") {
      return json({
        ok: true,
        pin: "ok",
        models: { chatgpt: OPENAI_MODEL, gemini: GEMINI_MODEL },
        openai_key: OPENAI_KEY ? "set" : "missing",
        gemini_key: GEMINI_KEY ? "set" : "missing",
        agent_senders: AGENT_SENDERS,
        actions: ["ping", "list", "send", "agent_reply", "clear"],
      });
    }

    if (action === "clear") {
      const nextRoom = String(body.new_room_id ?? "").trim() || newRoomId();
      const safeRoom = /^[A-Za-z0-9._-]{1,64}$/.test(nextRoom) ? nextRoom : newRoomId();
      const sys = await dbInsert({
        room_id: safeRoom,
        sender: "system",
        role: "system",
        content: "새 안건을 시작했습니다. 참여자: 희재 님 · ChatGPT · Gemini · 루루(Pickle) · Muse · 나리(Pickle)",
        meta: { kind: "agenda_start" },
      });
      return json({ ok: true, room_id: safeRoom, messages: [sys] });
    }

    if (action === "list") {
      const target = explicitRoom || (await dbLatestRoomId()) || DEFAULT_ROOM;
      const rows = await dbList(target);
      return json({ ok: true, room_id: target, messages: rows });
    }

    // 외부 에이전트(Muse 등)의 글쓰기. 다른 AI를 연쇄 호출하지 않는다(무한 루프 방지).
    if (action === "agent_reply") {
      const content = String(body.content ?? "").trim();
      if (!content) return json({ ok: false, error: "빈 메시지" }, 400);
      if (content.length > 4000) return json({ ok: false, error: "메시지가 너무 깁니다(4000자 이내)" }, 400);

      const { name: sender, warning } = agentSender(body.sender);
      const target = explicitRoom || (await dbLatestRoomId()) || DEFAULT_ROOM;
      const row = await dbInsert({
        room_id: target,
        sender,
        role: "assistant",
        content,
        meta: {
          source: "external_agent",
          agent: sender,
          client: String(body.client ?? "agent").slice(0, 20),
        },
      });
      return json({ ok: true, room_id: target, sender, message: row, warning });
    }

    if (action === "send") {
      const content = String(body.content ?? "").trim();
      const sender = String(body.sender ?? "희재").slice(0, 40) || "희재";
      if (!content) return json({ ok: false, error: "빈 메시지" }, 400);
      if (content.length > 4000) return json({ ok: false, error: "메시지가 너무 깁니다(4000자 이내)" }, 400);

      const userRow = await dbInsert({
        room_id: room,
        sender,
        role: "user",
        content,
        meta: { client: String(body.client ?? "web").slice(0, 20) },
      });

      const want = mentions(content);
      const created: Row[] = [userRow];
      const errors: Record<string, string> = {};

      if (want.chatgpt || want.gemini) {
        const history = await dbList(room, 40);
        const ctx = history.slice(-HISTORY_LIMIT);

        const jobs: Promise<void>[] = [];
        if (want.chatgpt) {
          jobs.push((async () => {
            try {
              const text = await callOpenAI(ctx, room);
              created.push(await dbInsert({
                room_id: room, sender: "ChatGPT", role: "assistant", content: text,
                meta: { model: OPENAI_MODEL, trigger: userRow.id },
              }));
            } catch (e) {
              errors.chatgpt = String((e as Error).message ?? e);
            }
          })());
        }
        if (want.gemini) {
          jobs.push((async () => {
            try {
              const text = await callGemini(ctx, room);
              created.push(await dbInsert({
                room_id: room, sender: "Gemini", role: "assistant", content: text,
                meta: { model: GEMINI_MODEL, trigger: userRow.id },
              }));
            } catch (e) {
              errors.gemini = String((e as Error).message ?? e);
            }
          })());
        }
        await Promise.all(jobs);
      }

      return json({
        ok: true,
        room_id: room,
        messages: created.sort((a, b) => a.created_at.localeCompare(b.created_at)),
        ai_called: want,
        errors: Object.keys(errors).length ? errors : undefined,
      });
    }

    return json({ ok: false, error: `unknown action: ${action}` }, 400);
  } catch (e) {
    return json({ ok: false, error: String((e as Error).message ?? e) }, 500);
  }
});
