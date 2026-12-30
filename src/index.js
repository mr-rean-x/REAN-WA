'use strict';
process.on('unhandledRejection', (e) => console.error('[unhandled]', e && e.message ? e.message : e));

const { Telegraf, Markup } = require('telegraf');
const db = require('./db');
const wa = require('./wa');

const TOKEN = process.env.BOT_TOKEN;
const OWNER = String(process.env.OWNER_ID || '');
if (!TOKEN || !OWNER) { console.error('BOT_TOKEN / OWNER_ID missing'); process.exit(1); }

const bot = new Telegraf(TOKEN);
const waiters = new Map(); // 'text' -> resolver

function waitText(ms = 300000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { waiters.delete('text'); resolve(null); }, ms);
    waiters.set('text', { resolve: (v) => { clearTimeout(timer); waiters.delete('text'); resolve(v); } });
  });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

bot.use((ctx, next) => {
  if (String(ctx.from && ctx.from.id) !== OWNER) return ctx.reply('⛔ Owner only');
  return next();
});

const HOOKS = {
  onConnected: (phone) => bot.telegram.sendMessage(OWNER, `✅ +${phone} লগইন হয়েছে, inbox-এ বসে আছে।`).catch(() => {}),
  onBan: (phone, reason) => {
    bot.telegram.sendMessage(
      OWNER,
      `🚫 <b>+${phone}</b> নাম্বার ban খাইসে\n<i>${String(reason || '').slice(0, 150)}</i>\n\nসেশন লগআউট করে দিছি। নতুন নাম্বার দে:\n<code>/give +880XXXXXXXXX</code>`,
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('🆕 নতুন নাম্বার', 'help:give')], [Markup.button.callback('📋 লিস্ট', 'list')]]) }
    ).catch(() => {});
  },
  onRestriction: (phone, r) => {
    bot.telegram.sendMessage(OWNER, `⚠️ +${phone} reach-out restriction: ${r.remaining || '?'} — ${r.reason || ''}`).catch(() => {});
  }
};

function statusEmoji(s) {
  return ({ active: '🟢', offline: '🟡', pending: '⏳', banned: '🚫', dead: '🔴', logged_out: '⚪️' })[s] || '❔';
}

bot.start((ctx) => ctx.reply(
`🤖 <b>WA OTP Bot</b>

/try +8801XXXXXXXXX — OTP রিকোয়েস্ট (SMS / Voice)
/give +8801XXXXXXXXX — নতুন নাম্বার দিয়ে লগইন
/list — কত নাম্বার লগইন আছে
/check +8801XXXXXXXXX — নাম্বার স্টেটাস
/logout +8801XXXXXXXXX — সেশন লগআউট
/stats — সারসংক্ষেপ`,
  { parse_mode: 'HTML' }
));

async function beginFlow(ctx, raw, note) {
  const phone = wa.normalizePhone(raw);
  if (!phone) return ctx.reply('❌ নাম্বার ভুল। দে এভাবে: /try +8801XXXXXXXXX');
  db.set(phone, { status: 'pending', note: note || null, addedAt: (db.get(phone) || {}).addedAt || Date.now() });
  await ctx.reply(
    `📱 <b>+${phone}</b>\n${note ? note + '\n' : ''}OTP কোথায় যাবে, বাটন চাপো:`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([
      [Markup.button.callback('📩 SMS', `code:${phone}:sms`), Markup.button.callback('📞 Voice Call', `code:${phone}:voice`)],
      [Markup.button.callback('💬 WhatsApp (wa_old)', `code:${phone}:wa_old`)]
    ]) }
  );
}

bot.command(['try', 'add', 'give'], (ctx) => {
  const parts = ctx.message.text.split(/\s+/).slice(1);
  const note = ctx.message.text.split('/give').length > 1 ? '🆕 নতুন নাম্বার' : null;
  beginFlow(ctx, parts[0], note);
});

bot.action('help:give', async (ctx) => {
  await ctx.answerCbQuery();
  await ctx.reply('নাম্বার দে: <code>/give +880XXXXXXXXX</code>', { parse_mode: 'HTML' });
});

bot.action(/^code:(\d+):(\w+)$/, async (ctx) => {
  const phone = ctx.match[1];
  const method = ctx.match[2];
  await ctx.answerCbQuery('রিকোয়েস্ট যাচ্ছে...').catch(() => {});
  await ctx.editMessageText(`📱 <b>+${phone}</b>\n⏳ ${method.toUpperCase()} দিয়ে OTP রিকোয়েস্ট যাচ্ছে...`, { parse_mode: 'HTML' }).catch(() => {});

  let used = method;
  let err = null;
  try {
    const r = await wa.requestCodeWithFallback(phone, method, async (failed, kind) => {
      await ctx.reply(`↪️ ${failed} কাজ করল না (${kind}), পরের মেথড ট্রাই করছি...`).catch(() => {});
    });
    used = r.method;
  } catch (e) {
    err = e;
  }

  if (err) {
    const kind = wa.classify(err);
    const wait = wa.retryAfter(err);
    db.set(phone, { status: 'pending', reason: kind });
    const msg = {
      too_many: `🚫 এই নাম্বারে ঘণ্টার লিমিট শেষ। প্রায় ১ ঘণ্টা পর ট্রাই কর।`,
      too_recent: `⏱️ এইমাত্র কোড গেছে। ${wait || 60} সেকেন্ড পর আবার ট্রাই কর।`,
      bad_token: `🔑 ডিভাইস টোকেন রিজেক্ট। আবার /try দে, নতুন কি বানাবো।`,
      no_routes: `📵 কোনো রুট পাচ্ছি না (SMS/voice/wa_old তিনটাই ফেল)। নাম্বার চেঞ্জ করে দেখ।`,
      blocked: `🚫 নাম্বার ব্লকড মনে হচ্ছে। নতুন নাম্বার দে।`,
      unknown: `❌ ফেল: ${String(err.message || err).slice(0, 200)}`
    }[kind] || `❌ ফেল: ${String(err.message || err).slice(0, 200)}`;
    return ctx.reply(`${msg}\n\n<code>/give +880XXXXXXXXX</code>`, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('🔁 আবার ট্রাই', `code:${phone}:${method}`)], [Markup.button.callback('🆕 নতুন নাম্বার', 'help:give')]])
    });
  }

  db.set(phone, { status: 'pending', method: used, codeSentAt: Date.now() });
  await ctx.reply(`📨 +${phone} এ OTP পাঠানো হয়েছে (${used}).\n\n👉 এখন ৬ ডিজিটের কোডটা পাঠা। না এলে voice ট্রাই কর বা নতুন নাম্বার দে।`);
  void (async () => {
    const rec = wa.pendingOf(phone);
    // silent push OTP — ফোনে SMS না এলেও কোড ধরা পড়বে
    if (rec && rec.push) {
      rec.push.then(async (code) => {
        if (code) { await ctx.reply(`⚡ push থেকে কোড পাইছি: <code>${code}</code>`, { parse_mode: 'HTML' }).catch(() => {}); }
      }).catch(() => {});
    }
    const answer = await waitText();
    if (!answer) return void ctx.reply('⌛ টাইম আউট। আবার /try দে।');
    await finishVerify(ctx, phone, answer);
  })();
});

async function finishVerify(ctx, phone, answer) {
  const code = String(answer).replace(/\D/g, '');
  if (code.length < 5) return ctx.reply('❌ কোড ঠিক না, ৬ ডিজিট পাঠা।');

  await ctx.reply('⏳ ভেরিফাই করছি...');
  let canonical;
  try {
    canonical = await wa.submitCode(phone, code, {
      solveCaptcha: async ({ image, audio }) => {
        if (image) await ctx.replyWithPhoto({ source: image }, { caption: '🔒 CAPTCHA — লেখাটা পাঠা' });
        else if (audio) await ctx.replyWithVoice({ source: audio });
        const a = await waitText(180000);
        return a || null;
      },
      twoFactorPin: async () => {
        await ctx.reply('🔐 এই নাম্বারে 2FA PIN আছে — PIN পাঠা');
        const a = await waitText(180000);
        return a ? a.replace(/\D/g, '') : null;
      }
    });
  } catch (e) {
    const kind = wa.classify(e);
    return ctx.reply(`❌ ভেরিফাই ফেল (${kind}): ${String(e.message || e).slice(0, 200)}\n\n<code>/try +${phone}</code>`, { parse_mode: 'HTML' });
  }

  db.set(canonical, { status: 'verifying' });
  await ctx.reply(`✅ +${canonical} রেজিস্টার্ড। এখন লগইন করছি...`);
  try {
    await wa.connect(canonical, HOOKS);
  } catch (e) {
    return ctx.reply(`⚠️ রেজিস্টার্ড কিন্তু লগইনে ফেল: ${String(e.message || e).slice(0, 200)}`);
  }
  db.set(canonical, { status: 'active', name: process.env.WA_NAME || 'Venice' });
  await ctx.reply(`🟢 +${canonical} inbox-এ বসে আছে। /list দিয়ে দেখ।`);
}

bot.command('list', async (ctx) => {
  const all = db.all();
  if (!all.length) return ctx.reply('📭 খালি। /try +880XXXXXXXXX দিয়ে শুরু কর।');
  const order = ['active', 'offline', 'pending', 'verifying', 'dead', 'banned', 'logged_out'];
  const lines = all
    .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))
    .slice(0, 80)
    .map((n, i) => `${i + 1}. ${statusEmoji(n.status)} +${n.phone} — ${n.status}${n.reason ? ' · ' + String(n.reason).slice(0, 40) : ''}`);
  await ctx.reply(`📋 <b>${all.length} নাম্বার</b>\n\n${lines.join('\n')}`, { parse_mode: 'HTML' });
});

bot.command('stats', (ctx) => ctx.reply(
  `📊 active: ${db.count('active')}\n🟡 offline: ${db.count('offline')}\n⏳ pending: ${db.count('pending')}\n🚫 banned: ${db.count('banned')}\n⚪️ logged_out: ${db.count('logged_out')}`
));

bot.command('check', async (ctx) => {
  const phone = wa.normalizePhone((ctx.message.text.split(/\s+/)[1] || ''));
  if (!phone) return ctx.reply('ব্যবহার: /check +880XXXXXXXXX');
  const rec = db.get(phone);
  if (!rec) return ctx.reply(`❔ +${phone} ডাটাবেসে নাই।`);
  const live = wa.isOnline(phone) ? ' (ক্লায়েন্ট অনলাইন)' : '';
  await ctx.reply(`${statusEmoji(rec.status)} +${phone} → ${rec.status}${live}${rec.reason ? '\nকারণ: ' + rec.reason : ''}`);
});

bot.command('logout', async (ctx) => {
  const phone = wa.normalizePhone((ctx.message.text.split(/\s+/)[1] || ''));
  if (!phone) return ctx.reply('ব্যবহার: /logout +880XXXXXXXXX');
  await wa.logout(phone);
  await ctx.reply(`⚪️ +${phone} লগআউট + সেশন আর্কাইভ।`);
});

bot.on('text', async (ctx) => {
  const text = ctx.message.text.trim();
  if (text.startsWith('/')) return;
  const w = waiters.get('text');
  if (w) return w.resolve(text);
  await ctx.reply('ℹ️ কমান্ড: /start');
});

bot.catch((err, ctx) => {
  console.error('[bot]', err.message);
  ctx.reply(`❌ এরর: ${String(err.message || err).slice(0, 200)}`).catch(() => {});
});

(async () => {
  await bot.telegram.setMyCommands([
    { command: 'start', description: 'হেল্প' },
    { command: 'try', description: 'OTP রিকোয়েস্ট' },
    { command: 'give', description: 'নতুন নাম্বার দিয়ে লগইন' },
    { command: 'list', description: 'লগইন লিস্ট' },
    { command: 'check', description: 'নাম্বার স্টেটাস' },
    { command: 'logout', description: 'লগআউট' },
    { command: 'stats', description: 'সারসংক্ষেপ' }
  ]).catch(() => {});

  await bot.telegram.sendMessage(OWNER, '🚀 বট চালু। আগের সেশনগুলো ফিরিয়ে আনছি...').catch(() => {});
  bot.launch().catch((e) => console.error('[launch]', e.message));
  await wa.restore(HOOKS);
  await bot.telegram.sendMessage(OWNER, '✅ রিস্টোর শেষ। /list দিয়ে দেখ।').catch(() => {});
})();