import { Bot, InlineKeyboard, Keyboard, webhookCallback } from "grammy";
import { SEED_CHUNKS } from "./seed_data";

export interface Env {
  BOT_TOKEN: string;
  WEBHOOK_SECRET?: string;
  DB: D1Database;
  KV_BINDING: KVNamespace;
  AI: {
    run(model: string, input: Record<string, unknown>): Promise<unknown>;
  };
}

type Lang = "bn" | "en";
type OptionId = "A" | "B" | "C" | "D";
type NegCode = "n" | "t" | "q"; // n = none, t = -1/3, q = -1/4

const TIMER_OPTIONS = [15, 20, 25, 30, 45, 60] as const;
const TOPICS_PER_PAGE = 6;
const MAX_MISSED_IN_ROW = 3;
const AI_QUIZ_LENGTH = 5;
const AI_DAILY_LIMIT = 3;
const AI_MODEL = "@cf/meta/llama-3.1-8b-instruct";
const OPTION_IDS: OptionId[] = ["A", "B", "C", "D"];
const ACTIVE_INDEX_KEY = "active_sessions_index";

interface UserRow {
  telegram_id: number;
  username: string | null;
  first_name: string | null;
  lang: Lang;
  timer_seconds: number;
  xp: number;
  total_correct: number;
  total_answered: number;
  streak: number;
}

interface TopicRow {
  slug: string;
  category: string;
  icon: string;
  name_bn: string;
  name_en: string;
}

interface QuestionRow {
  id: string;
  topic_slug: string;
  difficulty: "easy" | "medium" | "hard";
  correct_option_id: OptionId;
  question: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  hint: string;
  explanation: string;
}

interface PlayerScore {
  name: string;
  correct: number;
  wrong: number;
  score: number;
  xpEarned: number;
}

interface QuizSession {
  sessionId: string;
  chatId: number;
  hostUserId: number;
  lang: Lang;
  topicSlug: string;
  topicTitle: string;
  timer: number;
  negCode: NegCode;
  questions: QuestionRow[];
  index: number;
  scores: Record<string, PlayerScore>;
  currentPollVoters: string[];
  missedInRow: number;
  roundsPlayed: number;
  pollExpiresAt: number;
  isAI?: boolean;
  isCustom?: boolean;
  activePollId?: string;
  origin?: string;
}

interface PollMeta {
  sessionKey: string;
  sessionId: string;
  correctIndex: number;
  qIndex: number;
}

function clamp(text: string, maxLen: number): string {
  const s = (text || "").replace(/\s+/g, " ").trim();
  return s.length <= maxLen ? s : s.slice(0, maxLen - 1) + "…";
}

function negPenalty(neg: NegCode): number {
  if (neg === "t") return 1 / 3;
  if (neg === "q") return 0.25;
  return 0;
}

function negLabel(neg: NegCode, lang: Lang): string {
  if (neg === "t") return "−1/3";
  if (neg === "q") return "−1/4";
  return lang === "bn" ? "নেগেটিভ নেই" : "No Negative";
}

function speedXp(difficulty: string, timer: number): number {
  const base = difficulty === "hard" ? 20 : difficulty === "medium" ? 15 : 10;
  const bonus = timer <= 15 ? 12 : timer <= 20 ? 10 : timer <= 25 ? 8 : timer <= 30 ? 5 : timer <= 45 ? 3 : 1;
  return base + bonus;
}

function utcDayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function sessionKeyForChat(chatId: number): string {
  return `sess:${chatId}`;
}

async function addActiveSession(kv: KVNamespace, sessionKey: string): Promise<void> {
  const raw = await kv.get(ACTIVE_INDEX_KEY);
  const list: string[] = raw ? JSON.parse(raw) : [];
  if (!list.includes(sessionKey)) {
    list.push(sessionKey);
    await kv.put(ACTIVE_INDEX_KEY, JSON.stringify(list), { expirationTtl: 86400 });
  }
}

async function removeActiveSession(kv: KVNamespace, sessionKey: string): Promise<void> {
  const raw = await kv.get(ACTIVE_INDEX_KEY);
  if (!raw) return;
  const list: string[] = JSON.parse(raw).filter((k: string) => k !== sessionKey);
  await kv.put(ACTIVE_INDEX_KEY, JSON.stringify(list), { expirationTtl: 86400 });
}

function mainMenuKeyboard(lang: Lang): Keyboard {
  if (lang === "bn") {
    return new Keyboard()
      .text("🎯 টপিক")
      .text("🇧🇩 বাংলাদেশ")
      .row()
      .text("🤖 AI কুইজ")
      .text("📝 কুইজ বানান")
      .row()
      .text("🏆 লিডারবোর্ড")
      .text("📊 প্রোফাইল")
      .row()
      .text("⏱ টাইমার")
      .text("🌐 ভাষা")
      .resized();
  }
  return new Keyboard()
    .text("🎯 Topics")
    .text("🇧🇩 BD Special")
    .row()
    .text("🤖 AI Quiz")
    .text("📝 Create Quiz")
    .row()
    .text("🏆 Leaderboard")
    .text("📊 Profile")
    .row()
    .text("⏱ Timer")
    .text("🌐 Language")
    .resized();
}

async function getOrCreateUser(
  db: D1Database,
  from: { id: number; username?: string; first_name?: string }
): Promise<UserRow> {
  const existing = await db
    .prepare("SELECT * FROM users WHERE telegram_id = ?")
    .bind(from.id)
    .first<UserRow>();
  if (existing) return existing;

  await db
    .prepare("INSERT INTO users (telegram_id, username, first_name) VALUES (?, ?, ?)")
    .bind(from.id, from.username || null, from.first_name || "Player")
    .run();

  return (await db
    .prepare("SELECT * FROM users WHERE telegram_id = ?")
    .bind(from.id)
    .first<UserRow>())!;
}

async function loadTopicQuestions(
  db: D1Database,
  topicSlug: string,
  lang: Lang,
  limit: number
): Promise<QuestionRow[]> {
  const { results } = await db
    .prepare(
      `SELECT q.id, q.topic_slug, q.difficulty, q.correct_option_id,
              t.question, t.option_a, t.option_b, t.option_c, t.option_d,
              t.hint, t.explanation
       FROM questions q
       JOIN question_translations t ON t.question_id = q.id AND t.lang = ?
       WHERE q.topic_slug = ? AND q.status = 'approved'
       ORDER BY RANDOM()
       LIMIT ?`
    )
    .bind(lang, topicSlug, limit)
    .all<QuestionRow>();
  return results || [];
}

async function sendMeaning(bot: Bot, chatId: number, q: QuestionRow, lang: Lang): Promise<void> {
  const exp = (q.explanation || "").trim();
  if (!exp) return;
  const label = lang === "bn" ? "💡 ব্যাখ্যা" : "💡 Meaning";
  await bot.api.sendMessage(chatId, `${label}: ${exp}`);
}

const MAX_HOP_MS = 20_000;

function scheduleExactTimerHop(
  origin: string,
  env: Env,
  sessionKey: string,
  sessionId: string,
  pollId: string,
  expiresAt: number,
  ctx: ExecutionContext
): void {
  const remaining = Math.max(0, expiresAt + 500 - Date.now());
  const waitMs = Math.min(remaining, MAX_HOP_MS);
  const doneAfterHop = remaining <= MAX_HOP_MS;
  const secret = env.WEBHOOK_SECRET || "";

  ctx.waitUntil(
    (async () => {
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const url = `${origin}/internal-advance?key=${encodeURIComponent(secret)}`;
      try {
        await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionKey, sessionId, pollId, expiresAt, final: doneAfterHop }),
        });
      } catch {
        // Cron trigger remains as safety backup if fetch fails
      }
    })()
  );
}

async function sendCurrentPoll(
  bot: Bot,
  env: Env,
  sessionKey: string,
  session: QuizSession,
  ctx?: ExecutionContext
): Promise<void> {
  const q = session.questions[session.index];
  const total = session.questions.length;
  const num = session.index + 1;
  const options = [
    clamp(q.option_a, 100),
    clamp(q.option_b, 100),
    clamp(q.option_c, 100),
    clamp(q.option_d, 100),
  ];
  const correctIndex = OPTION_IDS.indexOf(q.correct_option_id);
  const questionText = clamp(`${num}/${total}: ${q.question}`, 300);
  const openPeriod = Math.min(Math.max(session.timer, 5), 600);

  const pollMsg = await bot.api.sendPoll(session.chatId, questionText, options, {
    type: "quiz",
    correct_option_id: correctIndex >= 0 ? correctIndex : 0,
    open_period: openPeriod,
    is_anonymous: false,
  });

  const pollId = pollMsg.poll.id;
  session.activePollId = pollId;
  session.currentPollVoters = [];
  session.pollExpiresAt = Date.now() + openPeriod * 1000;

  await env.KV_BINDING.put(sessionKey, JSON.stringify(session), { expirationTtl: 3600 });
  await addActiveSession(env.KV_BINDING, sessionKey);

  const meta: PollMeta = {
    sessionKey,
    sessionId: session.sessionId,
    correctIndex: correctIndex >= 0 ? correctIndex : 0,
    qIndex: session.index,
  };
  await env.KV_BINDING.put(`poll:${pollId}`, JSON.stringify(meta), { expirationTtl: 3600 });

  // Exact timer engine: fresh HTTP hop every <=20s so Cloudflare never hits the 30s waitUntil cap!
  const origin = session.origin || "https://quizbot.somadhan-hub.workers.dev";
  if (ctx) {
    scheduleExactTimerHop(origin, env, sessionKey, session.sessionId, pollId, session.pollExpiresAt, ctx);
  }
}

async function advanceAfterPollClosed(
  env: Env,
  sessionKey: string,
  expectedSessionId: string,
  pollId: string,
  ctx?: ExecutionContext
): Promise<void> {
  // Atomic-style lock so waitUntil & Cron never double-advance the same poll
  const lockKey = `adv:${pollId}`;
  if (await env.KV_BINDING.get(lockKey)) return;
  await env.KV_BINDING.put(lockKey, "1", { expirationTtl: 600 });

  const rawSess = await env.KV_BINDING.get(sessionKey);
  if (!rawSess) return;
  const session = JSON.parse(rawSess) as QuizSession;

  // Ignore old/cancelled sessions or already-advanced polls!
  if (session.sessionId !== expectedSessionId || session.activePollId !== pollId) {
    return;
  }

  const bot = createBot(env);
  await env.KV_BINDING.delete(`poll:${pollId}`);

  const q = session.questions[session.index];
  await sendMeaning(bot, session.chatId, q, session.lang);

  const anyoneAnswered = session.currentPollVoters && session.currentPollVoters.length > 0;
  session.missedInRow = anyoneAnswered ? 0 : session.missedInRow + 1;
  session.roundsPlayed += 1;

  if (session.missedInRow >= MAX_MISSED_IN_ROW) {
    await finishQuiz(bot, env, sessionKey, session, "inactivity");
    return;
  }

  session.index += 1;
  if (session.index >= session.questions.length) {
    await finishQuiz(bot, env, sessionKey, session);
  } else {
    await sendCurrentPoll(bot, env, sessionKey, session, ctx);
  }
}

async function finishQuiz(
  bot: Bot,
  env: Env,
  sessionKey: string,
  session: QuizSession,
  reason?: "inactivity" | "cancelled"
): Promise<void> {
  if (session.activePollId) {
    await env.KV_BINDING.delete(`poll:${session.activePollId}`);
  }
  await env.KV_BINDING.delete(sessionKey);
  await removeActiveSession(env.KV_BINDING, sessionKey);

  const totalPlayed = session.roundsPlayed || session.index;

  if (reason === "inactivity") {
    await bot.api.sendMessage(
      session.chatId,
      session.lang === "bn"
        ? `❌ টানা ${MAX_MISSED_IN_ROW}টি প্রশ্নে কেউ উত্তর না দেওয়ায় কুইজ বাতিল হয়েছে।\nআবার শুরু করতে /startquiz দিন।\n\n${totalPlayed} রাউন্ডের স্কোর হিসাব করা হচ্ছে…`
        : `❌ Quiz canceled due to inactivity.\nRestart with /startquiz\n\nCalculating scores for ${totalPlayed} rounds...`
    );
  } else if (reason === "cancelled") {
    await bot.api.sendMessage(
      session.chatId,
      session.lang === "bn"
        ? `🛑 কুইজ বাতিল করা হয়েছে।\n\n${totalPlayed} রাউন্ডের স্কোর হিসাব করা হচ্ছে…`
        : `🛑 Quiz canceled.\n\nCalculating scores for ${totalPlayed} rounds...`
    );
  }

  const ranked = Object.values(session.scores).sort((a, b) => b.score - a.score);
  const medals = ["🥇", "🥈", "🥉"];
  let board = "";
  if (ranked.length === 0) {
    board =
      session.lang === "bn"
        ? "এই কুইজে কেউ সঠিক উত্তর দেননি।"
        : "No one selected the correct option in the quiz.";
  } else {
    board = ranked
      .map((p, i) => {
        const medal = medals[i] || `${i + 1}.`;
        const s = Number.isInteger(p.score) ? String(p.score) : p.score.toFixed(2);
        const skipped = Math.max(0, totalPlayed - p.correct - p.wrong);
        const skipPart = skipped > 0 ? `  |  ⏭ ${skipped}` : "";
        return `${medal} <b>${p.name}</b> — <b>${s} pts</b>\n    ✅ ${p.correct}  |  ❌ ${p.wrong}${skipPart}`;
      })
      .join("\n");
  }

  const note =
    session.isAI || session.isCustom
      ? session.lang === "bn"
        ? "\n<i>ℹ️ কাস্টম/AI কুইজের স্কোর গ্লোবাল লিডারবোর্ডে যুক্ত হয়নি।</i>"
        : "\n<i>ℹ️ Custom/AI quiz score is not counted in the global leaderboard.</i>"
      : "";

  const summary =
    session.lang === "bn"
      ? `🏆 <b>Quiz Results</b>\n${session.topicTitle}\n🎯 নেগেটিভ: <b>${negLabel(session.negCode, "bn")}</b>  |  রাউন্ড: <b>${totalPlayed}</b>\n\n<blockquote>${board}</blockquote>${note}`
      : `🏆 <b>Quiz Results</b>\n${session.topicTitle}\n🎯 Negative: <b>${negLabel(session.negCode, "en")}</b>  |  Rounds: <b>${totalPlayed}</b>\n\n<blockquote>${board}</blockquote>${note}`;

  const kb = new InlineKeyboard()
    .text(session.lang === "bn" ? "🔄 আবার খেলুন" : "🔄 Play Again", session.isAI || session.isCustom ? "pg:core:0" : `tp:${session.topicSlug}`)
    .text(session.lang === "bn" ? "📚 সব টপিক" : "📚 All Topics", "pg:core:0");

  await bot.api.sendMessage(session.chatId, summary, { parse_mode: "HTML", reply_markup: kb });
}

function buildTopicsMenu(
  results: TopicRow[],
  category: "core_20" | "bangladesh_special",
  lang: Lang,
  page: number
): { text: string; kb: InlineKeyboard } {
  const kb = new InlineKeyboard();
  if (category === "bangladesh_special") {
    for (const t of results) {
      kb.text(`${t.icon}  ${lang === "bn" ? t.name_bn : t.name_en}`, `tp:${t.slug}`).row();
    }
    const text =
      lang === "bn"
        ? `🇧🇩 <b>বাংলাদেশ স্পেশাল</b> (৩০০ প্রশ্ন)\n\nএকটি বিষয় বেছে নিন:`
        : `🇧🇩 <b>Bangladesh Special</b> (300 Questions)\n\nChoose a topic:`;
    return { text, kb };
  }

  const totalPages = Math.max(1, Math.ceil(results.length / TOPICS_PER_PAGE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = results.slice(safePage * TOPICS_PER_PAGE, (safePage + 1) * TOPICS_PER_PAGE);

  for (const t of slice) {
    kb.text(`${t.icon}  ${lang === "bn" ? t.name_bn : t.name_en}`, `tp:${t.slug}`).row();
  }

  if (totalPages > 1) {
    const prevPage = safePage > 0 ? safePage - 1 : totalPages - 1;
    const nextPage = safePage < totalPages - 1 ? safePage + 1 : 0;
    kb.text("⬅️ Prev", `pg:core:${prevPage}`)
      .text(`📄 ${safePage + 1}/${totalPages}`, "noop")
      .text("Next ➡️", `pg:core:${nextPage}`);
  }

  const text =
    lang === "bn"
      ? `🎯 <b>Core 20 টপিক</b> (২,০০০ প্রশ্ন)\nপৃষ্ঠা <b>${safePage + 1}/${totalPages}</b> — একটি বিষয় বেছে নিন:`
      : `🎯 <b>Core 20 Topics</b> (2,000 Questions)\nPage <b>${safePage + 1}/${totalPages}</b> — Choose a topic:`;

  return { text, kb };
}

function parseCustomQuizText(raw: string): QuestionRow[] {
  const blocks = raw.trim().split(/\n\s*\n+/).map((b) => b.trim()).filter(Boolean);
  const parsed: QuestionRow[] = [];
  for (let i = 0; i < blocks.length && parsed.length < 30; i++) {
    const lines = blocks[i].split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length < 6) continue;
    const qLine = lines[0].replace(/^q[\)\.\:]\s*/i, "").trim();
    const optA = lines[1].replace(/^a[\)\.\:]\s*/i, "").trim();
    const optB = lines[2].replace(/^b[\)\.\:]\s*/i, "").trim();
    const optC = lines[3].replace(/^c[\)\.\:]\s*/i, "").trim();
    const optD = lines[4].replace(/^d[\)\.\:]\s*/i, "").trim();
    const ansMatch = lines[5].match(/^ans[\)\.\:]?\s*([a-dA-D])$/i);
    if (!qLine || !optA || !optB || !optC || !optD || !ansMatch) continue;
    const cid = ansMatch[1].toUpperCase() as OptionId;
    parsed.push({
      id: `CUST-${Date.now()}-${i}`,
      topic_slug: "custom_text",
      difficulty: "medium",
      correct_option_id: cid,
      question: qLine,
      option_a: optA,
      option_b: optB,
      option_c: optC,
      option_d: optD,
      hint: "",
      explanation: `Correct option: ${cid}`,
    });
  }
  return parsed;
}

async function generateAiQuestions(env: Env, topic: string, lang: Lang): Promise<QuestionRow[]> {
  const langName = lang === "bn" ? "Bengali (Bangla)" : "English";
  const prompt = `Generate exactly ${AI_QUIZ_LENGTH} unique, factually accurate multiple-choice quiz questions about "${topic}" in ${langName}.
Return ONLY a valid JSON array with no markdown, no code fences, no extra text.
Each object must have exactly these keys:
{"question":"...","options":{"A":"...","B":"...","C":"...","D":"..."},"correct_option_id":"A","difficulty":"easy","explanation":"..."}`;

  const response = (await env.AI.run(AI_MODEL, {
    messages: [
      { role: "system", content: "You are a factual quiz generator. Output strictly raw JSON arrays only." },
      { role: "user", content: prompt },
    ],
    max_tokens: 1800,
    temperature: 0.4,
  })) as { response?: string };

  const raw = (response?.response || "").trim();
  const s = raw.indexOf("[");
  const e = raw.lastIndexOf("]");
  if (s === -1 || e === -1 || e <= s) throw new Error("AI did not return JSON");
  const arr = JSON.parse(raw.slice(s, e + 1)) as Array<{
    question?: string;
    options?: Record<string, string>;
    correct_option_id?: string;
    difficulty?: string;
    explanation?: string;
  }>;

  const valid: QuestionRow[] = [];
  for (let i = 0; i < arr.length && valid.length < AI_QUIZ_LENGTH; i++) {
    const it = arr[i];
    const cid = String(it.correct_option_id || "").toUpperCase() as OptionId;
    if (!it.question || !it.options?.A || !it.options?.B || !it.options?.C || !it.options?.D || !OPTION_IDS.includes(cid)) continue;
    valid.push({
      id: `AI-${Date.now()}-${i}`,
      topic_slug: "ai_custom",
      difficulty: it.difficulty === "hard" || it.difficulty === "easy" ? it.difficulty : "medium",
      correct_option_id: cid,
      question: String(it.question).trim(),
      option_a: String(it.options.A).trim(),
      option_b: String(it.options.B).trim(),
      option_c: String(it.options.C).trim(),
      option_d: String(it.options.D).trim(),
      hint: "",
      explanation: String(it.explanation || "").trim(),
    });
  }
  if (!valid.length) throw new Error("No valid questions");
  return valid;
}

function createBot(env: Env, execCtx?: ExecutionContext): Bot {
  const bot = new Bot(env.BOT_TOKEN);

  bot.catch(async (err) => {
    try {
      const chatId = err.ctx.chat?.id ?? err.ctx.from?.id;
      if (chatId) {
        await err.ctx.api.sendMessage(chatId, `⚠️ Error: ${clamp(String(err.error), 300)}`);
      }
    } catch {}
  });

  bot.callbackQuery("noop", (ctx) => ctx.answerCallbackQuery());

  bot.command("start", async (ctx) => {
    if (!ctx.from) return;
    await getOrCreateUser(env.DB, ctx.from);
    const kb = new InlineKeyboard()
      .text("🇧🇩 বাংলা", "lang:bn")
      .text("🇬🇧 English", "lang:en");
    await ctx.reply(
      `🎯 <b>@quiz_bdbot</b> — Group & Solo Live Quiz Bot\n\n<blockquote>⏱ প্রতিটি প্রশ্নে পুরো সময় সবার উত্তর নেয়\n👥 গ্রুপে অ্যাড করলেই মাল্টি-প্লেয়ার লিডারবোর্ড\n➖ নেগেটিভ মার্কিং (−1/3, −1/4, No Negative)\n❌ টানা ৩টি মিস করলে অটো-ক্যান্সেল + রেজাল্ট</blockquote>\n\nআপনার ভাষা বেছে নিন / Choose your language:`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  const sendTopicsPage = async (ctx: any, category: "core_20" | "bangladesh_special", page = 0, edit = false) => {
    const user = await getOrCreateUser(env.DB, ctx.from);
    const { results } = await env.DB.prepare(
      "SELECT slug, category, icon, name_bn, name_en FROM topics WHERE category = ? ORDER BY sort_order"
    )
      .bind(category)
      .all<TopicRow>();

    if (!results || results.length === 0) {
      return ctx.reply("⚠️ Database has no topics yet. Please open /seed once.");
    }
    const { text, kb } = buildTopicsMenu(results, category, user.lang, page);
    if (edit) {
      await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
    } else {
      await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
    }
  };

  bot.command("startquiz", (ctx) => sendTopicsPage(ctx, "core_20", 0, false));

  bot.command("cancelquiz", async (ctx) => {
    const sessionKey = sessionKeyForChat(ctx.chat.id);
    const raw = await env.KV_BINDING.get(sessionKey);
    if (!raw) {
      return ctx.reply("কোনো চলমান কুইজ নেই। শুরু করতে /startquiz দিন। / No active quiz. Send /startquiz.");
    }
    const session = JSON.parse(raw) as QuizSession;
    await finishQuiz(bot, env, sessionKey, session, "cancelled");
  });

  const sendCreateQuizPrompt = async (ctx: any) => {
    const u = await getOrCreateUser(env.DB, ctx.from);
    await env.KV_BINDING.put(`custom_wait:${ctx.from.id}`, "1", { expirationTtl: 600 });
    const sample = `What is the capital of Bangladesh?\na) Chattogram\nb) Dhaka\nc) Khulna\nd) Rajshahi\nans) b`;
    await ctx.reply(
      u.lang === "bn"
        ? `📝 <b>নিজের কুইজ তৈরি করুন</b>\nনিচের ফরম্যাটে প্রশ্ন পাঠান:\n\n<pre>${sample}</pre>`
        : `📝 <b>Create Your Own Quiz</b>\nPaste questions in this exact format:\n\n<pre>${sample}</pre>`,
      { parse_mode: "HTML" }
    );
  };
  bot.command("createquiz", sendCreateQuizPrompt);
  bot.hears(["📝 কুইজ বানান", "📝 Create Quiz"], sendCreateQuizPrompt);

  bot.callbackQuery(/^lang:(bn|en)$/, async (ctx) => {
    const lang = ctx.match[1] as Lang;
    await getOrCreateUser(env.DB, ctx.from);
    await env.DB.prepare("UPDATE users SET lang = ?, updated_at = datetime('now') WHERE telegram_id = ?")
      .bind(lang, ctx.from.id)
      .run();
    await ctx.answerCallbackQuery({ text: lang === "bn" ? "বাংলা সেট করা হয়েছে!" : "English selected!" });
    await ctx.reply(
      lang === "bn"
        ? `স্বাগতম! আপনার ভাষা <b>বাংলা</b> সেট করা হয়েছে।\nনিচের মেনু বা /startquiz দিয়ে শুরু করুন!`
        : `Welcome! Language set to <b>English</b>.\nUse the menu below or /startquiz to start!`,
      { parse_mode: "HTML", reply_markup: mainMenuKeyboard(lang) }
    );
  });

  bot.hears(["🌐 ভাষা", "🌐 Language", "🌐 ভাষা / Language"], async (ctx) => {
    const kb = new InlineKeyboard().text("🇧🇩 বাংলা", "lang:bn").text("🇬🇧 English", "lang:en");
    await ctx.reply("ভাষা নির্বাচন করুন / Choose language:", { reply_markup: kb });
  });

  bot.hears(["⏱ টাইমার", "⏱ Timer", "⏱ টাইমার সেটিংস", "⏱ Timer Settings"], async (ctx) => {
    const user = await getOrCreateUser(env.DB, ctx.from!);
    const kb = new InlineKeyboard()
      .text(user.timer_seconds === 15 ? "✅ 15s" : "⏱ 15s", "timer:15")
      .text(user.timer_seconds === 20 ? "✅ 20s" : "⏱ 20s", "timer:20")
      .row()
      .text(user.timer_seconds === 25 ? "✅ 25s" : "⏱ 25s", "timer:25")
      .text(user.timer_seconds === 30 ? "✅ 30s" : "⏱ 30s", "timer:30")
      .row()
      .text(user.timer_seconds === 45 ? "✅ 45s" : "⏱ 45s", "timer:45")
      .text(user.timer_seconds === 60 ? "✅ 60s" : "⏱ 60s", "timer:60");
    await ctx.reply(
      user.lang === "bn"
        ? `⏱ <b>ডিফল্ট টাইমার সেটিংস</b>\nবর্তমান: <b>${user.timer_seconds} সেকেন্ড</b>`
        : `⏱ <b>Default Timer Settings</b>\nCurrent: <b>${user.timer_seconds} seconds</b>`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^timer:(\d+)$/, async (ctx) => {
    const sec = Number(ctx.match[1]);
    if (!TIMER_OPTIONS.includes(sec as (typeof TIMER_OPTIONS)[number])) {
      return ctx.answerCallbackQuery({ text: "Invalid timer" });
    }
    await env.DB.prepare("UPDATE users SET timer_seconds = ?, updated_at = datetime('now') WHERE telegram_id = ?")
      .bind(sec, ctx.from.id)
      .run();
    await ctx.answerCallbackQuery({ text: `${sec}s saved!` });
    await ctx.editMessageText(`✅ Default timer updated to <b>${sec} seconds</b>.`, { parse_mode: "HTML" });
  });

  bot.hears(["🎯 টপিক", "🎯 Topics", "🎯 Core 20 টপিক", "🎯 Core 20 Topics"], (ctx) => sendTopicsPage(ctx, "core_20", 0, false));
  bot.hears(["🇧🇩 বাংলাদেশ", "🇧🇩 BD Special", "🇧🇩 বাংলাদেশ স্পেশাল", "🇧🇩 Bangladesh Special"], (ctx) => sendTopicsPage(ctx, "bangladesh_special", 0, false));

  bot.callbackQuery(/^pg:core:(\d+)$/, async (ctx) => {
    const page = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await sendTopicsPage(ctx, "core_20", page, true);
  });

  bot.callbackQuery(/^tp:(.+)$/, async (ctx) => {
    const slug = ctx.match[1];
    const user = await getOrCreateUser(env.DB, ctx.from);
    const topic = await env.DB.prepare("SELECT * FROM topics WHERE slug = ?").bind(slug).first<TopicRow>();
    if (!topic) return ctx.answerCallbackQuery({ text: "Topic not found" });

    const name = `${topic.icon} ${user.lang === "bn" ? topic.name_bn : topic.name_en}`;
    const kb = new InlineKeyboard()
      .text("⏱ 15s", `rn:${slug}:15`)
      .text("⏱ 20s", `rn:${slug}:20`)
      .row()
      .text("⏱ 25s", `rn:${slug}:25`)
      .text("⏱ 30s", `rn:${slug}:30`)
      .row()
      .text("⏱ 45s", `rn:${slug}:45`)
      .text("⏱ 60s", `rn:${slug}:60`)
      .row()
      .text(user.lang === "bn" ? "⬅️ টপিকে ফিরুন" : "⬅️ Back to Topics", "pg:core:0");

    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      user.lang === "bn"
        ? `<b>${name}</b>\n\n⏱ প্রতিটি প্রশ্নের টাইম লিমিট বেছে নিন:`
        : `<b>${name}</b>\n\n⏱ Select the time limit per question:`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^rn:([^:]+):(\d+)$/, async (ctx) => {
    const slug = ctx.match[1];
    const sec = Number(ctx.match[2]);
    const user = await getOrCreateUser(env.DB, ctx.from);
    const kb = new InlineKeyboard()
      .text("10 Rounds", `ng:${slug}:${sec}:10`)
      .text("15 Rounds", `ng:${slug}:${sec}:15`)
      .row()
      .text("25 Rounds", `ng:${slug}:${sec}:25`)
      .text("35 Rounds", `ng:${slug}:${sec}:35`)
      .row()
      .text("50 Rounds", `ng:${slug}:${sec}:50`)
      .row()
      .text(user.lang === "bn" ? "⬅️ পেছনে" : "⬅️ Back", `tp:${slug}`);

    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      user.lang === "bn"
        ? `⏱ টাইমার: <b>${sec} সেকেন্ড</b>\n\n🔢 কতটি রাউন্ড (প্রশ্ন) খেলতে চান?`
        : `⏱ Timer: <b>${sec} seconds</b>\n\n🔢 How many rounds?`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^ng:([^:]+):(\d+):(\d+)$/, async (ctx) => {
    const slug = ctx.match[1];
    const sec = Number(ctx.match[2]);
    const rounds = Number(ctx.match[3]);
    const user = await getOrCreateUser(env.DB, ctx.from);
    const kb = new InlineKeyboard()
      .text("− 1/3", `go:${slug}:${sec}:${rounds}:t`)
      .text("− 1/4", `go:${slug}:${sec}:${rounds}:q`)
      .row()
      .text(user.lang === "bn" ? "✅ নেগেটিভ মার্কিং নেই" : "✅ No Negative Marking", `go:${slug}:${sec}:${rounds}:n`)
      .row()
      .text(user.lang === "bn" ? "⬅️ পেছনে" : "⬅️ Back", `rn:${slug}:${sec}`);

    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      user.lang === "bn"
        ? `⏱ টাইমার: <b>${sec}s</b>  |  🔢 রাউন্ড: <b>${rounds}</b>\n\n⚠️ <b>নেগেটিভ মার্কিং সিলেক্ট করুন:</b>`
        : `⏱ Timer: <b>${sec}s</b>  |  🔢 Rounds: <b>${rounds}</b>\n\n⚠️ <b>Select Negative Marking:</b>`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^go:([^:]+):(\d+):(\d+):([ntq])$/, async (ctx) => {
    const slug = ctx.match[1];
    const sec = Number(ctx.match[2]);
    const rounds = Number(ctx.match[3]);
    const neg = ctx.match[4] as NegCode;
    const chatId = ctx.chat?.id ?? ctx.from.id;

    try {
      await ctx.answerCallbackQuery({ text: "Starting quiz..." });
      const user = await getOrCreateUser(env.DB, ctx.from);
      const topic = await env.DB.prepare("SELECT * FROM topics WHERE slug = ?").bind(slug).first<TopicRow>();
      if (!topic) return ctx.reply("❌ Topic not found in database.");

      const questions = await loadTopicQuestions(env.DB, slug, user.lang, rounds);
      if (!questions.length) return ctx.reply("⚠️ No questions found. Please open /seed once.");

      // Cleanly overwrite any prior active session in this chat (fixes ghost poll bug!)
      const sessionKey = sessionKeyForChat(chatId);
      const oldRaw = await env.KV_BINDING.get(sessionKey);
      if (oldRaw) {
        const old = JSON.parse(oldRaw) as QuizSession;
        if (old.activePollId) await env.KV_BINDING.delete(`poll:${old.activePollId}`);
      }

      const topicTitle = `${topic.icon} ${user.lang === "bn" ? topic.name_bn : topic.name_en}`;
      const who = ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name || "Player";

      await ctx.editMessageText(
        user.lang === "bn"
          ? `🚀 <b>${who}</b> শুরু করেছেন <b>${topicTitle}</b>!\n\n⏱ প্রতিটি প্রশ্নে পুরো <b>${sec}s</b> সময় সবার উত্তর নেওয়া হবে\n🔢 রাউন্ড: <b>${questions.length}</b>  |  ⚠️ নেগেটিভ: <b>${negLabel(neg, "bn")}</b>\nথামাতে /cancelquiz দিন।`
          : `🚀 <b>${who}</b> started <b>${topicTitle}</b>!\n\n⏱ Full <b>${sec}s</b> timer per question for everyone to answer\n🔢 Rounds: <b>${questions.length}</b>  |  ⚠️ Negative: <b>${negLabel(neg, "en")}</b>\nSend /cancelquiz anytime to stop.`,
        { parse_mode: "HTML" }
      );

      const session: QuizSession = {
        sessionId: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        chatId,
        hostUserId: ctx.from.id,
        lang: user.lang,
        topicSlug: slug,
        topicTitle,
        timer: sec,
        negCode: neg,
        questions,
        index: 0,
        scores: {},
        currentPollVoters: [],
        missedInRow: 0,
        roundsPlayed: 0,
        pollExpiresAt: Date.now() + sec * 1000,
      };
      await sendCurrentPoll(bot, env, sessionKey, session, execCtx);
    } catch (err) {
      await bot.api.sendMessage(chatId, `❌ কুইজ শুরু করা যায়নি: ${clamp(String(err), 300)}`);
    }
  });

  // COLLECT EVERYONE'S ANSWERS — DO NOT advance early before the timer finishes!
  bot.on("poll_answer", async (ctx) => {
    const ans = ctx.pollAnswer;
    const rawMeta = await env.KV_BINDING.get(`poll:${ans.poll_id}`);
    if (!rawMeta) return;
    const meta = JSON.parse(rawMeta) as PollMeta;
    const rawSess = await env.KV_BINDING.get(meta.sessionKey);
    if (!rawSess) return;
    const session = JSON.parse(rawSess) as QuizSession;

    // Ignore stale polls or cancelled quizzes
    if (session.sessionId !== meta.sessionId || meta.qIndex !== session.index) return;
    const chosen = ans.option_ids?.[0];
    if (chosen === undefined) return;

    const uid = String(ans.user.id);
    if (session.currentPollVoters.includes(uid)) return; // Already voted on this poll
    session.currentPollVoters.push(uid);

    const displayName = ans.user.username ? `@${ans.user.username}` : ans.user.first_name || "Player";
    if (!session.scores[uid]) {
      session.scores[uid] = { name: displayName, correct: 0, wrong: 0, score: 0, xpEarned: 0 };
    } else {
      session.scores[uid].name = displayName;
    }

    const q = session.questions[session.index];
    const isCorrect = chosen === meta.correctIndex;

    // Ensure user exists in D1 for global XP tracking
    await getOrCreateUser(env.DB, ans.user);

    if (isCorrect) {
      session.scores[uid].correct += 1;
      session.scores[uid].score += 1;
      if (!session.isAI && !session.isCustom) {
        const gained = speedXp(q.difficulty, session.timer);
        session.scores[uid].xpEarned += gained;
        await env.DB.prepare(
          "UPDATE users SET xp = xp + ?, total_correct = total_correct + 1, total_answered = total_answered + 1, streak = streak + 1, updated_at = datetime('now') WHERE telegram_id = ?"
        )
          .bind(gained, ans.user.id)
          .run();
      }
    } else {
      session.scores[uid].wrong += 1;
      session.scores[uid].score -= negPenalty(session.negCode);
      if (!session.isAI && !session.isCustom) {
        await env.DB.prepare(
          "UPDATE users SET total_answered = total_answered + 1, streak = 0, updated_at = datetime('now') WHERE telegram_id = ?"
        )
          .bind(ans.user.id)
          .run();
      }
    }

    // Save updated votes — DO NOT advance yet; wait for full timer to expire!
    await env.KV_BINDING.put(meta.sessionKey, JSON.stringify(session), { expirationTtl: 3600 });
  });

  bot.hears(["🤖 AI কুইজ", "🤖 AI Quiz", "🤖 AI কাস্টম কুইজ", "🤖 AI Custom Quiz"], async (ctx) => {
    const u = await getOrCreateUser(env.DB, ctx.from!);
    const used = Number((await env.KV_BINDING.get(`ai_rl:${ctx.from!.id}:${utcDayKey()}`)) || "0");
    if (used >= AI_DAILY_LIMIT) {
      return ctx.reply(
        u.lang === "bn"
          ? `⏳ আজকের মতো আপনার <b>${AI_DAILY_LIMIT}টি</b> ফ্রি AI কুইজ শেষ। আগামীকাল আবার চেষ্টা করুন!`
          : `⏳ Daily limit (${AI_DAILY_LIMIT}) reached for AI custom quizzes. Try again tomorrow!`,
        { parse_mode: "HTML" }
      );
    }
    await env.KV_BINDING.put(`ai_wait:${ctx.from!.id}`, "1", { expirationTtl: 300 });
    await ctx.reply(
      u.lang === "bn"
        ? `🤖 <b>AI কাস্টম কুইজ</b>\nযেকোনো বিষয়ের নাম লিখে পাঠান (যেমন: <i>Python</i>, <i>মহাকাশ</i>, <i>ইতিহাস</i>)।\nবাকি: <b>${AI_DAILY_LIMIT - used}/${AI_DAILY_LIMIT}</b>`
        : `🤖 <b>AI Custom Quiz</b>\nType any topic name (e.g., <i>Python</i>, <i>Space</i>, <i>History</i>).\nRemaining: <b>${AI_DAILY_LIMIT - used}/${AI_DAILY_LIMIT}</b>`,
      { parse_mode: "HTML" }
    );
  });

  bot.hears(["📊 প্রোফাইল", "📊 Profile", "📊 আমার প্রোফাইল", "📊 My Profile"], async (ctx) => {
    const u = await getOrCreateUser(env.DB, ctx.from!);
    const acc = u.total_answered > 0 ? Math.round((u.total_correct / u.total_answered) * 100) : 0;
    const text =
      u.lang === "bn"
        ? `📊 <b>আপনার প্রোফাইল</b>\n\n<blockquote>⭐ মোট XP: <b>${u.xp}</b>\n✅ সঠিক উত্তর: <b>${u.total_correct}/${u.total_answered}</b> (${acc}%)\n🔥 স্ট্রিক: <b>${u.streak}</b>\n⏱ টাইমার: <b>${u.timer_seconds}s</b></blockquote>`
        : `📊 <b>Your Profile</b>\n\n<blockquote>⭐ Total XP: <b>${u.xp}</b>\n✅ Accuracy: <b>${u.total_correct}/${u.total_answered}</b> (${acc}%)\n🔥 Streak: <b>${u.streak}</b>\n⏱ Timer: <b>${u.timer_seconds}s</b></blockquote>`;
    const kb = new InlineKeyboard().text(u.lang === "bn" ? "🎯 নতুন কুইজ খেলুন" : "🎯 Start a Quiz", "pg:core:0");
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
  });

  bot.hears(["🏆 লিডারবোর্ড", "🏆 Leaderboard"], async (ctx) => {
    const u = await getOrCreateUser(env.DB, ctx.from!);
    const { results } = await env.DB.prepare(
      "SELECT first_name, username, xp, total_correct FROM users ORDER BY xp DESC LIMIT 10"
    ).all<{ first_name: string | null; username: string | null; xp: number; total_correct: number }>();

    const medals = ["🥇", "🥈", "🥉"];
    const lines = (results || []).map((r, i) => {
      const rank = medals[i] || `${i + 1}.`;
      const name = r.first_name || r.username || "Player";
      return `${rank} <b>${name}</b> — ${r.xp} XP (${r.total_correct}✅)`;
    });
    const heading = u.lang === "bn" ? "🏆 <b>গ্লোবাল লিডারবোর্ড (Top 10)</b>" : "🏆 <b>Global Leaderboard (Top 10)</b>";
    const kb = new InlineKeyboard().text(u.lang === "bn" ? "🎯 নতুন কুইজ খেলুন" : "🎯 Start a Quiz", "pg:core:0");
    await ctx.reply(`${heading}\n\n<blockquote>${lines.join("\n") || "—"}</blockquote>`, { parse_mode: "HTML", reply_markup: kb });
  });

  bot.on("message:text", async (ctx) => {
    if (!ctx.from) return;
    const text = ctx.message.text.trim();
    if (text.startsWith("/")) return;

    const customWait = await env.KV_BINDING.get(`custom_wait:${ctx.from.id}`);
    if (customWait) {
      await env.KV_BINDING.delete(`custom_wait:${ctx.from.id}`);
      const qs = parseCustomQuizText(text);
      const u = await getOrCreateUser(env.DB, ctx.from);
      if (!qs.length) return ctx.reply("❌ Invalid format. Send /createquiz to see the exact format.");
      const sessionKey = sessionKeyForChat(ctx.chat.id);
      const session: QuizSession = {
        sessionId: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        chatId: ctx.chat.id,
        hostUserId: ctx.from.id,
        lang: u.lang,
        topicSlug: "custom_text",
        topicTitle: "📝 Custom Quiz",
        timer: Math.min(u.timer_seconds || 20, 60),
        negCode: "n",
        questions: qs,
        index: 0,
        scores: {},
        currentPollVoters: [],
        missedInRow: 0,
        roundsPlayed: 0,
        pollExpiresAt: Date.now() + (u.timer_seconds || 20) * 1000,
        isCustom: true,
      };
      await sendCurrentPoll(bot, env, sessionKey, session, execCtx);
      return;
    }

    const aiWait = await env.KV_BINDING.get(`ai_wait:${ctx.from.id}`);
    if (aiWait) {
      await env.KV_BINDING.delete(`ai_wait:${ctx.from.id}`);
      const u = await getOrCreateUser(env.DB, ctx.from);
      const rlKey = `ai_rl:${ctx.from.id}:${utcDayKey()}`;
      const used = Number((await env.KV_BINDING.get(rlKey)) || "0");
      if (used >= AI_DAILY_LIMIT) return;

      const loading = await ctx.reply(
        u.lang === "bn" ? `🤖 "${text}" বিষয়ে কুইজ তৈরি হচ্ছে…` : `🤖 Generating quiz on "${text}"…`
      );
      try {
        const qs = await generateAiQuestions(env, text, u.lang);
        await env.KV_BINDING.put(rlKey, String(used + 1), { expirationTtl: 86400 });
        try { await ctx.api.deleteMessage(ctx.chat.id, loading.message_id); } catch {}
        const sessionKey = sessionKeyForChat(ctx.chat.id);
        const session: QuizSession = {
          sessionId: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          chatId: ctx.chat.id,
          hostUserId: ctx.from.id,
          lang: u.lang,
          topicSlug: "ai_custom",
          topicTitle: `🤖 AI: ${text}`,
          timer: Math.min(u.timer_seconds || 20, 60),
          negCode: "n",
          questions: qs,
          index: 0,
          scores: {},
          currentPollVoters: [],
          missedInRow: 0,
          roundsPlayed: 0,
          pollExpiresAt: Date.now() + (u.timer_seconds || 20) * 1000,
          isAI: true,
        };
        await sendCurrentPoll(bot, env, sessionKey, session, execCtx);
      } catch {
        await ctx.api.editMessageText(
          ctx.chat.id,
          loading.message_id,
          u.lang === "bn"
            ? "❌ AI কুইজ তৈরি করা যায়নি। অন্য টপিক লিখে আবার চেষ্টা করুন।"
            : "❌ Failed to generate AI quiz. Please try another topic."
        );
      }
    }
  });

  return bot;
}

async function checkExpiredSessions(env: Env, ctx: ExecutionContext): Promise<void> {
  const rawIndex = await env.KV_BINDING.get(ACTIVE_INDEX_KEY);
  if (!rawIndex) return;
  const keys: string[] = JSON.parse(rawIndex);
  if (!keys.length) return;

  const now = Date.now();
  for (const sessionKey of keys) {
    const rawSess = await env.KV_BINDING.get(sessionKey);
    if (!rawSess) {
      await removeActiveSession(env.KV_BINDING, sessionKey);
      continue;
    }
    const session = JSON.parse(rawSess) as QuizSession;
    if (!session.activePollId || now < session.pollExpiresAt + 1000) continue;
    await advanceAfterPollClosed(env, sessionKey, session.sessionId, session.activePollId, ctx);
  }
}

function seedPageHtml(key: string, totalChunks: number): string {
  return `<!DOCTYPE html><html lang="bn"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>@quiz_bdbot Setup</title><style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}.card{background:#1e293b;border-radius:16px;padding:24px;max-width:420px;width:100%;text-align:center}.bar-bg{background:#334155;border-radius:99px;height:14px;overflow:hidden;margin:14px 0}.bar{background:#22c55e;height:100%;width:0%;transition:width .25s ease}.ok{color:#4ade80}.err{color:#f87171}</style></head><body><div class="card"><h1>🎯 @quiz_bdbot</h1><p>২৩টি টপিক ও ২,৩০০টি প্রশ্ন লোড হচ্ছে…</p><div class="bar-bg"><div id="bar" class="bar"></div></div><div id="status">শুরু হচ্ছে… (0/${totalChunks})</div></div><script>const total=${totalChunks},key=${JSON.stringify(key)},bar=document.getElementById("bar"),st=document.getElementById("status");(async()=>{for(let i=0;i<total;i++){st.textContent="লোড হচ্ছে… ("+(i+1)+"/"+total+")";const r=await fetch("/seed-chunk?key="+encodeURIComponent(key)+"&part="+i,{method:"POST"});if(!r.ok){st.className="err";st.textContent="❌ "+await r.text();return}bar.style.width=Math.round(((i+1)/total)*100)+"%"}st.className="ok";st.textContent="✅ সম্পন্ন!"})().catch(e=>{st.className="err";st.textContent="❌ "+e.message});</script></body></html>`;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/seed") {
      const key = url.searchParams.get("key") || "";
      if (!env.WEBHOOK_SECRET || key !== env.WEBHOOK_SECRET) return new Response("Unauthorized", { status: 401 });
      return new Response(seedPageHtml(key, SEED_CHUNKS.length), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (request.method === "POST" && url.pathname === "/internal-advance") {
      const key = url.searchParams.get("key") || "";
      if (!env.WEBHOOK_SECRET || key !== env.WEBHOOK_SECRET) return new Response("Unauthorized", { status: 401 });
      const body = (await request.json()) as {
        sessionKey: string;
        sessionId: string;
        pollId: string;
        expiresAt: number;
        final: boolean;
      };
      if (body.final || Date.now() >= body.expiresAt) {
        await advanceAfterPollClosed(env, body.sessionKey, body.sessionId, body.pollId, ctx);
      } else {
        scheduleExactTimerHop(url.origin, env, body.sessionKey, body.sessionId, body.pollId, body.expiresAt, ctx);
      }
      return Response.json({ ok: true });
    }
    if (request.method === "POST" && url.pathname === "/seed-chunk") {
      const key = url.searchParams.get("key") || "";
      if (!env.WEBHOOK_SECRET || key !== env.WEBHOOK_SECRET) return new Response("Unauthorized", { status: 401 });
      const part = Number(url.searchParams.get("part"));
      if (!Number.isInteger(part) || part < 0 || part >= SEED_CHUNKS.length) return new Response("Invalid part", { status: 400 });
      await env.DB.batch(SEED_CHUNKS[part].map((sql) => env.DB.prepare(sql)));
      return Response.json({ ok: true, part });
    }
    if (request.method === "POST") {
      const bot = createBot(env, ctx);
      const handler = webhookCallback(bot, "cloudflare-mod", {
        secretToken: env.WEBHOOK_SECRET,
      });
      return handler(request);
    }
    return new Response("@quiz_bdbot Group-Ready Live Quiz Poll Worker is running!", { status: 200 });
  },

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(checkExpiredSessions(env, ctx));
  },
};
