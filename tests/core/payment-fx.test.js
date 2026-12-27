import { describe, expect, it, vi } from 'vitest';
import { bookedCny, lockPayment, quote, retryPayments } from '../../src/core/payment-fx.js';
import { getCurrencySymbol } from '../../src/core/currency-format.js';
import { calculateYearlyExpense } from '../../src/core/currency.js';

const zone = 'Asia/Shanghai';
const item = {currency:'CAD', amount:15, date:'2025-01-03T17:00:00Z'};
const mock = async () => Response.json({base:'CAD',rates:{
  '2025-01-03':{CNY:5.0382}, '2025-01-06':{CNY:5.4}
}});
describe('payment cost', () => {
  it('uses local payment day and the last published rate on a weekend',async () => {
    expect(getCurrencySymbol('CAD')).toBe('CA$');
    const p = await lockPayment(item,zone,null,mock);
    expect(p).toMatchObject({amountCny:75.57,rateDate:'2025-01-03',paymentDay:'2025-01-04',rateSource:'Frankfurter'});
    expect(await quote('2025-01-06','CAD','2025-01-05',mock)).toBeNull();
  });
  it('locks actual cost independently of subsequent exchange rates',async () => {
    const request = vi.fn();
    const p = await lockPayment(item,zone,77,request);
    expect(request).not.toHaveBeenCalled();
    expect(bookedCny(p)).toBe(77);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2025-05-03T00:00:00Z'));
      expect(calculateYearlyExpense([{paymentHistory:[p,item]}],zone,{CAD:0.1}).amount).toBe(77);
    } finally { vi.useRealTimers(); }
  });
  it('does not use a stale previous-day rate prematurely or count unpriced bills',async () => {
    expect(await quote('2025-01-07','CAD','2025-01-07',mock)).toBeNull();
    const p = await lockPayment(item,zone,null,async()=>{throw Error()});
    expect(bookedCny(p)).toBeNull();
    const sub = {id:'x',paymentHistory:[p]};
    const repo = {listAll:async()=>[sub],getById:async()=>sub,save:vi.fn()};
    vi.stubGlobal('fetch',mock);
    try {
      await retryPayments({},repo,zone);
      expect(repo.save.mock.calls[0][1].paymentHistory[0].amountCny).toBe(75.57);
    } finally {vi.unstubAllGlobals();}
  });
});