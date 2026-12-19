/**
 * productWatch.job.js - every 6 hours (and once shortly after start-up) look for suspicious stock (negative / far too
 * high) and abnormal prices, and tell each business's owner / managers (in-app) and, if the owner switched it on, by text.
 * Safe on several instances and restarts: the in-app alert is only created when the flagged list changed (or weekly)
 * and every SMS has a unique dedupeKey per day / week, so the worst case is a skipped duplicate.
 */
const cron = require('node-cron');
const productWatch = require('../services/productWatch.service');

let running = false;
let startupTimer;
async function tick() {
  if (running) return;
  running = true;
  try { await productWatch.runAll(); } catch (e) { console.error('[product watch job]', e.message); } finally { running = false; }
}

function start() {
  cron.schedule('20 */6 * * *', () => tick(), { timezone: 'Africa/Nairobi' });
  startupTimer = setTimeout(tick, 5 * 60 * 1000);
  startupTimer.unref();
}

function stop() {
  if (startupTimer) clearTimeout(startupTimer);
  startupTimer = null;
}

module.exports = { start, stop, tick };
