'use strict';
const fs = require('fs');
const path = require('path');

const DIR = process.env.DATA_DIR || '/data';
const FILE = path.join(DIR, 'db.json');

let state = { numbers: {} };
try { state = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
if (!state.numbers) state.numbers = {};

let timer = null;
function flush() {
  timer = null;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(state, null, 2));
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (e) { console.error('[db] flush', e.message); }
}
function save() { if (!timer) timer = setTimeout(flush, 400); }

module.exports = {
  get: (phone) => state.numbers[phone] || null,
  all: () => Object.values(state.numbers),
  set(phone, patch) {
    state.numbers[phone] = { ...(state.numbers[phone] || { phone, addedAt: Date.now() }), ...patch };
    save();
    return state.numbers[phone];
  },
  remove(phone) { delete state.numbers[phone]; save(); },
  count(status) { return Object.values(state.numbers).filter(n => n.status === status).length; }
};