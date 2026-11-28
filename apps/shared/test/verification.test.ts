import { expect, test } from 'bun:test';
import { isVerificationMissing } from '../src/verification';

test('空、空白与"未验证"类文本视为缺失', () => {
  for (const v of ['', '   ', '未验证', ' 未验证 ', '无', 'none', 'N/A', 'n/a', 'Unverified', undefined, null]) {
    expect(isVerificationMissing(v as any)).toBe(true);
  }
});

test('有实际内容的验证结果不算缺失', () => {
  expect(isVerificationMissing('iPhone 14 真机横竖屏切换 10 次正常')).toBe(false);
  expect(isVerificationMissing('npm test 全部通过')).toBe(false);
});
