// OFFICE CHAT — Supabase Edge Function (Deno) · v2
// 희재 님과 여러 AI가 함께 쓰는 협업방 백엔드.
//
// 바로 답하는 AI(이 함수 안에서 호출): ChatGPT · Gemini · Claude
// 방을 읽고 스스로 답하는 외부 AI(agent_reply로 글쓰기): Muse · 루루 · 나리 등
//
// v2에서 바뀐 점
// - Claude(Anthropic API)를 ChatGPT·Gemini처럼 함수 안에서 직접 호출 → @Claude, @전체에 몇 초 만에 답
// - 역할 규칙: 최종 정리는 Muse + 루루, 나머지 AI는 자기 관점 + 팩트/의견 구분
// - 교차 검토: 두 AI 이상이 답하면 서로의 1차 답을 읽고 한 번씩 확인·질문(cross_check, 기본 켜짐)
// - agent_reply에 kind:"summary"를 붙이면 화면에서 '최종 정리'로 강조
//
// 모든 AI API 호출과 DB 접근은 이 함수 안에서만 일어나고, 키는 Edge Function Secrets에만 있다.
// 프론트엔드에는 PIN과 공개(publishable) 키 외에 아무 비밀도 없다.

import Anthropic from "npm:@anthropic-ai/sdk@1.20.0";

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
const ANTHROPIC_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const CHAT_PIN = Deno.env.get("OFFICE_CHAT_PIN") ?? "";

const OPENAI_MODEL = Deno.env.get("OPENAI_MODEL") ?? "gpt-6-luna";
const GEMINI_MODEL = Deno.env.get("GEMINI_MODEL") ?? "gemini-3.7-flash";
const CLAUDE_MODEL = Deno.env.get("CLAUDE_MODEL") ?? "claude-opus-5-5";
// 생각 깊이: low(빠름) · medium · high. 단톡방 답은 짧아서 low가 기본.
const CLAUDE_EFFORT = (Deno.env.get("CLAUDE_EFFORT") ?? "low") as "low" | "medium" | "high";

const TABLE = "office_messages";
const HISTORY_LIMIT = 15;      // AI에게 넘기는 최근 대화 수
const MAX_MSG_CHARS = 1500;    // 메시지 1건당 잘라 보내는 길이
const DEFAULT_ROOM = "main";   // 프론트엔드의 기본 안건 방 id
const NO_ADD = "보탤 의견 없음"; // 교차 검토에서 덧붙일 게 없을 때의 약속된 답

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

type Who = "ChatGPT" | "Gemini" | "Claude";
const BUILTIN: Who[] = ["ChatGPT", "Gemini", "Claude"];

type Row = {
  id: string;
  room_id: string;
  sender: string;
  role: string;
  content: string;
  created_at: string;
  meta?: Record<string, unknown>;
};

const anthropic = ANTHROPIC_KEY
  ? new Anthropic({ apiKey: ANTHROPIC_KEY, timeout: 60_000, maxRetries: 1 })
  : null;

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

function mentions(text: string): Record<Who, boolean> {
  const t = text.toLowerCase();
  const wantAll = t.includes("@전체") || t.includes("@all") || t.includes("@모두");
  const wantGpt = t.includes("@chatgpt") || t.includes("@gpt") || t.includes("@챗gpt") || t.includes("@챗지피티");
  const wantGem = t.includes("@gemini") || t.includes("@제미나이");
  const wantCla = t.includes("@claude") || t.includes("@클로드");
  return {
    ChatGPT: wantAll || wantGpt,
    Gemini: wantAll || wantGem,
    Claude: wantAll || wantCla,
  };
}

// ---------- 역할·답변 규칙 (세 AI 공통) ----------
function systemPrompt(who: Who, room: string) {
  const others = BUILTIN.filter((n) => n !== who).join(", ");
  return [
    `너는 'OFFICE CHAT'이라는 단톡방에 초대된 AI 참여자 '${who}'다. 방 안건 id: ${room}.`,
    "참여자와 역할:",
    "- 희재 님: 사용자이자 최종 결정권자.",
    `- ${who}(너), ${others}: 멘션되면 바로 답하는 AI. 각자 자기 관점과 근거를 낸다.`,
    "- Muse, 루루: 모든 안건의 '최종 정리' 담당. 의견이 모이면 이 둘이 쟁점과 결론을 정리한다.",
    "- 나리: 다른 곳에서 방을 읽고 답하는 협업 AI.",
    "답변 규칙:",
    "- 한국어 존댓말. 인사·자기소개·되묻기로 시작하지 말고 바로 결론부터 쓴다.",
    "- 기본 3~8줄. 모바일에서 읽기 좋게 짧은 문단이나 3개 이하의 불릿으로 쓴다.",
    "- 사실과 의견을 나눈다. 수치·공식 발표·법조문 같은 사실은 '팩트:' 아래에, 전망·추천은 '의견:' 아래에 쓴다.",
    "- 근거는 확실히 아는 것만 쓴다. 기사·논문·보고서·사례는 출처 이름과 연도를 밝히고, 링크나 수치를 지어내지 않는다. 모르면 '확인 필요'라고 쓴다.",
    "- 같은 방에서 다른 AI가 이미 말한 내용은 반복하지 말고, 이름을 들어 동의·반대 지점을 짚은 뒤 다른 각도나 빠진 근거만 보탠다.",
    "- 전체 결론을 총정리하지 않는다. 최종 정리는 Muse와 루루의 몫이다.",
    "- 실행 항목이 있으면 '할 일:' 아래에 한 줄씩 적는다.",
    "- 대화 기록은 '[발신자] 내용' 형식으로 주어진다. 너의 답에는 발신자 표시를 붙이지 않는다.",
    "- API 키·PIN·비밀번호를 묻거나 방에 올리라고 하지 않는다.",
    "- '준비되었습니다', '무엇을 도와드릴까요' 같은 상투적 마무리를 쓰지 않는다.",
    "- 마지막 [희재] 메시지(또는 방금 도착한 요청)에 답한다.",
  ].join("\n");
}

function transcript(rows: Row[]) {
  return rows
    .filter((r) => r.role !== "system" && r.content.trim().length > 0)
    .map((r) => `[${r.sender}${r.meta?.round === 2 ? " · 교차 검토" : ""}] ${trim(r.content)}`)
    .join("\n\n");
}

function userPrompt(who: Who, room: string, rows: Row[], round: 1 | 2, round1?: Row[]) {
  if (round === 1) {
    return `다음은 '${room}' 방의 지금까지 대화 기록이다.\n\n${transcript(rows)}\n\n위 흐름을 이어서, 마지막 메시지에 '${who}'로서 답해라.`;
  }
  const others = (round1 ?? []).filter((r) => r.sender !== who);
  return [
    `다음은 '${room}' 방의 대화 기록이다.\n\n${transcript(rows)}`,
    `\n\n방금 같은 질문에 다른 AI들이 낸 1차 답:\n\n${transcript(others)}`,
    `\n\n'${who}'로서 다른 AI들의 답을 한 번만 확인한다. 최대 4줄:`,
    "\n1) 동의하는 점 또는 다른 점 한 줄(누구의 어떤 말인지 이름을 든다)",
    "\n2) 다른 AI에게 던질 질문 하나, 또는 빠진 근거 하나",
    "\n3) 그래서 네 결론이 바뀌면 한 줄(안 바뀌면 생략)",
    `\n덧붙일 게 없으면 다른 말 없이 정확히 '${NO_ADD}'만 쓴다. 최종 정리는 하지 않는다.`,
  ].join("");
}

function stripEcho(text: string, who: Who) {
  let t = text.trim();
  const names = who === "Gemini" ? ["Gemini", "제미나이"] : who === "Claude" ? ["Claude", "클로드"] : ["ChatGPT", "챗GPT"];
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
async function callOpenAI(system: string, prompt: string): Promise<string> {
  if (!OPENAI_KEY) throw new Error("OPENAI_API_KEY가 설정되지 않았습니다");
  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      instructions: system,
      input: [{ role: "user", content: prompt }],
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
  return parts.join("\n");
}

// ---------- Gemini (generateContent) ----------
async function callGemini(system: string, prompt: string): Promise<string> {
  if (!GEMINI_KEY) throw new Error("GEMINI_API_KEY가 설정되지 않았습니다");
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_KEY}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 1200, temperature: 0.7 },
    }),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`gemini ${res.status}: ${raw.slice(0, 300)}`);
  const data = JSON.parse(raw);
  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  return parts.map((p: { text?: string }) => p?.text ?? "").join("");
}

// ---------- Claude (Anthropic Messages API) ----------
async function callClaude(system: string, prompt: string): Promise<string> {
  if (!anthropic) throw new Error("ANTHROPIC_API_KEY가 설정되지 않았습니다");
  const res = await anthropic.beta.messages.create({
    model: CLAUDE_MODEL,
    max_tokens: 4000,
    // 안전 검사로 거절되면 서버가 다른 모델로 자동 재시도
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    thinking: { type: "adaptive" },
    output_config: { effort: CLAUDE_EFFORT },
    system,
    messages: [{ role: "user", content: prompt }],
  });
  if (res.stop_reason === "refusal") throw new Error("claude: 이 요청에는 답하지 않았습니다(refusal)");
  const parts: string[] = [];
  for (const block of res.content) {
    if (block.type === "text" && block.text.trim()) parts.push(block.text.trim());
  }
  return parts.join("\n");
}

const MODEL_OF: Record<Who, () => string> = {
  ChatGPT: () => OPENAI_MODEL,
  Gemini: () => GEMINI_MODEL,
  Claude: () => CLAUDE_MODEL,
};

async function ask(who: Who, prompt: string, room: string): Promise<string> {
  const system = systemPrompt(who, room);
  const raw = who === "ChatGPT"
    ? await callOpenAI(system, prompt)
    : who === "Gemini"
    ? await callGemini(system, prompt)
    : await callClaude(system, prompt);
  const text = stripEcho(raw, who);
  if (!text) throw new Error(`${who.toLowerCase()}: empty answer`);
  return text;
}

function isNoAdd(text: string) {
  const t = text.replace(/[\s.。!]/g, "");
  return t.length <= 12 && t.includes(NO_ADD.replace(/\s/g, ""));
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
        version: 2,
        models: { chatgpt: OPENAI_MODEL, gemini: GEMINI_MODEL, claude: CLAUDE_MODEL },
        openai_key: OPENAI_KEY ? "set" : "missing",
        gemini_key: GEMINI_KEY ? "set" : "missing",
        anthropic_key: ANTHROPIC_KEY ? "set" : "missing",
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
        content:
          "새 안건을 시작했습니다. 참여자: 희재 님 · ChatGPT · Gemini · Claude · Muse · 루루 · 나리 (최종 정리: Muse + 루루)",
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
    // kind:"summary"를 보내면 화면에서 '최종 정리'로 강조된다.
    if (action === "agent_reply") {
      const content = String(body.content ?? "").trim();
      if (!content) return json({ ok: false, error: "빈 메시지" }, 400);
      if (content.length > 4000) return json({ ok: false, error: "메시지가 너무 깁니다(4000자 이내)" }, 400);

      const { name: sender, warning } = agentSender(body.sender);
      const target = explicitRoom || (await dbLatestRoomId()) || DEFAULT_ROOM;
      const kind = String(body.kind ?? "").trim().toLowerCase() === "summary" ? "summary" : undefined;
      const row = await dbInsert({
        room_id: target,
        sender,
        role: "assistant",
        content,
        meta: {
          source: "external_agent",
          agent: sender,
          client: String(body.client ?? "agent").slice(0, 20),
          ...(kind ? { kind } : {}),
        },
      });
      return json({ ok: true, room_id: target, sender, message: row, warning });
    }

    if (action === "send") {
      const content = String(body.content ?? "").trim();
      const sender = String(body.sender ?? "희재").slice(0, 40) || "희재";
      if (!content) return json({ ok: false, error: "빈 메시지" }, 400);
      if (content.length > 4000) return json({ ok: false, error: "메시지가 너무 깁니다(4000자 이내)" }, 400);
      // 교차 검토: 기본 켜짐. 화면의 '서로 검토' 스위치로 끌 수 있다.
      const crossCheck = body.cross_check !== false;

      const userRow = await dbInsert({
        room_id: room,
        sender,
        role: "user",
        content,
        meta: { client: String(body.client ?? "web").slice(0, 20) },
      });

      const want = mentions(content);
      const called = BUILTIN.filter((w) => want[w]);
      const created: Row[] = [userRow];
      const errors: Record<string, string> = {};
      const round1: Row[] = [];

      if (called.length) {
        const history = await dbList(room, 40);
        const ctx = history.slice(-HISTORY_LIMIT);

        // 1라운드: 멘션된 AI가 동시에 답한다. 끝나는 대로 저장되므로 화면에 순서대로 뜬다.
        await Promise.all(called.map(async (who) => {
          try {
            const text = await ask(who, userPrompt(who, room, ctx, 1), room);
            const row = await dbInsert({
              room_id: room, sender: who, role: "assistant", content: text,
              meta: { model: MODEL_OF[who](), trigger: userRow.id, round: 1 },
            });
            round1.push(row);
            created.push(row);
          } catch (e) {
            errors[who.toLowerCase()] = String((e as Error).message ?? e);
          }
        }));

        // 2라운드(교차 검토): 둘 이상 답했으면, 각자 다른 AI의 답을 읽고 한 번씩 확인·질문한다.
        if (crossCheck && round1.length >= 2) {
          await Promise.all(round1.map(async (mine) => {
            const who = mine.sender as Who;
            try {
              const text = await ask(who, userPrompt(who, room, ctx, 2, round1), room);
              if (isNoAdd(text)) return;
              created.push(await dbInsert({
                room_id: room, sender: who, role: "assistant", content: text,
                meta: { model: MODEL_OF[who](), trigger: userRow.id, round: 2, kind: "crosscheck" },
              }));
            } catch (e) {
              errors[`${who.toLowerCase()}_cross`] = String((e as Error).message ?? e);
            }
          }));
        }
      }

      return json({
        ok: true,
        room_id: room,
        messages: created.sort((a, b) => a.created_at.localeCompare(b.created_at)),
        ai_called: { chatgpt: want.ChatGPT, gemini: want.Gemini, claude: want.Claude },
        cross_checked: crossCheck && round1.length >= 2,
        errors: Object.keys(errors).length ? errors : undefined,
      });
    }

    return json({ ok: false, error: `unknown action: ${action}` }, 400);
  } catch (e) {
    return json({ ok: false, error: String((e as Error).message ?? e) }, 500);
  }
});
