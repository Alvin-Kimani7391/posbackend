/** Date ranges for the water dashboard, calculated in the BUSINESS time zone (never the server's). `to` is exclusive. */
const ApiError = require('../../utils/ApiError');
const { localParts } = require('../../utils/restaurantTime');
const { MAX_CUSTOM_RANGE_DAYS } = require('../../constants/water');

const DAY_MS = 86400000;

/** The instant that is 00:00 on calendar day y-m-d in `tz`. */
function zonedMidnight(y, m, d, tz) {
  const target = Date.UTC(y, m - 1, d);
  let t = target;
  for (let i = 0; i < 3; i += 1) { // converges in 1-2 passes, also across DST changes
    const p = localParts(new Date(t), tz);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    t -= (shown - target);
  }
  return new Date(t);
}
const addDays = (y, m, d, n) => { const t = new Date(Date.UTC(y, m - 1, d + n)); return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()]; };
const ymd = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

function resolvePeriod({ period = 'today', from, to }, tz, now = new Date()) {
  const t = localParts(now, tz);
  const mid = (arr) => zonedMidnight(arr[0], arr[1], arr[2], tz);
  const today = [t.year, t.month, t.day];
  let start; let end; let label; let lastDay;

  if (period === 'today') { start = mid(today); end = mid(addDays(...today, 1)); label = 'Today'; lastDay = today; }
  else if (period === 'yesterday') { const y = addDays(...today, -1); start = mid(y); end = mid(today); label = 'Yesterday'; lastDay = y; }
  else if (period === 'week') { const back = (t.dow + 6) % 7; const mon = addDays(...today, -back); start = mid(mon); end = mid(addDays(...today, 1)); label = 'This week'; lastDay = today; } // Monday-based
  else if (period === 'month') { start = zonedMidnight(t.year, t.month, 1, tz); end = mid(addDays(...today, 1)); label = 'This month'; lastDay = today; }
  else if (period === 'custom') {
    if (!from || !to) throw ApiError.badRequest('Choose a start and end date', 'INVALID_RANGE');
    const [fy, fm, fd] = from.split('-').map(Number); const [ty, tm, td] = to.split('-').map(Number);
    start = zonedMidnight(fy, fm, fd, tz); end = zonedMidnight(...addDays(ty, tm, td, 1), tz);
    if (!(end > start)) throw ApiError.badRequest('The end date must not be before the start date', 'INVALID_RANGE');
    if ((end - start) / DAY_MS > MAX_CUSTOM_RANGE_DAYS + 1) throw ApiError.badRequest(`Choose a range of at most ${MAX_CUSTOM_RANGE_DAYS} days`, 'RANGE_TOO_LARGE');
    label = 'Custom range'; lastDay = [ty, tm, td];
  } else throw ApiError.badRequest('Unknown period', 'INVALID_PERIOD');

  const first = localParts(start, tz); const last = lastDay;
  return { key: period, label, from: start, to: end, fromDate: first.date, toDate: ymd(...last), timezone: tz };
}

/** The window of the same length that ends where `p` starts (for "compare with previous period"). */
function previousPeriod(p) {
  const len = p.to - p.from;
  const from = new Date(p.from.getTime() - len); const to = new Date(p.from.getTime());
  return { key: 'previous', label: 'Previous period', from, to };
}

module.exports = { resolvePeriod, previousPeriod, zonedMidnight };
