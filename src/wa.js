'use strict';
const fs = require('fs');
const path = require('path');
const db = require('./db');
const {
  initAuthCreds, loadStore, saveStore, storeFileFor, sessionDirFor,
  requestSmsCode, verifyCode, WhalibmobClient, receivePushCode, checkIfRegistered
} = require('whalibmob');

const BASE = process.env.SESSION_DIR || path.join(process.env.DATA_DIR || '/data', 'sessions');
fs.mkdirSync(BASE, { recursive: true });

const clients = new Map();   // phone -> WhalibmobClient
const pending = new Map();   // phone -> { store, method, push }

const METHODS = ['sms', 'voice', 'wa_old'];
const KNOWN = ['too_many', 'too_recent', 'bad_token', 'no_routes', 'missing', 'blocked', 'no_encryption', 'provider_timeout'];

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function normalizePhone(input) {
  let d = String(input || '').replace(/[^\d]/g, '');
  if (!d) return null;
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = '880' + d.slice(1); // 01XXXXXXXXX -> 880...
  if (d.length < 11 || d.length > 15) return null;
  return d;
}

function classify(err) {
  const blob = (String(err && err.message) + ' ' + JSON.stringify((err && err.output && err.output.payload) || (err && err.data) || {})).toLowerCase();
  for (const k of KNOWN) if (blob.includes(k)) return k;
  if (blob.includes('captcha')) return 'captcha';
  return 'unknown';
}
function retryAfter(err) {
  const blob = (String(err && err.message) + ' ' + JSON.stringify((err && err.output && err.output.payload) || (err && err.data) || {}));
  const m = blob.match(/"retry_after"\s*:\s*(\d+)/);
  return m ? Number(m[1]) : 0;
}

function archive(phone) {
  let dir;
  try { dir = sessionDirFor(BASE, phone); } catch { return; }
  if (!dir || !fs.existsSync(dir)) return;
  const dest = path.join(BASE, '_banned');
  fs.mkdirSync(dest, { recursive: true });
  try { fs.renameSync(dir, path.join(dest, phone + '-' + Date.now())); } catch (e) { console.error('[wa] archive', e.message); }
}

async function requestCode(phone, method) {
  const file = storeFileFor(BASE, phone);
  let store = pending.get(phone) && pending.get(phone).store;
  if (!store) store = loadStore(file);
  if (!store || store.registered) {
    sessionDirFor(BASE, phone, { create: true });
    store = initAuthCreds(phone, { name: process.env.WA_NAME || 'Venice' });
  }
  saveStore(store, file);

  const rec = { store, method, push: null };
  pending.set(phone, rec);

  // iPhone প্রোফাইলে push টোকেন নাম্বার চেকেই যায় -> silent push OTP
  if (store.device && store.device.os === 'ios') {
    try { await checkIfRegistered(store); } catch {}
  }
  try {
    rec.push = receivePushCode(store, store.device, { timeoutMs: 180000 });
    rec.push.catch(() => {});
  } catch { rec.push = null; }

  await requestSmsCode(store, method);
  store.codePending = true;
  saveStore(store, file);
  return { method: store.codeMethod || method };
}

async function requestCodeWithFallback(phone, first, onNote) {
  const order = [first, ...METHODS.filter(m => m !== first)];
  let lastErr = null;
  for (let i = 0; i < order.length; i++) {
    try { return await requestCode(phone, order[i]); }
    catch (err) {
      lastErr = err;
      const kind = classify(err);
      if (!['no_routes', 'bad_token', 'missing'].includes(kind) || i === order.length - 1) break;
      if (onNote) await onNote(order[i], kind);
      await sleep(1500);
    }
  }
  throw lastErr;
}

async function submitCode(phone, code, hooks = {}) {
  const rec = pending.get(phone);
  if (!rec) throw new Error('no_pending');
  const result = await verifyCode(rec.store, String(code).replace(/\D/g, ''), {
    solveCaptcha: hooks.solveCaptcha,
    twoFactorPin: hooks.twoFactorPin
  });
  if (!['ok', 'sent', 'verified'].includes(result.status)) {
    throw new Error('verify_failed ' + JSON.stringify(result));
  }
  const canonical = rec.store.phoneNumber || phone;
  rec.store.registered = true;
  rec.store.codePending = false;
  sessionDirFor(BASE, canonical, { create: true });
  saveStore(rec.store, storeFileFor(BASE, canonical));
  pending.delete(phone);
  return canonical;
}

async function banSession(phone, reason, hooks = {}) {
  db.set(phone, { status: 'banned', reason: String(reason || 'auth_failure').slice(0, 200), bannedAt: Date.now() });
  const c = clients.get(phone);
  if (c) { try { c.disconnect(); } catch {} clients.delete(phone); }
  archive(phone);
  if (hooks.onBan) hooks.onBan(phone, reason);
}

async function connect(phone, hooks = {}) {
  if (clients.has(phone)) return clients.get(phone);
  const client = new WhalibmobClient({
    sessionDir: BASE,
    autoRead: false,
    autoRejectCalls: true
  });
  client.on('error', (e) => console.error('[wa]', phone, e.message));
  client.on('connected', () => {
    db.set(phone, { status: 'active', reason: null, connectedAt: Date.now() });
    if (hooks.onConnected) hooks.onConnected(phone);
  });
  client.on('reconnected', () => db.set(phone, { status: 'active' }));
  client.on('disconnected', () => {
    const r = db.get(phone);
    if (r && r.status === 'active') db.set(phone, { status: 'offline' });
  });
  client.on('temporary_ban', (e) => {
    db.set(phone, { status: 'banned', reason: 'temporary_ban ' + e.code, bannedAt: Date.now() });
    if (hooks.onBan) hooks.onBan(phone, 'temporary_ban');
  });
  client.on('account_restriction', (r) => { if (r.active && hooks.onRestriction) hooks.onRestriction(phone, r); });
  client.on('auth_failure', (e) => {
    const ban = e.loggedOut || /violation|banned|blocked/i.test(String(e.violationType || '') + ' ' + String(e.reason || ''));
    if (ban) return void banSession(phone, e.violationReason || e.message || e.reason, hooks);
    if (e.willReconnect) return;
    db.set(phone, { status: 'dead', reason: e.message || e.reason || 'auth_failure' });
  });

  clients.set(phone, client);
  try { await client.init(phone); }
  catch (e) {
    clients.delete(phone);
    throw e;
  }
  return client;
}

async function logout(phone) {
  const c = clients.get(phone);
  if (c) { try { await c.logout(); } catch {} try { c.disconnect(); } catch {} clients.delete(phone); }
  pending.delete(phone);
  archive(phone);
  db.set(phone, { status: 'logged_out', reason: null });
}

async function restore(hooks = {}) {
  for (const rec of db.all()) {
    if (!['active', 'offline', 'dead'].includes(rec.status)) continue;
    try { await connect(rec.phone, hooks); } catch (e) { db.set(rec.phone, { status: 'dead', reason: e.message }); }
    await sleep(1200);
  }
}

const isPending = (phone) => pending.has(phone);
const pendingOf = (phone) => pending.get(phone) || null;
const isOnline = (phone) => clients.has(phone);

module.exports = {
  normalizePhone, requestCodeWithFallback, submitCode, connect, logout, restore,
  isPending, pendingOf, isOnline, classify, retryAfter, METHODS
};