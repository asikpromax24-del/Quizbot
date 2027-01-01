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
type NegMark = "none" | "1/3" | "1/4";

const TIMER_OPTIONS = [15, 20, 25, 30, 45, 60] as const;
const ROUND_OPTIONS = [10, 15, 25, 35, 50] as const;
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

interface QuizSession {
  chatId: number;
  userId: number;
  userName: string;
  lang: Lang;
  topicSlug: string;
  topicTitle: string;
  timer: number;
  negMark: NegMark;
  questions: QuestionRow[];
  index: number;
  correct: number;
  wrong: number;
  score: number;
  xpEarned: number;
  missedInRow: number;
  roundsPlayed: number;
  pollExpiresAt: number;
  isAI?: boolean;
  isCustom?: boolean;
  activePollId?: string;
}

interface PollMeta {
  sessionKey: string;
  correctIndex: number;
  qIndex: number;
}

function clamp(text: string, maxLen: number): string {
  const s = (text || "").replace(/\s+/g, " ").trim();
  return s.length <= maxLen ? s : s.slice(0, maxLen - 1) + "…";
}

function negPenalty(neg: NegMark): number {
  if (neg === "1/3") return 1 / 3;
  if (neg === "1/4") return 0.25;
  return 0;
}

function negLabel(neg: NegMark, lang: Lang): string {
  if (neg === "1/3") return "−1/3";
  if (neg === "1/4") return "−1/4";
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
      .text("🎯 Core 20 টপিক")
      .text("🇧🇩 বাংলাদেশ স্পেশাল")
      .row()
      .text("🤖 AI কাস্টম কুইজ")
      .text("⏱ টাইমার সেটিংস")
      .row()
      .text("🏆 লিডারবোর্ড")
      .text("📊 আমার প্রোফাইল")
      .row()
      .text("🌐 ভাষা / Language")
      .resized();
  }
  return new Keyboard()
    .text("🎯 Core 20 Topics")
    .text("🇧🇩 Bangladesh Special")
    .row()
    .text("🤖 AI Custom Quiz")
    .text("⏱ Timer Settings")
    .row()
    .text("🏆 Leaderboard")
    .text("📊 My Profile")
    .row()
    .text("🌐 ভাষা / Language")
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
  const label = lang === "bn" ? "ব্যাখ্যা" : "Meaning";
  await bot.api.sendMessage(chatId, `${label}: ${exp}`);
}

async function sendCurrentPoll(bot: Bot, env: Env, sessionKey: string, session: QuizSession): Promise<void> {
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

  session.activePollId = pollMsg.poll.id;
  session.pollExpiresAt = Date.now() + openPeriod * 1000;
  await env.KV_BINDING.put(sessionKey, JSON.stringify(session), { expirationTtl: 3600 });
  await addActiveSession(env.KV_BINDING, sessionKey);

  const meta: PollMeta = { sessionKey, correctIndex: correctIndex >= 0 ? correctIndex : 0, qIndex: session.index };
  await env.KV_BINDING.put(`poll:${pollMsg.poll.id}`, JSON.stringify(meta), { expirationTtl: 3600 });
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
  const scoreDisplay = Number.isInteger(session.score) ? String(session.score) : session.score.toFixed(2);

  if (reason === "inactivity") {
    await bot.api.sendMessage(
      session.chatId,
      session.lang === "bn"
        ? `❌ টানা ${MAX_MISSED_IN_ROW}টি প্রশ্নের উত্তর না দেওয়ায় কুইজ বাতিল হয়েছে।\nআবার শুরু করতে /startquiz দিন।\n\n${totalPlayed} রাউন্ডের স্কোর হিসাব করা হচ্ছে…`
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

  const note =
    session.isAI || session.isCustom
      ? session.lang === "bn"
        ? "\n<i>ℹ️ কাস্টম/AI কুইজের স্কোর গ্লোবাল লিডারবোর্ডে যুক্ত হয়নি।</i>"
        : "\n<i>ℹ️ Custom/AI quiz score is not counted in the global leaderboard.</i>"
      : "";

  const summary =
    session.lang === "bn"
      ? `🏆 <b>Quiz Results</b> — ${session.topicTitle}\n\n<blockquote>1) <b>${session.userName}</b> — ${scoreDisplay} points\n✅ সঠিক: <b>${session.correct}/${totalPlayed}</b> | ❌ ভুল: <b>${session.wrong}</b>\n🎯 নেগেটিভ: <b>${negLabel(session.negMark, "bn")}</b> | ⭐ XP: <b>+${session.xpEarned}</b></blockquote>${note}\n\nআবার খেলতে /startquiz দিন!`
      : `🏆 <b>Quiz Results</b> — ${session.topicTitle}\n\n<blockquote>1) <b>${session.userName}</b> — ${scoreDisplay} points\n✅ Correct: <b>${session.correct}/${totalPlayed}</b> | ❌ Wrong: <b>${session.wrong}</b>\n🎯 Negative: <b>${negLabel(session.negMark, "en")}</b> | ⭐ XP: <b>+${session.xpEarned}</b></blockquote>${note}\n\nStart Quiz again with /startquiz`;

  const kb = new InlineKeyboard()
    .text(session.lang === "bn" ? "🔄 আবার খেলুন" : "🔄 Play Again", session.isAI || session.isCustom ? "menu:core" : `topic:${session.topicSlug}`)
    .text(session.lang === "bn" ? "📚 অন্য টপিক" : "📚 More Topics", "menu:core");

  await bot.api.sendMessage(session.chatId, summary, { parse_mode: "HTML", reply_markup: kb });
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

  let raw = (response?.response || "").trim();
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

function createBot(env: Env): Bot {
  const bot = new Bot(env.BOT_TOKEN);

  bot.command("start", async (ctx) => {
    if (!ctx.from) return;
    await getOrCreateUser(env.DB, ctx.from);
    const kb = new InlineKeyboard()
      .text("🇧🇩 বাংলা (Bangla)", "lang:bn")
      .text("🇬🇧 English", "lang:en");
    await ctx.reply(
      `🎯 <b>@quiz_bdbot</b> — Live Quiz Poll Bot!\n\n<blockquote>⏱ লাইভ টাইমার (15s–60s) + রাউন্ড সিলেক্টর (10–50)\n➖ নেগেটিভ মার্কিং (-1/3, -1/4, No Negative)\n❌ টানা ৩টা মিস করলে অটো-ক্যান্সেল + রেজাল্ট</blockquote>\n\nআপনার পছন্দের ভাষা নির্বাচন করুন / Choose your language:`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  const showTopics = async (ctx: any, category: "core_20" | "bangladesh_special") => {
    const user = await getOrCreateUser(env.DB, ctx.from);
    const { results } = await env.DB.prepare(
      "SELECT slug, category, icon, name_bn, name_en FROM topics WHERE category = ? ORDER BY sort_order"
    )
      .bind(category)
      .all<TopicRow>();

    if (!results || results.length === 0) {
      return ctx.reply("⚠️ Database has no topics yet. Please open the /seed URL once.");
    }

    const kb = new InlineKeyboard();
    results.forEach((t, i) => {
      kb.text(`${t.icon} ${user.lang === "bn" ? t.name_bn : t.name_en}`, `topic:${t.slug}`);
      if (i % 2 === 1) kb.row();
    });

    const heading =
      category === "core_20"
        ? user.lang === "bn"
          ? "🎯 <b>Core 20 টপিক</b> (২,০০০টি প্রশ্ন)\nএকটি টপিক বেছে নিন:"
          : "🎯 <b>Core 20 Topics</b> (2,000 Qs)\nSelect the Quiz Subject:"
        : user.lang === "bn"
          ? "🇧🇩 <b>বাংলাদেশ স্পেশাল</b> (৩০০টি প্রশ্ন)\nএকটি টপিক বেছে নিন:"
          : "🇧🇩 <b>Bangladesh Special</b> (300 Qs)\nSelect the Quiz Subject:";

    await ctx.reply(heading, { parse_mode: "HTML", reply_markup: kb });
  };

  bot.command("startquiz", (ctx) => showTopics(ctx, "core_20"));

  bot.command("cancelquiz", async (ctx) => {
    if (!ctx.from) return;
    const chatId = ctx.chat.id;
    const sessionKey = `sess:${chatId}:${ctx.from.id}`;
    const raw = await env.KV_BINDING.get(sessionKey);
    if (!raw) {
      return ctx.reply("কোনো চলমান কুইজ নেই। শুরু করতে /startquiz দিন। / No active quiz. Send /startquiz to start.");
    }
    const session = JSON.parse(raw) as QuizSession;
    await finishQuiz(bot, env, sessionKey, session, "cancelled");
  });

  bot.command("createquiz", async (ctx) => {
    if (!ctx.from) return;
    const u = await getOrCreateUser(env.DB, ctx.from);
    await env.KV_BINDING.put(`custom_wait:${ctx.from.id}`, "1", { expirationTtl: 600 });
    const sample = `What is the capital of Bangladesh?\na) Chattogram\nb) Dhaka\nc) Khulna\nd) Rajshahi\nans) b`;
    await ctx.reply(
      u.lang === "bn"
        ? `📝 <b>নিজের কুইজ তৈরি করুন</b>\nনিচের ফরম্যাটে প্রশ্ন পাঠান:\n<pre>${sample}</pre>`
        : `📝 <b>Create Your Own Quiz</b>\nPaste questions in this exact format:\n<pre>${sample}</pre>`,
      { parse_mode: "HTML" }
    );
  });

  bot.callbackQuery(/^lang:(bn|en)$/, async (ctx) => {
    const lang = ctx.match[1] as Lang;
    await getOrCreateUser(env.DB, ctx.from);
    await env.DB.prepare("UPDATE users SET lang = ?, updated_at = datetime('now') WHERE telegram_id = ?")
      .bind(lang, ctx.from.id)
      .run();
    await ctx.answerCallbackQuery();
    await ctx.reply(
      lang === "bn"
        ? `স্বাগতম! ভাষা <b>বাংলা</b> সেট করা হয়েছে।\nনিচের মেনু বা /startquiz দিয়ে শুরু করুন!`
        : `Welcome! Language set to <b>English</b>.\nUse the menu below or /startquiz to begin!`,
      { parse_mode: "HTML", reply_markup: mainMenuKeyboard(lang) }
    );
  });

  bot.hears(["🌐 ভাষা / Language"], async (ctx) => {
    const kb = new InlineKeyboard().text("🇧🇩 বাংলা", "lang:bn").text("🇬🇧 English", "lang:en");
    await ctx.reply("ভাষা নির্বাচন করুন / Choose language:", { reply_markup: kb });
  });

  bot.hears(["⏱ টাইমার সেটিংস", "⏱ Timer Settings"], async (ctx) => {
    const user = await getOrCreateUser(env.DB, ctx.from!);
    const kb = new InlineKeyboard();
    for (const s of TIMER_OPTIONS) {
      kb.text(s === user.timer_seconds ? `✅ ${s} Seconds` : `${s} Seconds`, `timer:${s}`).row();
    }
    await ctx.reply(
      user.lang === "bn"
        ? `⏱ ডিফল্ট টাইম লিমিট বেছে নিন (বর্তমান: <b>${user.timer_seconds}s</b>):`
        : `⏱ Select default time limit (Current: <b>${user.timer_seconds}s</b>):`,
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
    await ctx.editMessageText(`✅ Timer updated to <b>${sec} seconds</b>.`, { parse_mode: "HTML" });
  });

  bot.hears(["🎯 Core 20 টপিক", "🎯 Core 20 Topics"], (ctx) => showTopics(ctx, "core_20"));
  bot.hears(["🇧🇩 বাংলাদেশ স্পেশাল", "🇧🇩 Bangladesh Special"], (ctx) => showTopics(ctx, "bangladesh_special"));
  bot.callbackQuery("menu:core", async (ctx) => {
    await ctx.answerCallbackQuery();
    await showTopics(ctx, "core_20");
  });

  // Step 1: Topic -> Pick Timer (15, 20, 25, 30, 45, 60 Seconds)
  bot.callbackQuery(/^topic:(.+)$/, async (ctx) => {
    const slug = ctx.match[1];
    const user = await getOrCreateUser(env.DB, ctx.from);
    const topic = await env.DB.prepare("SELECT * FROM topics WHERE slug = ?").bind(slug).first<TopicRow>();
    if (!topic) return ctx.answerCallbackQuery({ text: "Topic not found" });

    const name = `${topic.icon} ${user.lang === "bn" ? topic.name_bn : topic.name_en}`;
    const who = ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name;
    const kb = new InlineKeyboard();
    for (const sec of TIMER_OPTIONS) {
      kb.text(`${sec} Seconds`, `rnd:${slug}:${sec}`).row();
    }
    await ctx.answerCallbackQuery();
    await ctx.reply(
      user.lang === "bn"
        ? `<b>${who}</b> বেছে নিয়েছেন <b>${name}</b>\n\nপ্রতিটি পোলের টাইম লিমিট সিলেক্ট করুন:`
        : `<b>${who}</b> chose <b>${name}</b>\n\nSelect the time limit for each poll:`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  // Step 2: Timer -> Pick Rounds (10, 15, 25, 35, 50)
  bot.callbackQuery(/^rnd:([^:]+):(\d+)$/, async (ctx) => {
    const slug = ctx.match[1];
    const sec = Number(ctx.match[2]);
    const user = await getOrCreateUser(env.DB, ctx.from);
    const who = ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name;
    const kb = new InlineKeyboard();
    for (const r of ROUND_OPTIONS) {
      kb.text(`${r} Round`, `neg:${slug}:${sec}:${r}`).row();
    }
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      user.lang === "bn"
        ? `<b>${who}</b> সিলেক্ট করেছেন <b>${sec} সেকেন্ড</b>।\n\nকতটি রাউন্ড (প্রশ্ন) খেলতে চান?`
        : `<b>${who}</b> selected <b>${sec} seconds</b>.\n\nHow many rounds?`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  // Step 3: Rounds -> Pick Negative Marking (-1/3, -1/4, No Negative)
  bot.callbackQuery(/^neg:([^:]+):(\d+):(\d+)$/, async (ctx) => {
    const slug = ctx.match[1];
    const sec = Number(ctx.match[2]);
    const rounds = Number(ctx.match[3]);
    const user = await getOrCreateUser(env.DB, ctx.from);
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard()
      .text("− 1/3", `go:${slug}:${sec}:${rounds}:1/3`)
      .text("− 1/4", `go:${slug}:${sec}:${rounds}:1/4`)
      .text(user.lang === "bn" ? "❌ নেই" : "❌ No Negative", `go:${slug}:${sec}:${rounds}:none`);
    await ctx.editMessageText(
      user.lang === "bn"
        ? `⚠️ <b>নেগেটিভ মার্কিং সিলেক্ট করুন:</b> (${rounds} রাউন্ড, ${sec}s)`
        : `⚠️ <b>Select Negative Marking:</b> (${rounds} rounds, ${sec}s)`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  // Step 4: Start Native Quiz Poll!
  bot.callbackQuery(/^go:([^:]+):(\d+):(\d+):(none|1\/3|1\/4)$/, async (ctx) => {
    const slug = ctx.match[1];
    const sec = Number(ctx.match[2]);
    const rounds = Number(ctx.match[3]);
    const neg = ctx.match[4] as NegMark;
    const chatId = ctx.chat?.id ?? ctx.from.id;
    const user = await getOrCreateUser(env.DB, ctx.from);
    const topic = await env.DB.prepare("SELECT * FROM topics WHERE slug = ?").bind(slug).first<TopicRow>();
    if (!topic) return ctx.answerCallbackQuery({ text: "Topic not found" });

    const questions = await loadTopicQuestions(env.DB, slug, user.lang, rounds);
    if (!questions.length) {
      return ctx.answerCallbackQuery({ text: "No questions found in DB!" });
    }

    await ctx.answerCallbackQuery({ text: "Starting quiz!" });
    const topicTitle = `${topic.icon} ${user.lang === "bn" ? topic.name_bn : topic.name_en}`;
    const who = ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name;

    await ctx.editMessageText(
      user.lang === "bn"
        ? `🚀 <b>${who}</b> শুরু করেছেন <b>${topicTitle}</b> কুইজ!\n\n⏱ প্রতিটি প্রশ্নে সময়: <b>${sec} সেকেন্ড</b>\n🎯 মোট রাউন্ড: <b>${questions.length}</b>\n⚠️ নেগেটিভ: <b>${negLabel(neg, "bn")}</b>\nতৈরি হোন — কুইজ শুরু হচ্ছে! 🎯`
        : `🚀 <b>${who}</b> has started the <b>${topicTitle}</b> quiz!\n\n⏱ Time per question: <b>${sec} seconds</b>\n🎯 Total rounds: <b>${questions.length}</b>\n⚠️ Negative marking: <b>${negLabel(neg, "en")}</b>\nGet ready — the quiz begins now! 🎯`,
      { parse_mode: "HTML" }
    );

    const sessionKey = `sess:${chatId}:${ctx.from.id}`;
    const session: QuizSession = {
      chatId,
      userId: ctx.from.id,
      userName: who,
      lang: user.lang,
      topicSlug: slug,
      topicTitle,
      timer: sec,
      negMark: neg,
      questions,
      index: 0,
      correct: 0,
      wrong: 0,
      score: 0,
      xpEarned: 0,
      missedInRow: 0,
      roundsPlayed: 0,
      pollExpiresAt: Date.now() + sec * 1000,
    };
    await sendCurrentPoll(bot, env, sessionKey, session);
  });

  // Handle Native Quiz Poll Answers!
  bot.on("poll_answer", async (ctx) => {
    const ans = ctx.pollAnswer;
    const rawMeta = await env.KV_BINDING.get(`poll:${ans.poll_id}`);
    if (!rawMeta) return;
    const meta = JSON.parse(rawMeta) as PollMeta;
    const rawSess = await env.KV_BINDING.get(meta.sessionKey);
    if (!rawSess) return;
    const session = JSON.parse(rawSess) as QuizSession;

    if (meta.qIndex !== session.index) return;
    const chosen = ans.option_ids?.[0];
    if (chosen === undefined) return;

    await env.KV_BINDING.delete(`poll:${ans.poll_id}`);
    const q = session.questions[session.index];
    const isCorrect = chosen === meta.correctIndex;

    session.missedInRow = 0; // Reset inactivity counter on answer!
    session.roundsPlayed += 1;

    if (isCorrect) {
      session.correct += 1;
      session.score += 1;
      if (!session.isAI && !session.isCustom) {
        const gained = speedXp(q.difficulty, session.timer);
        session.xpEarned += gained;
        await env.DB.prepare(
          "UPDATE users SET xp = xp + ?, total_correct = total_correct + 1, total_answered = total_answered + 1, streak = streak + 1, updated_at = datetime('now') WHERE telegram_id = ?"
        )
          .bind(gained, ans.user.id)
          .run();
      }
    } else {
      session.wrong += 1;
      session.score -= negPenalty(session.negMark);
      if (!session.isAI && !session.isCustom) {
        await env.DB.prepare(
          "UPDATE users SET total_answered = total_answered + 1, streak = 0, updated_at = datetime('now') WHERE telegram_id = ?"
        )
          .bind(ans.user.id)
          .run();
      }
    }

    // Separate Meaning message just like Sizzle bot!
    await sendMeaning(bot, session.chatId, q, session.lang);

    session.index += 1;
    if (session.index >= session.questions.length) {
      await finishQuiz(bot, env, meta.sessionKey, session);
    } else {
      await sendCurrentPoll(bot, env, meta.sessionKey, session);
    }
  });

  bot.hears(["🤖 AI কাস্টম কুইজ", "🤖 AI Custom Quiz"], async (ctx) => {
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

  bot.hears(["📊 আমার প্রোফাইল", "📊 My Profile"], async (ctx) => {
    const u = await getOrCreateUser(env.DB, ctx.from!);
    const acc = u.total_answered > 0 ? Math.round((u.total_correct / u.total_answered) * 100) : 0;
    const text =
      u.lang === "bn"
        ? `📊 <b>আপনার প্রোফাইল</b>\n\n<blockquote>⭐ মোট XP: <b>${u.xp}</b>\n✅ সঠিক উত্তর: <b>${u.total_correct}/${u.total_answered}</b> (${acc}%)\n🔥 স্ট্রিক: <b>${u.streak}</b>\n⏱ টাইমার: <b>${u.timer_seconds}s</b></blockquote>`
        : `📊 <b>Your Profile</b>\n\n<blockquote>⭐ Total XP: <b>${u.xp}</b>\n✅ Accuracy: <b>${u.total_correct}/${u.total_answered}</b> (${acc}%)\n🔥 Streak: <b>${u.streak}</b>\n⏱ Timer: <b>${u.timer_seconds}s</b></blockquote>`;
    await ctx.reply(text, { parse_mode: "HTML" });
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
    await ctx.reply(`${heading}\n\n<blockquote>${lines.join("\n") || "—"}</blockquote>`, { parse_mode: "HTML" });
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
      if (!qs.length) {
        return ctx.reply("❌ Invalid format. Send /createquiz to see the exact format.");
      }
      const chatId = ctx.chat.id;
      const sessionKey = `sess:${chatId}:${ctx.from.id}`;
      const session: QuizSession = {
        chatId,
        userId: ctx.from.id,
        userName: ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name,
        lang: u.lang,
        topicSlug: "custom_text",
        topicTitle: "Custom Quiz",
        timer: u.timer_seconds || 25,
        negMark: "none",
        questions: qs,
        index: 0,
        correct: 0,
        wrong: 0,
        score: 0,
        xpEarned: 0,
        missedInRow: 0,
        roundsPlayed: 0,
        pollExpiresAt: Date.now() + (u.timer_seconds || 25) * 1000,
        isCustom: true,
      };
      await sendCurrentPoll(bot, env, sessionKey, session);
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
        const chatId = ctx.chat.id;
        const sessionKey = `sess:${chatId}:${ctx.from.id}`;
        const session: QuizSession = {
          chatId,
          userId: ctx.from.id,
          userName: ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name,
          lang: u.lang,
          topicSlug: "ai_custom",
          topicTitle: `🤖 AI: ${text}`,
          timer: u.timer_seconds || 25,
          negMark: "none",
          questions: qs,
          index: 0,
          correct: 0,
          wrong: 0,
          score: 0,
          xpEarned: 0,
          missedInRow: 0,
          roundsPlayed: 0,
          pollExpiresAt: Date.now() + (u.timer_seconds || 25) * 1000,
          isAI: true,
        };
        await sendCurrentPoll(bot, env, sessionKey, session);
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

// Scheduled inactivity checker (runs every 1 minute via Cloudflare Cron Trigger)
async function checkExpiredSessions(env: Env): Promise<void> {
  const rawIndex = await env.KV_BINDING.get(ACTIVE_INDEX_KEY);
  if (!rawIndex) return;
  const keys: string[] = JSON.parse(rawIndex);
  if (!keys.length) return;

  const bot = createBot(env);
  const now = Date.now();

  for (const sessionKey of keys) {
    const rawSess = await env.KV_BINDING.get(sessionKey);
    if (!rawSess) {
      await removeActiveSession(env.KV_BINDING, sessionKey);
      continue;
    }
    const session = JSON.parse(rawSess) as QuizSession;
    if (now < session.pollExpiresAt + 2000) continue; // Still active!

    if (session.activePollId) {
      await env.KV_BINDING.delete(`poll:${session.activePollId}`);
    }
    const q = session.questions[session.index];
    await sendMeaning(bot, session.chatId, q, session.lang);

    session.missedInRow += 1;
    session.roundsPlayed += 1;

    if (session.missedInRow >= MAX_MISSED_IN_ROW) {
      await finishQuiz(bot, env, sessionKey, session, "inactivity");
      continue;
    }

    session.index += 1;
    if (session.index >= session.questions.length) {
      await finishQuiz(bot, env, sessionKey, session);
    } else {
      await sendCurrentPoll(bot, env, sessionKey, session);
    }
  }
}

function seedPageHtml(key: string, totalChunks: number): string {
  return `<!DOCTYPE html><html lang="bn"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>@quiz_bdbot Setup</title><style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}.card{background:#1e293b;border-radius:16px;padding:24px;max-width:420px;width:100%;text-align:center}.bar-bg{background:#334155;border-radius:99px;height:14px;overflow:hidden;margin:14px 0}.bar{background:#22c55e;height:100%;width:0%;transition:width .25s ease}.ok{color:#4ade80}.err{color:#f87171}</style></head><body><div class="card"><h1>🎯 @quiz_bdbot</h1><p>২৩টি টপিক ও ২,৩০০টি প্রশ্ন লোড হচ্ছে…</p><div class="bar-bg"><div id="bar" class="bar"></div></div><div id="status">শুরু হচ্ছে… (0/${totalChunks})</div></div><script>const total=${totalChunks},key=${JSON.stringify(key)},bar=document.getElementById("bar"),st=document.getElementById("status");(async()=>{for(let i=0;i<total;i++){st.textContent="লোড হচ্ছে… ("+(i+1)+"/"+total+")";const r=await fetch("/seed-chunk?key="+encodeURIComponent(key)+"&part="+i,{method:"POST"});if(!r.ok){st.className="err";st.textContent="❌ "+await r.text();return}bar.style.width=Math.round(((i+1)/total)*100)+"%"}st.className="ok";st.textContent="✅ সম্পন্ন!"})().catch(e=>{st.className="err";st.textContent="❌ "+e.message});</script></body></html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/seed") {
      const key = url.searchParams.get("key") || "";
      if (!env.WEBHOOK_SECRET || key !== env.WEBHOOK_SECRET) return new Response("Unauthorized", { status: 401 });
      return new Response(seedPageHtml(key, SEED_CHUNKS.length), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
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
      const bot = createBot(env);
      const handler = webhookCallback(bot, "cloudflare-mod", {
        secretToken: env.WEBHOOK_SECRET,
      });
      return handler(request);
    }
    return new Response("@quiz_bdbot Live Quiz Poll Worker is running!", { status: 200 });
  },

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(checkExpiredSessions(env));
  },
};
