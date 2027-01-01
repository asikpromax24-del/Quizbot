import { DurableObject } from "cloudflare:workers";
import { Bot, InlineKeyboard, Keyboard, webhookCallback } from "grammy";
import { SEED_CHUNKS } from "./seed_data";

export interface Env {
  BOT_TOKEN: string;
  WEBHOOK_SECRET?: string;
  DB: D1Database;
  KV_BINDING: KVNamespace;
  QUIZ_ROOM: DurableObjectNamespace<QuizRoom>;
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
  isAI?: boolean;
  isCustom?: boolean;
  activePollId?: string;
}

interface PollMeta {
  chatId: number;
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

async function sendMeaning(bot: Bot, chatId: number, q: QuestionRow, lang: Lang): Promise<void> {
  const exp = (q.explanation || "").trim();
  if (!exp) return;
  const label = lang === "bn" ? "💡 ব্যাখ্যা" : "💡 Meaning";
  await bot.api.sendMessage(chatId, `${label}: ${exp}`);
}

async function finishQuizSummary(bot: Bot, session: QuizSession, reason?: "inactivity" | "cancelled"): Promise<void> {
  // Include active round if someone already voted before /cancelquiz (fixes Rounds: 1 / Wrong: 2!)
  const votedCurrent = session.currentPollVoters && session.currentPollVoters.length > 0;
  const totalPlayed = reason === "cancelled" && votedCurrent
    ? Math.max(session.roundsPlayed, session.index + 1)
    : (session.roundsPlayed || session.index);

  const statusLine =
    reason === "inactivity"
      ? session.lang === "bn"
        ? `❌ <i>টানা ${MAX_MISSED_IN_ROW}টি প্রশ্নে উত্তর না থাকায় অটো-বাতিল</i>\n`
        : `❌ <i>Canceled due to inactivity (${MAX_MISSED_IN_ROW} missed)</i>\n`
      : reason === "cancelled"
        ? session.lang === "bn"
          ? `🛑 <i>কুইজ বাতিল করা হয়েছে</i>\n`
          : `🛑 <i>Quiz canceled</i>\n`
        : "";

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

  const roundWord = totalPlayed === 1 ? "Round" : "Rounds";
  const summary =
    session.lang === "bn"
      ? `🏆 <b>Quiz Results</b>\n${statusLine}<b>${session.topicTitle}</b>\n🎯 নেগেটিভ: <b>${negLabel(session.negCode, "bn")}</b>  •  রাউন্ড: <b>${totalPlayed}</b>\n\n<blockquote>${board}</blockquote>${note}`
      : `🏆 <b>Quiz Results</b>\n${statusLine}<b>${session.topicTitle}</b>\n🎯 Negative: <b>${negLabel(session.negCode, "en")}</b>  •  ${roundWord}: <b>${totalPlayed}</b>\n\n<blockquote>${board}</blockquote>${note}`;

  const kb = new InlineKeyboard()
    .text(session.lang === "bn" ? "🔄 আবার খেলুন" : "🔄 Play Again", session.isAI || session.isCustom ? "pg:core:0" : `tp:${session.topicSlug}`)
    .text(session.lang === "bn" ? "📚 সব টপিক" : "📚 All Topics", "pg:core:0");

  await bot.api.sendMessage(session.chatId, summary, { parse_mode: "HTML", reply_markup: kb });
}

// ============================================================
// SQLite-backed Durable Object: EXACT millisecond Alarms API!
// - Zero 30s waitUntil cutoff
// - Zero self-fetch blocking
// - Zero 1-minute Cron delay
// - Strongly consistent multi-player voting for groups!
// ============================================================
export class QuizRoom extends DurableObject<Env> {
  private async launchPoll(session: QuizSession): Promise<void> {
    const bot = new Bot(this.env.BOT_TOKEN);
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
    session.currentPollVoters = [];
    await this.ctx.storage.put("session", session);

    const meta: PollMeta = {
      chatId: session.chatId,
      sessionId: session.sessionId,
      correctIndex: correctIndex >= 0 ? correctIndex : 0,
      qIndex: session.index,
    };
    await this.env.KV_BINDING.put(`poll:${pollMsg.poll.id}`, JSON.stringify(meta), { expirationTtl: 3600 });

    // Schedule EXACT wake-up alarm right when Telegram closes the poll!
    await this.ctx.storage.setAlarm(Date.now() + openPeriod * 1000 + 800);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/start") {
      const old = await this.ctx.storage.get<QuizSession>("session");
      if (old?.activePollId) {
        await this.env.KV_BINDING.delete(`poll:${old.activePollId}`);
      }
      await this.ctx.storage.deleteAlarm();
      const session = (await request.json()) as QuizSession;
      await this.launchPoll(session);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/vote") {
      const body = (await request.json()) as {
        sessionId: string;
        qIndex: number;
        userId: number;
        displayName: string;
        chosen: number;
        correctIndex: number;
      };
      const session = await this.ctx.storage.get<QuizSession>("session");
      if (!session || session.sessionId !== body.sessionId || session.index !== body.qIndex) {
        return Response.json({ ok: false, reason: "stale" });
      }
      const uid = String(body.userId);
      if (session.currentPollVoters.includes(uid)) {
        return Response.json({ ok: false, reason: "already_voted" });
      }
      session.currentPollVoters.push(uid);

      if (!session.scores[uid]) {
        session.scores[uid] = { name: body.displayName, correct: 0, wrong: 0, score: 0, xpEarned: 0 };
      } else {
        session.scores[uid].name = body.displayName;
      }

      const q = session.questions[session.index];
      const isCorrect = body.chosen === body.correctIndex;
      let xpGained = 0;

      if (isCorrect) {
        session.scores[uid].correct += 1;
        session.scores[uid].score += 1;
        if (!session.isAI && !session.isCustom) {
          xpGained = speedXp(q.difficulty, session.timer);
          session.scores[uid].xpEarned += xpGained;
        }
      } else {
        session.scores[uid].wrong += 1;
        session.scores[uid].score -= negPenalty(session.negCode);
      }

      await this.ctx.storage.put("session", session);
      return Response.json({
        ok: true,
        isCorrect,
        xpGained,
        trackGlobal: !session.isAI && !session.isCustom,
      });
    }

    if (url.pathname === "/cancel") {
      const session = await this.ctx.storage.get<QuizSession>("session");
      if (!session) return Response.json({ ok: false, reason: "no_session" });
      if (session.activePollId) {
        await this.env.KV_BINDING.delete(`poll:${session.activePollId}`);
      }
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.delete("session");
      const bot = new Bot(this.env.BOT_TOKEN);
      await finishQuizSummary(bot, session, "cancelled");
      return Response.json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  }

  // Fires at the EXACT moment the poll timer ends!
  async alarm(): Promise<void> {
    const session = await this.ctx.storage.get<QuizSession>("session");
    if (!session) return;

    const bot = new Bot(this.env.BOT_TOKEN);
    if (session.activePollId) {
      await this.env.KV_BINDING.delete(`poll:${session.activePollId}`);
    }

    const q = session.questions[session.index];
    await sendMeaning(bot, session.chatId, q, session.lang);

    const anyoneAnswered = session.currentPollVoters && session.currentPollVoters.length > 0;
    session.missedInRow = anyoneAnswered ? 0 : session.missedInRow + 1;
    session.roundsPlayed += 1;

    if (session.missedInRow >= MAX_MISSED_IN_ROW) {
      await this.ctx.storage.delete("session");
      await finishQuizSummary(bot, session, "inactivity");
      return;
    }

    session.index += 1;
    if (session.index >= session.questions.length) {
      await this.ctx.storage.delete("session");
      await finishQuizSummary(bot, session);
    } else {
      await this.launchPoll(session);
    }
  }
}

function getRoomStub(env: Env, chatId: number): DurableObjectStub<QuizRoom> {
  return env.QUIZ_ROOM.get(env.QUIZ_ROOM.idFromName(String(chatId)));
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

const SHORT_TOPIC_LABELS: Record<string, { bn: string; en: string }> = {
  bd_01_liberation_war_history: { bn: "মুক্তিযুদ্ধ ও ইতিহাস", en: "Liberation War & History" },
  bd_02_geography_rivers_nature: { bn: "ভূগোল, নদী ও প্রকৃতি", en: "Geography, Rivers & Nature" },
  bd_03_culture_literature_sports: { bn: "সংস্কৃতি, সাহিত্য ও খেলা", en: "Culture, Lit & Sports" },
  core_01_ai_chatgpt: { bn: "AI ও ChatGPT", en: "AI & ChatGPT" },
  core_02_cybersecurity: { bn: "সাইবার নিরাপত্তা", en: "Cybersecurity" },
  core_03_financial_literacy: { bn: "আর্থিক জ্ঞান", en: "Financial Literacy" },
  core_04_entrepreneurship_startup: { bn: "উদ্যোক্তা ও স্টার্টআপ", en: "Startups & Business" },
  core_05_space_astronomy: { bn: "মহাকাশ ও জ্যোতির্বিজ্ঞান", en: "Space & Astronomy" },
  core_06_climate_environment: { bn: "জলবায়ু ও পরিবেশ", en: "Climate & Environment" },
  core_07_psychology_behavior: { bn: "মনোবিজ্ঞান ও আচরণ", en: "Psychology & Behavior" },
  core_08_logic_brain_teasers: { bn: "লজিক ও ব্রেইন টিজার", en: "Logic & Brain Teasers" },
  core_09_world_culture: { bn: "বিশ্ব সংস্কৃতি ও সভ্যতা", en: "World Culture & History" },
  core_10_inventions_discoveries: { bn: "আবিষ্কার ও উদ্ভাবন", en: "Inventions & Discoveries" },
  core_11_mobile_technology: { bn: "মোবাইল প্রযুক্তি", en: "Mobile Technology" },
  core_12_programming_software: { bn: "প্রোগ্রামিং ও সফটওয়্যার", en: "Programming & Software" },
  core_13_world_mythology: { bn: "বিশ্ব পুরাণ ও কিংবদন্তি", en: "World Mythology" },
  core_14_human_body_health: { bn: "মানবদেহ ও স্বাস্থ্য", en: "Human Body & Health" },
  core_15_aviation_aircraft: { bn: "বিমান ও এভিয়েশন", en: "Aviation & Aircraft" },
  core_16_international_orgs: { bn: "আন্তর্জাতিক সংস্থা", en: "International Orgs" },
  core_17_career_skills: { bn: "ক্যারিয়ার ও দক্ষতা", en: "Career & Skills" },
  core_18_social_media: { bn: "সোশ্যাল মিডিয়া", en: "Social Media & Tech" },
  core_19_food_science_cuisine: { bn: "খাদ্য বিজ্ঞান ও রান্না", en: "Food Science & Cuisine" },
  core_20_automotive_transport: { bn: "গাড়ি ও পরিবহন", en: "Automotive & Transport" },
};

function topicLabel(t: TopicRow, lang: Lang): string {
  const mapped = SHORT_TOPIC_LABELS[t.slug];
  return mapped ? mapped[lang] : (lang === "bn" ? t.name_bn : t.name_en);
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
      kb.text(`${t.icon}  ${topicLabel(t, lang)}`, `tp:${t.slug}`).row();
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
    kb.text(`${t.icon}  ${topicLabel(t, lang)}`, `tp:${t.slug}`).row();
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

function createBot(env: Env): Bot {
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
      `🎯 <b>@quiz_bdbot</b>\n<i>Free Bilingual Live Quiz Bot</i>\n\n<blockquote>⏱  Live Poll Timer (15s–60s)\n👥  Group & Solo Leaderboard\n➖  Negative Marking Support\n🤖  2,300+ Qs & AI Custom Quiz</blockquote>\n\n🌐 ভাষা নির্বাচন করুন / Choose Language:`,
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
    const room = getRoomStub(env, ctx.chat.id);
    const res = await room.fetch("http://do/cancel", { method: "POST" });
    const data = (await res.json()) as { ok: boolean };
    if (!data.ok) {
      await ctx.reply("কোনো চলমান কুইজ নেই। শুরু করতে /startquiz দিন। / No active quiz. Send /startquiz.");
    }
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
        ? `✅ <b>স্বাগতম! ভাষা সেট হয়েছে: বাংলা</b>\n\n<blockquote>🎯 <b>২,৩০০+</b> যাচাইকৃত প্রশ্ন (Core 20 + BD Special)\n🤖 <b>AI কুইজ</b> দিয়ে যেকোনো টপিকে প্র্যাকটিস\n👥 গ্রুপে অ্যাড করলেই লাইভ লিডারবোর্ড</blockquote>\n\nনিচের মেনু বা /startquiz দিয়ে শুরু করুন!`
        : `✅ <b>Welcome! Language: English</b>\n\n<blockquote>🎯 <b>2,300+</b> Verified Qs (Core 20 + BD Special)\n🤖 <b>AI Quiz</b> on any custom topic\n👥 Add to any group for live leaderboards</blockquote>\n\nTap a button below or send /startquiz!`,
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
      };

      const room = getRoomStub(env, chatId);
      await room.fetch("http://do/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(session),
      });
    } catch (err) {
      await bot.api.sendMessage(chatId, `❌ কুইজ শুরু করা যায়নি: ${clamp(String(err), 300)}`);
    }
  });

  // Strongly-consistent voting routed to the chat's Durable Object!
  bot.on("poll_answer", async (ctx) => {
    const ans = ctx.pollAnswer;
    const rawMeta = await env.KV_BINDING.get(`poll:${ans.poll_id}`);
    if (!rawMeta) return;
    const meta = JSON.parse(rawMeta) as PollMeta;
    const chosen = ans.option_ids?.[0];
    if (chosen === undefined) return;

    const displayName = ans.user.username ? `@${ans.user.username}` : ans.user.first_name || "Player";
    const room = getRoomStub(env, meta.chatId);
    const res = await room.fetch("http://do/vote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: meta.sessionId,
        qIndex: meta.qIndex,
        userId: ans.user.id,
        displayName,
        chosen,
        correctIndex: meta.correctIndex,
      }),
    });
    const out = (await res.json()) as {
      ok: boolean;
      isCorrect?: boolean;
      xpGained?: number;
      trackGlobal?: boolean;
    };
    if (!out.ok || !out.trackGlobal) return;

    await getOrCreateUser(env.DB, ans.user);
    if (out.isCorrect) {
      await env.DB.prepare(
        "UPDATE users SET xp = xp + ?, total_correct = total_correct + 1, total_answered = total_answered + 1, streak = streak + 1, updated_at = datetime('now') WHERE telegram_id = ?"
      )
        .bind(out.xpGained || 0, ans.user.id)
        .run();
    } else {
      await env.DB.prepare(
        "UPDATE users SET total_answered = total_answered + 1, streak = 0, updated_at = datetime('now') WHERE telegram_id = ?"
      )
        .bind(ans.user.id)
        .run();
    }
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
        isCustom: true,
      };
      const room = getRoomStub(env, ctx.chat.id);
      await room.fetch("http://do/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(session),
      });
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
          isAI: true,
        };
        const room = getRoomStub(env, ctx.chat.id);
        await room.fetch("http://do/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(session),
        });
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
    return new Response("@quiz_bdbot Durable Object Exact-Timer Quiz Bot is running!", { status: 200 });
  },
};
