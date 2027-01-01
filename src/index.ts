import { SEED_CHUNKS } from "./seed_data";
import { Bot, InlineKeyboard, Keyboard, webhookCallback } from "grammy";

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

interface UserRow {
  telegram_id: number;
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

interface QuestionJoined {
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
  topicSlug: string;
  topicTitle: string;
  lang: Lang;
  timerSeconds: number;
  questionIds: string[];
  aiQuestions?: QuestionJoined[];
  isAI?: boolean;
  index: number;
  correct: number;
  xpEarned: number;
  eliminated: OptionId[];
  hintUsed: boolean;
  questionStartedAt: number;
  shuffleMap: Record<OptionId, OptionId>; // displayed -> original
}

const TIMER_OPTIONS = [25, 35, 45, 50, 60] as const;
const QUIZ_LENGTH = 10;
const AI_QUIZ_LENGTH = 5;
const AI_DAILY_LIMIT = 3;
const WORKERS_AI_MODEL = "@cf/meta/llama-3.1-8b-instruct";

function speedBonusXP(timerSeconds: number, elapsedSec: number): number {
  const base = 10;
  const timerBonus =
    timerSeconds === 25 ? 8 : timerSeconds === 35 ? 6 : timerSeconds === 45 ? 4 : timerSeconds === 50 ? 2 : 0;
  const fastBonus = elapsedSec <= Math.floor(timerSeconds * 0.4) ? 5 : 0;
  return base + timerBonus + fastBonus;
}

function progressBar(current: number, total: number): string {
  const filled = Math.round((current / total) * 10);
  return "▰".repeat(filled) + "▱".repeat(Math.max(0, 10 - filled));
}

function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function makeShuffle(): Record<OptionId, OptionId> {
  const orig: OptionId[] = ["A", "B", "C", "D"];
  const copy = [...orig];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return { A: copy[0], B: copy[1], C: copy[2], D: copy[3] };
}

function utcDayKey(): string {
  return new Date().toISOString().slice(0, 10);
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

async function getOrCreateUser(db: D1Database, tgUser: { id: number; username?: string; first_name?: string }): Promise<UserRow> {
  let row = await db.prepare("SELECT * FROM users WHERE telegram_id = ?").bind(tgUser.id).first<UserRow>();
  if (!row) {
    await db
      .prepare("INSERT OR IGNORE INTO users (telegram_id, username, first_name) VALUES (?, ?, ?)")
      .bind(tgUser.id, tgUser.username ?? null, tgUser.first_name ?? null)
      .run();
    row = (await db.prepare("SELECT * FROM users WHERE telegram_id = ?").bind(tgUser.id).first<UserRow>())!;
  }
  return row;
}

function optionText(q: QuestionJoined, origId: OptionId): string {
  switch (origId) {
    case "A": return q.option_a;
    case "B": return q.option_b;
    case "C": return q.option_c;
    case "D": return q.option_d;
  }
}

async function fetchQuestion(db: D1Database, session: QuizSession): Promise<QuestionJoined | null> {
  if (session.isAI && session.aiQuestions) {
    return session.aiQuestions[session.index] ?? null;
  }
  const qid = session.questionIds[session.index];
  return db
    .prepare(
      `SELECT q.id, q.topic_slug, q.difficulty, q.correct_option_id,
              t.question, t.option_a, t.option_b, t.option_c, t.option_d, t.hint, t.explanation
       FROM questions q
       JOIN question_translations t ON t.question_id = q.id AND t.lang = ?
       WHERE q.id = ?`
    )
    .bind(session.lang, qid)
    .first<QuestionJoined>();
}

function renderQuestionText(session: QuizSession, q: QuestionJoined, showHint = false): string {
  const num = session.index + 1;
  const total = session.questionIds.length;
  const bar = progressBar(num, total);
  const diffLabel =
    session.lang === "bn"
      ? q.difficulty === "easy" ? "সহজ" : q.difficulty === "medium" ? "মাঝারি" : "কঠিন"
      : q.difficulty.toUpperCase();

  const keys: OptionId[] = ["A", "B", "C", "D"];
  const optLines = keys
    .filter((k) => !session.eliminated.includes(k))
    .map((k) => `<b>${k}.</b> ${esc(optionText(q, session.shuffleMap[k]))}`)
    .join("\n");

  const aiTag = session.isAI
    ? session.lang === "bn"
      ? "\n<i>(AI প্র্যাকটিস — লিডারবোর্ডে যুক্ত হবে না)</i>"
      : "\n<i>(AI Practice — excluded from leaderboard)</i>"
    : "";

  const header =
    session.lang === "bn"
      ? `<b>${esc(session.topicTitle)}</b>  |  প্রশ্ন ${num}/${total}\n${bar}  ⏱ ${session.timerSeconds}s  •  ${diffLabel}${aiTag}`
      : `<b>${esc(session.topicTitle)}</b>  |  Q ${num}/${total}\n${bar}  ⏱ ${session.timerSeconds}s  •  ${diffLabel}${aiTag}`;

  const hintBlock = showHint
    ? `\n\n💡 <i>${session.lang === "bn" ? "হিন্ট" : "Hint"}: ${esc(q.hint)}</i>`
    : "";

  return `${header}\n\n<blockquote><b>${esc(q.question)}</b></blockquote>\n\n${optLines}${hintBlock}`;
}

function renderQuestionKeyboard(session: QuizSession): InlineKeyboard {
  const kb = new InlineKeyboard();
  const keys: OptionId[] = ["A", "B", "C", "D"];
  for (const k of keys) {
    if (!session.eliminated.includes(k)) {
      kb.text(k, `ans:${k}`);
    }
  }
  kb.row();
  if (session.eliminated.length === 0) {
    kb.text("50:50", "tool:5050");
  }
  if (!session.hintUsed) {
    kb.text(session.lang === "bn" ? "💡 হিন্ট" : "💡 Hint", "tool:hint");
  }
  kb.text(session.lang === "bn" ? "⏭ স্কিপ" : "⏭ Skip", "tool:skip");
  kb.row();
  if (!session.isAI) {
    kb.text(session.lang === "bn" ? "🚩 রিপোর্ট" : "🚩 Report", "tool:report");
  }
  kb.text(session.lang === "bn" ? "⏹ শেষ" : "⏹ End", "tool:end");
  return kb;
}

async function generateAIQuizQuestions(
  env: Env,
  topicInput: string,
  lang: Lang
): Promise<QuestionJoined[]> {
  const langName = lang === "bn" ? "Bengali (Bangla)" : "English";
  const systemPrompt =
    "You are an accurate quiz generator. Respond ONLY with a valid JSON array (no markdown fences, no commentary).";
  const userPrompt = `Create exactly ${AI_QUIZ_LENGTH} factual multiple-choice quiz questions in ${langName} about: "${topicInput}".
Each element must be a JSON object with exact keys:
- "difficulty": "easy" | "medium" | "hard"
- "question": concise question string in ${langName}
- "options": object with keys "A", "B", "C", "D" (4 distinct concise choices in ${langName})
- "correct_option_id": "A" | "B" | "C" | "D"
- "hint": short helpful hint in ${langName}
- "explanation": concise 1-sentence explanation in ${langName}
Output ONLY the JSON array.`;

  const res = (await env.AI.run(WORKERS_AI_MODEL, {
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    max_tokens: 1800,
    temperature: 0.4,
  })) as { response?: string };

  let raw = (res?.response ?? "").trim();
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start === -1 || end === -1) {
    throw new Error("AI did not return a JSON array");
  }
  raw = raw.slice(start, end + 1);
  const parsed = JSON.parse(raw) as Array<{
    difficulty?: string;
    question?: string;
    options?: Record<string, string>;
    correct_option_id?: string;
    hint?: string;
    explanation?: string;
  }>;

  const valid: QuestionJoined[] = [];
  for (let i = 0; i < parsed.length && valid.length < AI_QUIZ_LENGTH; i++) {
    const item = parsed[i];
    const cid = String(item.correct_option_id || "").toUpperCase() as OptionId;
    const opts = item.options;
    if (
      !item.question ||
      !opts ||
      !opts.A || !opts.B || !opts.C || !opts.D ||
      !["A", "B", "C", "D"].includes(cid)
    ) {
      continue;
    }
    const diff = item.difficulty === "easy" || item.difficulty === "hard" ? item.difficulty : "medium";
    valid.push({
      id: `AI-${Date.now()}-${i}`,
      topic_slug: "ai_custom",
      difficulty: diff,
      correct_option_id: cid,
      question: String(item.question).trim(),
      option_a: String(opts.A).trim(),
      option_b: String(opts.B).trim(),
      option_c: String(opts.C).trim(),
      option_d: String(opts.D).trim(),
      hint: String(item.hint || (lang === "bn" ? "মনোযোগ দিয়ে অপশনগুলো দেখুন।" : "Review each option carefully.")).trim(),
      explanation: String(item.explanation || "").trim(),
    });
  }
  if (valid.length === 0) {
    throw new Error("No valid questions parsed from AI response");
  }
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
      `🎯 <b>@quiz_bdbot</b> — 100% Free Bilingual Quiz Bot!\n\nআপনার পছন্দের ভাষা নির্বাচন করুন / Choose your preferred language:`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^lang:(bn|en)$/, async (ctx) => {
    const lang = ctx.match[1] as Lang;
    await getOrCreateUser(env.DB, ctx.from);
    await env.DB.prepare("UPDATE users SET lang = ?, updated_at = datetime('now') WHERE telegram_id = ?")
      .bind(lang, ctx.from.id)
      .run();
    await ctx.answerCallbackQuery();
    const welcome =
      lang === "bn"
        ? `স্বাগতম! আপনার ভাষা <b>বাংলা</b> সেট করা হয়েছে।\n\n<blockquote>নিচের মেনু থেকে <b>Core 20 টপিক</b> (২,০০০ প্রশ্ন), <b>বাংলাদেশ স্পেশাল</b> (৩০০ প্রশ্ন) অথবা <b>🤖 AI কাস্টম কুইজ</b> বেছে নিন!</blockquote>`
        : `Welcome! Your language is set to <b>English</b>.\n\n<blockquote>Pick <b>Core 20 Topics</b> (2,000 Qs), <b>Bangladesh Special</b> (300 Qs), or <b>🤖 AI Custom Quiz</b> below!</blockquote>`;
    await ctx.reply(welcome, { parse_mode: "HTML", reply_markup: mainMenuKeyboard(lang) });
  });

  bot.hears(["🌐 ভাষা / Language"], async (ctx) => {
    const kb = new InlineKeyboard().text("🇧🇩 বাংলা", "lang:bn").text("🇬🇧 English", "lang:en");
    await ctx.reply("ভাষা নির্বাচন করুন / Choose language:", { reply_markup: kb });
  });

  bot.hears(["⏱ টাইমার সেটিংস", "⏱ Timer Settings"], async (ctx) => {
    const user = await getOrCreateUser(env.DB, ctx.from!);
    const kb = new InlineKeyboard();
    for (const s of TIMER_OPTIONS) {
      kb.text(s === user.timer_seconds ? `✅ ${s}s` : `${s}s`, `timer:${s}`);
    }
    const msg =
      user.lang === "bn"
        ? `⏱ প্রতিটি প্রশ্নের টাইমার বেছে নিন (কম সময়ে বেশি স্পিড বোনাস XP!):\nবর্তমান টাইমার: <b>${user.timer_seconds} সেকেন্ড</b>`
        : `⏱ Choose your per-question timer (shorter timers earn higher speed bonus XP!):\nCurrent timer: <b>${user.timer_seconds}s</b>`;
    await ctx.reply(msg, { parse_mode: "HTML", reply_markup: kb });
  });

  bot.callbackQuery(/^timer:(\d+)$/, async (ctx) => {
    const sec = Number(ctx.match[1]);
    if (!TIMER_OPTIONS.includes(sec as (typeof TIMER_OPTIONS)[number])) {
      return ctx.answerCallbackQuery({ text: "Invalid timer" });
    }
    const user = await getOrCreateUser(env.DB, ctx.from);
    await env.DB.prepare("UPDATE users SET timer_seconds = ?, updated_at = datetime('now') WHERE telegram_id = ?")
      .bind(sec, ctx.from.id)
      .run();
    await ctx.answerCallbackQuery({ text: `${sec}s saved!` });
    const txt =
      user.lang === "bn"
        ? `✅ টাইমার <b>${sec} সেকেন্ড</b> সেট করা হয়েছে।`
        : `✅ Timer updated to <b>${sec} seconds</b>.`;
    await ctx.editMessageText(txt, { parse_mode: "HTML" });
  });

  bot.hears(["🤖 AI কাস্টম কুইজ", "🤖 AI Custom Quiz"], async (ctx) => {
    const u = await getOrCreateUser(env.DB, ctx.from!);
    const rlKey = `ai_rl:${ctx.from!.id}:${utcDayKey()}`;
    const used = Number((await env.KV_BINDING.get(rlKey)) || "0");
    if (used >= AI_DAILY_LIMIT) {
      const msg =
        u.lang === "bn"
          ? `⏳ আজকের মতো আপনার <b>${AI_DAILY_LIMIT}টি</b> ফ্রি AI কাস্টম কুইজ শেষ হয়েছে। আগামীকাল (UTC 00:00) আবার চেষ্টা করুন!`
          : `⏳ You've reached your daily limit of <b>${AI_DAILY_LIMIT}</b> AI custom quizzes. Try again tomorrow (UTC 00:00)!`;
      return ctx.reply(msg, { parse_mode: "HTML" });
    }
    await env.KV_BINDING.put(`ai_wait:${ctx.from!.id}`, "1", { expirationTtl: 300 });
    const remaining = AI_DAILY_LIMIT - used;
    const promptMsg =
      u.lang === "bn"
        ? `🤖 <b>AI কাস্টম কুইজ</b> (Workers AI)\n<blockquote>যেকোনো বিষয়ের নাম লিখে পাঠান (যেমন: <i>কোয়ান্টাম কম্পিউটিং</i>, <i>রোমান সাম্রাজ্য</i> বা <i>Python</i>)।\nবাকি দৈনিক সুযোগ: <b>${remaining}/${AI_DAILY_LIMIT}</b>\n\n<i>বি:দ্র: AI কুইজের স্কোর গ্লোবাল লিডারবোর্ডে যুক্ত হবে না।</i></blockquote>`
        : `🤖 <b>AI Custom Quiz</b> (Workers AI)\n<blockquote>Type any topic name (e.g., <i>Quantum Computing</i>, <i>Roman Empire</i>, or <i>Python</i>).\nRemaining today: <b>${remaining}/${AI_DAILY_LIMIT}</b>\n\n<i>Note: AI quiz scores are excluded from the global leaderboard.</i></blockquote>`;
    await ctx.reply(promptMsg, { parse_mode: "HTML" });
  });

  const showTopics = async (ctx: any, category: "core_20" | "bangladesh_special") => {
    const user = await getOrCreateUser(env.DB, ctx.from);
    const { results } = await env.DB.prepare(
      "SELECT slug, category, icon, name_bn, name_en FROM topics WHERE category = ? ORDER BY sort_order"
    )
      .bind(category)
      .all<TopicRow>();

    if (!results || results.length === 0) {
      const emptyMsg =
        user.lang === "bn"
          ? "⚠️ ডাটাবেসে এখনো প্রশ্ন লোড করা হয়নি। ব্রাউজারে <code>/seed</code> লিংকটি একবার ওপেন করুন।"
          : "⚠️ Questions are not loaded yet. Please open the <code>/seed</code> URL once in your browser.";
      return ctx.reply(emptyMsg, { parse_mode: "HTML" });
    }

    const kb = new InlineKeyboard();
    results.forEach((t, i) => {
      const label = `${t.icon} ${user.lang === "bn" ? t.name_bn : t.name_en}`;
      kb.text(label, `start:${t.slug}`);
      if (i % 2 === 1) kb.row();
    });

    const heading =
      category === "core_20"
        ? user.lang === "bn"
          ? "🎯 <b>Core 20 Topics</b> (২,০০০টি প্রশ্ন)\nএকটি বিষয় বেছে নিন:"
          : "🎯 <b>Core 20 Topics</b> (2,000 Qs)\nChoose a topic:"
        : user.lang === "bn"
          ? "🇧🇩 <b>বাংলাদেশ স্পেশাল</b> (৩০০টি প্রশ্ন)\nএকটি বিষয় বেছে নিন:"
          : "🇧🇩 <b>Bangladesh Special</b> (300 Qs)\nChoose a topic:";

    await ctx.reply(heading, { parse_mode: "HTML", reply_markup: kb });
  };

  bot.hears(["🎯 Core 20 টপিক", "🎯 Core 20 Topics"], (ctx) => showTopics(ctx, "core_20"));
  bot.hears(["🇧🇩 বাংলাদেশ স্পেশাল", "🇧🇩 Bangladesh Special"], (ctx) => showTopics(ctx, "bangladesh_special"));

  bot.hears(["📊 আমার প্রোফাইল", "📊 My Profile"], async (ctx) => {
    const u = await getOrCreateUser(env.DB, ctx.from!);
    const acc = u.total_answered > 0 ? Math.round((u.total_correct / u.total_answered) * 100) : 0;
    const text =
      u.lang === "bn"
        ? `📊 <b>আপনার প্রোফাইল</b>\n\n<blockquote>⭐ মোট XP: <b>${u.xp}</b>\n✅ সঠিক উত্তর: <b>${u.total_correct}/${u.total_answered}</b> (${acc}%)\n🔥 বর্তমান স্ট্রিক: <b>${u.streak}</b>\n⏱ টাইমার: <b>${u.timer_seconds}s</b></blockquote>`
        : `📊 <b>Your Profile</b>\n\n<blockquote>⭐ Total XP: <b>${u.xp}</b>\n✅ Accuracy: <b>${u.total_correct}/${u.total_answered}</b> (${acc}%)\n🔥 Streak: <b>${u.streak}</b>\n⏱ Timer: <b>${u.timer_seconds}s</b></blockquote>`;
    await ctx.reply(text, { parse_mode: "HTML" });
  });

  bot.hears(["🏆 লিডারবোর্ড", "🏆 Leaderboard"], async (ctx) => {
    const u = await getOrCreateUser(env.DB, ctx.from!);
    const { results } = await env.DB.prepare(
      "SELECT first_name, username, xp, total_correct FROM users ORDER BY xp DESC LIMIT 10"
    ).all<{ first_name: string | null; username: string | null; xp: number; total_correct: number }>();

    const lines = results.map((r, i) => {
      const medal = i === 0 ? "🥇" : i === 1 ? "🥈" : i === 2 ? "🥉" : `${i + 1}.`;
      const name = esc(r.first_name || r.username || "Player");
      return `${medal} <b>${name}</b> — ${r.xp} XP (${r.total_correct}✅)`;
    });
    const title = u.lang === "bn" ? "🏆 <b>গ্লোবাল লিডারবোর্ড (Top 10)</b>" : "🏆 <b>Global Leaderboard (Top 10)</b>";
    await ctx.reply(`${title}\n\n<blockquote>${lines.join("\n") || "No scores yet."}</blockquote>`, {
      parse_mode: "HTML",
    });
  });

  // Handle plain text topic input when user requested AI Custom Quiz
  bot.on("message:text", async (ctx) => {
    const waitKey = `ai_wait:${ctx.from.id}`;
    const waiting = await env.KV_BINDING.get(waitKey);
    if (!waiting) return;

    const topicInput = ctx.message.text.trim().slice(0, 80);
    if (topicInput.startsWith("/") || topicInput.length < 2) return;

    await env.KV_BINDING.delete(waitKey);
    const user = await getOrCreateUser(env.DB, ctx.from);
    const rlKey = `ai_rl:${ctx.from.id}:${utcDayKey()}`;
    const used = Number((await env.KV_BINDING.get(rlKey)) || "0");
    if (used >= AI_DAILY_LIMIT) return;

    const loadingMsg = await ctx.reply(
      user.lang === "bn"
        ? `⏳ <b>${esc(topicInput)}</b> বিষয়ে ${AI_QUIZ_LENGTH}টি প্রশ্ন তৈরি করা হচ্ছে...`
        : `⏳ Generating ${AI_QUIZ_LENGTH} questions on <b>${esc(topicInput)}</b>...`,
      { parse_mode: "HTML" }
    );

    try {
      const aiQuestions = await generateAIQuizQuestions(env, topicInput, user.lang);
      await env.KV_BINDING.put(rlKey, String(used + 1), { expirationTtl: 86400 });

      const session: QuizSession = {
        topicSlug: "ai_custom",
        topicTitle: `🤖 ${topicInput}`,
        lang: user.lang,
        timerSeconds: user.timer_seconds,
        questionIds: aiQuestions.map((q) => q.id),
        aiQuestions,
        isAI: true,
        index: 0,
        correct: 0,
        xpEarned: 0,
        eliminated: [],
        hintUsed: false,
        questionStartedAt: Date.now(),
        shuffleMap: makeShuffle(),
      };

      await env.KV_BINDING.put(`sess:${ctx.from.id}`, JSON.stringify(session), { expirationTtl: 3600 });
      await ctx.api.editMessageText(
        ctx.chat.id,
        loadingMsg.message_id,
        renderQuestionText(session, aiQuestions[0]),
        { parse_mode: "HTML", reply_markup: renderQuestionKeyboard(session) }
      );
    } catch {
      await ctx.api.editMessageText(
        ctx.chat.id,
        loadingMsg.message_id,
        user.lang === "bn"
          ? "⚠️ দুঃখিত, এই মুহূর্তে AI প্রশ্ন তৈরি করা যায়নি। দয়া করে একটু পর আবার চেষ্টা করুন।"
          : "⚠️ Sorry, couldn't generate AI questions right now. Please try again shortly."
      );
    }
  });

  bot.callbackQuery(/^start:(.+)$/, async (ctx) => {
    const slug = ctx.match[1];
    const user = await getOrCreateUser(env.DB, ctx.from);
    const topic = await env.DB.prepare("SELECT * FROM topics WHERE slug = ?").bind(slug).first<TopicRow>();
    if (!topic) return ctx.answerCallbackQuery({ text: "Topic not found" });

    const { results } = await env.DB.prepare(
      "SELECT id FROM questions WHERE topic_slug = ? ORDER BY RANDOM() LIMIT ?"
    )
      .bind(slug, QUIZ_LENGTH)
      .all<{ id: string }>();

    if (!results.length) return ctx.answerCallbackQuery({ text: "No questions available" });

    const session: QuizSession = {
      topicSlug: slug,
      topicTitle: `${topic.icon} ${user.lang === "bn" ? topic.name_bn : topic.name_en}`,
      lang: user.lang,
      timerSeconds: user.timer_seconds,
      questionIds: results.map((r) => r.id),
      index: 0,
      correct: 0,
      xpEarned: 0,
      eliminated: [],
      hintUsed: false,
      questionStartedAt: Date.now(),
      shuffleMap: makeShuffle(),
    };

    const q = await fetchQuestion(env.DB, session);
    if (!q) return ctx.answerCallbackQuery({ text: "Error loading question" });

    await env.KV_BINDING.put(`sess:${ctx.from.id}`, JSON.stringify(session), { expirationTtl: 3600 });
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(renderQuestionText(session, q), {
      parse_mode: "HTML",
      reply_markup: renderQuestionKeyboard(session),
    });
  });

  const advanceOrFinish = async (ctx: any, session: QuizSession, feedbackPrefix: string) => {
    session.index += 1;
    session.eliminated = [];
    session.hintUsed = false;
    session.questionStartedAt = Date.now();
    session.shuffleMap = makeShuffle();

    if (session.index >= session.questionIds.length) {
      await env.KV_BINDING.delete(`sess:${ctx.from.id}`);
      const xpLine = session.isAI
        ? session.lang === "bn"
          ? `<i>(AI প্র্যাকটিস — লিডারবোর্ডে যুক্ত হয়নি)</i>`
          : `<i>(AI Practice — excluded from leaderboard)</i>`
        : `⭐ ${session.lang === "bn" ? "অর্জিত XP" : "XP Earned"}: <b>+${session.xpEarned}</b>`;

      const summary =
        session.lang === "bn"
          ? `${feedbackPrefix}\n\n🎉 <b>কুইজ সম্পন্ন!</b>\n<blockquote>📌 বিষয়: ${esc(session.topicTitle)}\n✅ সঠিক: <b>${session.correct}/${session.questionIds.length}</b>\n${xpLine}</blockquote>`
          : `${feedbackPrefix}\n\n🎉 <b>Quiz Complete!</b>\n<blockquote>📌 Topic: ${esc(session.topicTitle)}\n✅ Score: <b>${session.correct}/${session.questionIds.length}</b>\n${xpLine}</blockquote>`;
      await ctx.editMessageText(summary, { parse_mode: "HTML" });
      return;
    }

    const nextQ = await fetchQuestion(env.DB, session);
    if (!nextQ) return;
    await env.KV_BINDING.put(`sess:${ctx.from.id}`, JSON.stringify(session), { expirationTtl: 3600 });
    await ctx.editMessageText(`${feedbackPrefix}\n\n${renderQuestionText(session, nextQ)}`, {
      parse_mode: "HTML",
      reply_markup: renderQuestionKeyboard(session),
    });
  };

  bot.callbackQuery(/^ans:(A|B|C|D)$/, async (ctx) => {
    const raw = await env.KV_BINDING.get(`sess:${ctx.from.id}`);
    if (!raw) return ctx.answerCallbackQuery({ text: "No active quiz." });
    const session: QuizSession = JSON.parse(raw);
    const q = await fetchQuestion(env.DB, session);
    if (!q) return ctx.answerCallbackQuery({ text: "Question missing." });

    const chosenDisp = ctx.match[1] as OptionId;
    const chosenOrig = session.shuffleMap[chosenDisp];
    const elapsedSec = Math.round((Date.now() - session.questionStartedAt) / 1000);
    const timedOut = elapsedSec > session.timerSeconds;
    const isCorrect = !timedOut && chosenOrig === q.correct_option_id;

    let feedback = "";
    if (isCorrect) {
      const gained = session.isAI ? 0 : speedBonusXP(session.timerSeconds, elapsedSec);
      session.correct += 1;
      session.xpEarned += gained;
      if (!session.isAI) {
        await env.DB.prepare(
          "UPDATE users SET xp = xp + ?, total_correct = total_correct + 1, total_answered = total_answered + 1, streak = streak + 1, updated_at = datetime('now') WHERE telegram_id = ?"
        )
          .bind(gained, ctx.from.id)
          .run();
      }
      feedback = session.isAI
        ? session.lang === "bn"
          ? `✅ <b>সঠিক!</b> (${elapsedSec}s)\n<i>${esc(q.explanation)}</i>`
          : `✅ <b>Correct!</b> (${elapsedSec}s)\n<i>${esc(q.explanation)}</i>`
        : session.lang === "bn"
          ? `✅ <b>সঠিক!</b> (+${gained} XP, ${elapsedSec}s)\n<i>${esc(q.explanation)}</i>`
          : `✅ <b>Correct!</b> (+${gained} XP, ${elapsedSec}s)\n<i>${esc(q.explanation)}</i>`;
    } else {
      if (!session.isAI) {
        await env.DB.prepare(
          "UPDATE users SET total_answered = total_answered + 1, streak = 0, updated_at = datetime('now') WHERE telegram_id = ?"
        )
          .bind(ctx.from.id)
          .run();
      }
      const correctAns = optionText(q, q.correct_option_id);
      const reason = timedOut
        ? session.lang === "bn" ? "⏰ সময় শেষ!" : "⏰ Time's up!"
        : session.lang === "bn" ? "❌ ভুল উত্তর!" : "❌ Wrong answer!";
      feedback = `${reason} <b>${esc(correctAns)}</b>\n<i>${esc(q.explanation)}</i>`;
    }

    await ctx.answerCallbackQuery();
    await advanceOrFinish(ctx, session, feedback);
  });

  bot.callbackQuery("tool:5050", async (ctx) => {
    const raw = await env.KV_BINDING.get(`sess:${ctx.from.id}`);
    if (!raw) return ctx.answerCallbackQuery({ text: "No active quiz." });
    const session: QuizSession = JSON.parse(raw);
    const q = await fetchQuestion(env.DB, session);
    if (!q) return ctx.answerCallbackQuery();

    const wrongDisp = (["A", "B", "C", "D"] as OptionId[]).filter(
      (k) => session.shuffleMap[k] !== q.correct_option_id
    );
    session.eliminated = wrongDisp.slice(0, 2);
    await env.KV_BINDING.put(`sess:${ctx.from.id}`, JSON.stringify(session), { expirationTtl: 3600 });
    await ctx.answerCallbackQuery({ text: "50:50 applied!" });
    await ctx.editMessageText(renderQuestionText(session, q, session.hintUsed), {
      parse_mode: "HTML",
      reply_markup: renderQuestionKeyboard(session),
    });
  });

  bot.callbackQuery("tool:hint", async (ctx) => {
    const raw = await env.KV_BINDING.get(`sess:${ctx.from.id}`);
    if (!raw) return ctx.answerCallbackQuery({ text: "No active quiz." });
    const session: QuizSession = JSON.parse(raw);
    const q = await fetchQuestion(env.DB, session);
    if (!q) return ctx.answerCallbackQuery();

    session.hintUsed = true;
    await env.KV_BINDING.put(`sess:${ctx.from.id}`, JSON.stringify(session), { expirationTtl: 3600 });
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(renderQuestionText(session, q, true), {
      parse_mode: "HTML",
      reply_markup: renderQuestionKeyboard(session),
    });
  });

  bot.callbackQuery("tool:skip", async (ctx) => {
    const raw = await env.KV_BINDING.get(`sess:${ctx.from.id}`);
    if (!raw) return ctx.answerCallbackQuery({ text: "No active quiz." });
    const session: QuizSession = JSON.parse(raw);
    await ctx.answerCallbackQuery({ text: "Skipped" });
    await advanceOrFinish(ctx, session, session.lang === "bn" ? "⏭ প্রশ্নটি স্কিপ করা হয়েছে।" : "⏭ Question skipped.");
  });

  bot.callbackQuery("tool:report", async (ctx) => {
    const raw = await env.KV_BINDING.get(`sess:${ctx.from.id}`);
    if (!raw) return ctx.answerCallbackQuery({ text: "No active quiz." });
    const session: QuizSession = JSON.parse(raw);
    if (session.isAI) return ctx.answerCallbackQuery({ text: "AI questions are not stored." });
    const qid = session.questionIds[session.index];
    await env.DB.prepare("INSERT INTO question_reports (telegram_id, question_id) VALUES (?, ?)")
      .bind(ctx.from.id, qid)
      .run();
    await ctx.answerCallbackQuery({
      text: session.lang === "bn" ? "রিপোর্ট গ্রহণ করা হয়েছে। ধন্যবাদ!" : "Report submitted. Thank you!",
      show_alert: true,
    });
  });

  bot.callbackQuery("tool:end", async (ctx) => {
    const raw = await env.KV_BINDING.get(`sess:${ctx.from.id}`);
    if (!raw) return ctx.answerCallbackQuery({ text: "No active quiz." });
    const session: QuizSession = JSON.parse(raw);
    await env.KV_BINDING.delete(`sess:${ctx.from.id}`);
    await ctx.answerCallbackQuery();
    const msg =
      session.lang === "bn"
        ? `⏹ কুইজ শেষ করা হয়েছে।\n<blockquote>✅ সঠিক: <b>${session.correct}/${session.index}</b>${session.isAI ? "" : `\n⭐ XP: <b>+${session.xpEarned}</b>`}</blockquote>`
        : `⏹ Quiz ended.\n<blockquote>✅ Score: <b>${session.correct}/${session.index}</b>${session.isAI ? "" : `\n⭐ XP: <b>+${session.xpEarned}</b>`}</blockquote>`;
    await ctx.editMessageText(msg, { parse_mode: "HTML" });
  });

  return bot;
}

function seedPageHtml(key: string, totalChunks: number): string {
  return `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>@quiz_bdbot Database Setup</title>
<style>
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}
  .card{background:#1e293b;border-radius:16px;padding:24px;max-width:420px;width:100%;text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.4)}
  h1{font-size:20px;margin:0 0 8px}
  p{color:#cbd5e1;font-size:14px;margin:0 0 18px}
  .bar-bg{background:#334155;border-radius:99px;height:14px;overflow:hidden;margin:14px 0}
  .bar{background:#22c55e;height:100%;width:0%;transition:width .25s ease}
  .status{font-size:15px;font-weight:600;margin-top:10px}
  .ok{color:#4ade80}
  .err{color:#f87171}
</style>
</head>
<body>
<div class="card">
  <h1>🎯 @quiz_bdbot</h1>
  <p>২৩টি টপিক ও ২,৩০০টি প্রশ্ন ডাটাবেসে লোড হচ্ছে…</p>
  <div class="bar-bg"><div id="bar" class="bar"></div></div>
  <div id="status" class="status">শুরু হচ্ছে… (0/${totalChunks})</div>
</div>
<script>
const total = ${totalChunks};
const key = ${JSON.stringify(key)};
const bar = document.getElementById("bar");
const statusEl = document.getElementById("status");

async function run() {
  for (let i = 0; i < total; i++) {
    statusEl.textContent = "লোড হচ্ছে… (" + (i + 1) + "/" + total + ")";
    const res = await fetch("/seed-chunk?key=" + encodeURIComponent(key) + "&part=" + i, { method: "POST" });
    if (!res.ok) {
      const txt = await res.text();
      statusEl.className = "status err";
      statusEl.textContent = "❌ এরর (part " + i + "): " + txt;
      return;
    }
    bar.style.width = Math.round(((i + 1) / total) * 100) + "%";
  }
  statusEl.className = "status ok";
  statusEl.textContent = "✅ সম্পন্ন! সব ২,৩০০টি প্রশ্ন লোড হয়ে গেছে। এখন টেলিগ্রামে গিয়ে কুইজ খেলুন!";
}
run().catch(e => {
  statusEl.className = "status err";
  statusEl.textContent = "❌ " + e.message;
});
</script>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // One-tap auto-seeding UI (protected by WEBHOOK_SECRET)
    if (request.method === "GET" && url.pathname === "/seed") {
      const key = url.searchParams.get("key") || "";
      if (!env.WEBHOOK_SECRET || key !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized: invalid ?key=", { status: 401 });
      }
      return new Response(seedPageHtml(key, SEED_CHUNKS.length), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    // Batch insert endpoint called automatically by /seed page
    if (request.method === "POST" && url.pathname === "/seed-chunk") {
      const key = url.searchParams.get("key") || "";
      if (!env.WEBHOOK_SECRET || key !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const part = Number(url.searchParams.get("part"));
      if (!Number.isInteger(part) || part < 0 || part >= SEED_CHUNKS.length) {
        return new Response("Invalid part", { status: 400 });
      }
      const stmts = SEED_CHUNKS[part].map((sql) => env.DB.prepare(sql));
      await env.DB.batch(stmts);
      return Response.json({ ok: true, part, inserted: stmts.length });
    }

    // Telegram Webhook handler
    if (request.method === "POST") {
      const bot = createBot(env);
      const handler = webhookCallback(bot, "cloudflare-mod", {
        secretToken: env.WEBHOOK_SECRET,
      });
      return handler(request);
    }

    return new Response("@quiz_bdbot Cloudflare Worker (with Workers AI) is running!", { status: 200 });
  },
};
