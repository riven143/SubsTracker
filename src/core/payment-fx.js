import { formatDateInputInTimezone, getTodayDateStringInTimezone } from './time.js';

const cents = amount => Math.round((amount + Number.EPSILON) * 100) / 100;
const codeOf = p => String(p.currency || 'CNY').trim().toUpperCase();
const valid = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;

export function bookedCny(payment, currency) {
  if (codeOf({currency: payment.currency || currency}) === 'CNY') return Number(payment.amount);
  return valid(payment.amountCny) ? payment.amountCny : null;
}

// A short date range also covers weekends and market holidays. Never use a later rate.
export async function quote(day, code, today, request = fetch) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !/^[A-Z]{3}$/.test(code) || day > today) return null;
  const date = new Date(day);
  if (isNaN(+date) || date.toISOString().slice(0,10) !== day) return null;
  if (code === 'CNY') return { rate: 1, rateDate: day };
  const start = new Date(+date - 14 * 86400000).toISOString().slice(0,10);
  try {
    const res = await request('https://api.frankfurter.dev/v1/' + start + '..' + day +
      '?base=' + code + '&symbols=CNY', { signal: AbortSignal.timeout(4500) });
    if (!res.ok) return null;
    const { rates, base } = await res.json();
    if (base !== code || !rates) return null;
    const rateDate = Object.keys(rates).filter(d => d >= start && d <= day &&
      /^\d{4}-\d\d-\d\d$/.test(d) && valid(rates[d]?.CNY) && rates[d].CNY > 0).sort().pop();
    if (!rateDate) return null;
    // A weekday reference rate may not be published yet. Retry after publication.
    if (rateDate !== day && day === today && ![0,6].includes(date.getUTCDay())) return null;
    return { rate: rates[rateDate].CNY, rateDate };
  } catch { return null; }
}

export async function lockPayment(p, timezone, actual, request = fetch) {
  const day = formatDateInputInTimezone(p.date, timezone);
  const code = codeOf(p);
  const amount = Number(p.amount);
  if (!day || !valid(amount)) throw new Error('支付日期或金额无效');
  const manual = code !== 'CNY' && actual != null && actual !== '';
  if (manual && (!valid(Number(actual)) || !['number','string'].includes(typeof actual) || !String(actual).trim())) throw new Error('人民币实付金额无效');
  const result = { ...p, currency: code, amountCny: null, rate: null, rateDate: null,
    rateSource: 'pending', paymentDay: day };
  if (manual) {
    result.amountCny = cents(Number(actual));
    result.rateSource = 'manual';
    result.rate = amount ? result.amountCny / amount : null;
    result.rateDate = day;
  } else if (code === 'CNY' || amount === 0) {
    result.amountCny = cents(amount);
    result.rateSource = 'native';
    result.rate = code === 'CNY' ? 1 : null;
    result.rateDate = day;
  } else {
    const q = await quote(day, code, getTodayDateStringInTimezone(timezone), request);
    if (q) Object.assign(result, q, { amountCny: cents(amount * q.rate), rateSource: 'Frankfurter' });
  }
  return result;
}

// Bounded hourly backfill for old records, imports, auto-renewals and temporary failures.
// Re-read each record before saving so we don't replace a more recent edit.
export async function retryPayments(env, repo, timezone) {
  const jobs = [];
  for (const sub of await repo.listAll(env)) {
    for (const p of sub.paymentHistory || []) {
      if (p?.amount > 0 && p.date && bookedCny(p,sub.currency) === null && !isNaN(Date.parse(p.date))) {
        jobs.push({sub, p});
      }
    }
  }
  const start = (Math.floor(Date.now()/3600000)*4) % (jobs.length || 1);
  const changes = new Map();
  await Promise.all([...jobs.slice(start),...jobs.slice(0,start)].slice(0,4).map(async ({sub,p}) => {
    const fixed = await lockPayment({...p,currency:p.currency || sub.currency}, timezone);
    if (fixed.amountCny === null) return;
    if (!changes.has(sub.id)) changes.set(sub.id,new Map());
    changes.get(sub.id).set(JSON.stringify(p),fixed);
  }));
  for (const [id, replacements] of changes) {
    const sub = await repo.getById(env,id);
    if (!sub?.paymentHistory) continue;
    const history = sub.paymentHistory.map(p => replacements.get(JSON.stringify(p)) || p);
    if (history.some((p,i) => p !== sub.paymentHistory[i])) await repo.save(env,{...sub,paymentHistory:history});
  }
}
