import { expect, test } from 'bun:test';
import { fireEvent, render } from '@testing-library/react';
import { screen, setupDom } from './dom';
import type { Memory } from '../src/types';
import { I18nProvider, LangSwitch, useT } from '../ui/i18n';
import { AttemptsTimeline, parseAttempts } from '../ui/components/AttemptsTimeline';
import { MemoryDetail } from '../ui/components/MemoryDetail';
import { StatTiles } from '../ui/components/StatTiles';
import { ConfirmButton } from '../ui/components/ConfirmButton';

setupDom();

const memory: Memory = {
  id: 'M1', projectId: 'P1', typeId: 'T1', languageIds: [], tags: ['ui'], title: 'TopBar 刷新闪烁', summary: '重复订阅导致闪烁',
  body: {
    problem: '切换场景时 TopBar 闪烁', cause: '事件重复订阅',
    attempts: '① 加节流，无效\n② 改成单例，仍闪\n③ 打日志发现 onEnable 订阅了两次',
    solution: '在 onDisable 取消订阅', verification: '切换 50 次无闪烁', limits: '',
  },
  triggers: { files: ['src/TopBar.ts'], errorSignatures: [], keywords: [] }, appliesTo: [], status: 'active',
  authorId: 'A', tool: 'claude', source: { kind: 'agent', ref: '' }, evidence: [{ path: 'src/TopBar.ts', lines: '10-20' }],
  review: { score: 92, comments: '清楚', model: 'fake' }, version: 2, threadId: null, mergedInto: null, approvedBy: 'X',
  createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z', expiresAt: null,
};

test('parseAttempts 识别 ①②③、1.、- 开头的行，续行并入上一节点', () => {
  expect(parseAttempts('① a\n② b\n③ c')).toEqual(['a', 'b', 'c']);
  expect(parseAttempts('1. a\n2. b\n  续行')).toEqual(['a', 'b 续行']);
  expect(parseAttempts('- x\n- y')).toEqual(['x', 'y']);
  expect(parseAttempts('一段话')).toEqual(['一段话']);
  expect(parseAttempts('  ')).toEqual([]);
});

test('AttemptsTimeline 把三行试错渲染为 3 个节点，最后一个标为"定位原因"', () => {
  render(<I18nProvider lang="zh"><AttemptsTimeline text={memory.body.attempts} /></I18nProvider>);
  const nodes = screen().getAllByRole('listitem');
  expect(nodes).toHaveLength(3);
  expect(nodes[2]!.textContent).toContain('定位原因');
  expect(nodes[0]!.textContent).not.toContain('定位原因');
});

test('LangSwitch 切换后文案变为英文', () => {
  function Title() {
    const t = useT();
    return <h1>{t('nav.memories')}</h1>;
  }
  render(<I18nProvider lang="zh"><Title /><LangSwitch /></I18nProvider>);
  expect(screen().getByRole('heading').textContent).toBe('记忆');
  fireEvent.click(screen().getByRole('button', { name: /English|EN/ }));
  expect(screen().getByRole('heading').textContent).toBe('Memories');
});

test('MemoryDetail 正文含试错时间线，切换到"来源与审查"标签显示审查分', () => {
  render(<I18nProvider lang="zh"><MemoryDetail memory={memory} /></I18nProvider>);
  expect(screen().getAllByRole('listitem')).toHaveLength(3);
  expect(screen().getByText('切换 50 次无闪烁')).toBeTruthy();
  fireEvent.click(screen().getByRole('tab', { name: '来源与审查' }));
  expect(screen().getByText('92')).toBeTruthy();
});

test('StatTiles 显示避坑、漏召回、新增、净减少', () => {
  render(<I18nProvider lang="zh"><StatTiles avoided={12} missed={2} added={5} netReduced={3} /></I18nProvider>);
  for (const label of ['避坑', '漏召回', '新增', '净减少']) expect(screen().getByText(label)).toBeTruthy();
  expect(screen().getByText('12')).toBeTruthy();
});

test('ConfirmButton 需要二次点击才执行', () => {
  let n = 0;
  render(<I18nProvider lang="zh"><ConfirmButton onConfirm={() => { n += 1; }}>删除</ConfirmButton></I18nProvider>);
  fireEvent.click(screen().getByRole('button', { name: '删除' }));
  expect(n).toBe(0);
  fireEvent.click(screen().getByRole('button', { name: /确认/ }));
  expect(n).toBe(1);
});
