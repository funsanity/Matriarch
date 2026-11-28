import { expect, test } from 'bun:test';
import { total } from '../src/cart';

function check(items: Parameters<typeof total>[0], expected: string) {
  const got = total(items);
  if (got !== expected) throw new Error(`E_ROUNDING: total mismatch, expected ${expected} got ${got}`);
  expect(got).toBe(expected);
}

test('单件三位小数价格按"四舍五入到分"', () => check([{ name: '贴纸', price: 1.005, qty: 1 }], '1.01'));
test('多件累加后再取整', () => check([{ name: '笔', price: 0.1, qty: 3 }, { name: '本', price: 0.2, qty: 1 }], '0.50'));
test('大额订单', () => check([{ name: '耳机', price: 1299.995, qty: 1 }], '1300.00'));
test('整数价格', () => check([{ name: '书', price: 35, qty: 2 }], '70.00'));
