# @quiz_bdbot — Cloudflare Worker + D1 + KV + Workers AI

সম্পূর্ণ ফ্রি, দ্বিভাষিক (`bn` + `en`) টেলিগ্রাম কুইজ বট — **২৩টি বিষয়, ২,৩০০টি যাচাইকৃত প্রশ্ন** (`Core 20: 2,000` + `Bangladesh Special: 300`) এবং **Workers AI Custom Quiz**।

## নতুন AI Custom Quiz ফিচার
- **Workers AI মডেল**: `@cf/meta/llama-3.1-8b-instruct` (`wrangler.toml`-এ `[ai]` বাইন্ডিং যুক্ত)।
- **দৈনিক রেট-লিমিট**: KV-ভিত্তিক প্রতি ব্যবহারকারী প্রতিদিন সর্বোচ্চ **৩টি** AI কাস্টম কুইজ (প্রতিটিতে ৫টি প্রশ্ন)।
- **লিডারবোর্ড সুরক্ষা**: AI কাস্টম কুইজের স্কোর ও XP কখনোই গ্লোবাল লিডারবোর্ডে যুক্ত হয় না।

## ডেপ্লয়মেন্ট ধাপসমূহ

1. **প্যাকেজ ইনস্টল**:
   ```bash
   npm install
   ```

2. **Cloudflare D1 ও KV তৈরি**:
   ```bash
   npx wrangler d1 create quiz_bdbot_db
   npx wrangler kv namespace create QUIZ_KV
   ```
   প্রাপ্ত `database_id` ও KV `id`গুলো `wrangler.toml`-এ বসান।

3. **D1 স্কিমা ও ২,৩০০ প্রশ্ন সিড করা**:
   ```bash
   npm run db:schema
   npm run db:seed
   ```

4. **সিক্রেট সেট ও ডেপ্লয়**:
   ```bash
   npx wrangler secret put BOT_TOKEN
   npx wrangler secret put WEBHOOK_SECRET
   npm run deploy
   ```

5. **Telegram Webhook সেট করা**:
   ```bash
   curl "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://<YOUR_WORKER_URL>&secret_token=<WEBHOOK_SECRET>"
   ```
