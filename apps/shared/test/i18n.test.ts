import { expect, spyOn, test } from 'bun:test';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import zh from '../i18n/zh.json';
import en from '../i18n/en.json';
import { I18nProvider, translate, useT } from '../ui/i18n';

test('zh 与 en 键集合完全相同，且没有空文案', () => {
  expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  for (const [k, v] of [...Object.entries(zh), ...Object.entries(en)]) expect(v.trim().length, k).toBeGreaterThan(0);
});

test('插值：{name} 被替换；数字也可', () => {
  expect(translate('zh', 'stats.avoidedHint', { n: 3 })).toContain('3');
});

test('useT 缺键时返回键名并 console.warn（开发模式）', () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  function Probe() {
    const t = useT();
    return createElement('span', null, t('no.such.key'));
  }
  const html = renderToString(createElement(I18nProvider, { lang: 'zh', children: createElement(Probe) }));
  expect(html).toContain('no.such.key');
  expect(warn).toHaveBeenCalled();
  expect(String(warn.mock.calls[0]?.[0])).toContain('no.such.key');
  warn.mockRestore();
});
