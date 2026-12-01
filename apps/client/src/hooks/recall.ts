import { basename, extname } from 'node:path';
import type { Id, RecallEntry, RecallRecord } from '@matriarch/shared/types';
import { matchErrors, matchFiles, toRepoPath } from '@matriarch/shared/triggers';
import type { Binding } from '../config/binding';
import type { RecallIndex } from '../local/recall-index';
import { searchEntries, strictTerm } from '../local/sync';
import type { SessionState } from './state';

export type InternalEvent =
  | { kind: 'session-start' }
  | { kind: 'prompt'; text: string }
  | { kind: 'pre-edit'; paths: string[] }
  | { kind: 'post-tool'; output: string; /** 三期：刚改过的文件（绝对路径），用于检查规则 */ paths?: string[] }
  | { kind: 'session-end' };

export interface Candidate {
  id: Id;
  score: number;
  record: RecallRecord;
}

/** 服务端 POST /recall/prompt 的一条命中（Task 10 起由 entry.ts 传入）。 */
export interface RemoteHit {
  entry: RecallEntry;
  score: number;
  /** 向量相似度；纯关键词结果没有。 */
  similarity?: number;
  reason: string;
  /** 服务端认为是请求者推送中的收藏。 */
  pushing: boolean;
}

/** 一次注入的两档：确定匹配（标题 + 摘要）与可能相关（只列标题和 id）。 */
export interface RecallPlan {
  confirmed: RecallRecord[];
  maybe: RecallRecord[];
}

/**
 * 分层阈值（设计 B1 / 第 9 节的默认值，后续按测试数据微调）：
 * 远程相似度 ≥ 0.6 才算确定；推送中的收藏放宽到 ≥ 0.5；0.5–0.6 与没有相似度的纯关键词结果只算可能相关；< 0.5 丢弃。
 */
export const CONFIRM_SIMILARITY = 0.6;
export const FAVORITE_CONFIRM_SIMILARITY = 0.5;
export const MAYBE_SIMILARITY = 0.5;
/** 本项目条目的排序系数（与服务端 search.ts 的 PROJECT_FACTOR 同值）。 */
export const PROJECT_FACTOR = 1.1;
/** 会话开始时超出名额的推送中收藏放进「可能相关」行，此时上限放宽到 10（覆盖 maybeMax，maybeMax=0 也列出）。 */
export const SESSION_START_MAYBE_MAX = 10;

/** 标题切片用的标点 / 空格。 */
const TITLE_SPLIT = /[\s,，。、:：;；!！?？()（）\[\]【】"'“”‘’\-—/]+/;
/** 宽松匹配的中文停用词：标题里的中文段先按这些词断开，再取 ≥2 字的片段。 */
const CN_STOP = ['为什么', '怎么办', '问题', '一个', '这个', '那个', '什么', '怎么', '如何', '帮我', '看下', '看看', '一下', '可以', '现在', '然后', '还是', '没有', '不是', '就是', '因为', '所以', '如果', '但是', '我们', '你们', '他们', '时候', '需要', '应该', '已经', '一直', '总是', '出现', '这里', '那里', '不能', '不会', '一些', '有些', '是否', '还有', '或者'];
const CN_STOP_RE = new RegExp([...CN_STOP].sort((a, b) => b.length - a.length).join('|'), 'g');
const ASCII = /^[\x00-\x7f]+$/;

/**
 * 标题切出的宽松匹配词：先按标点 / 空格切片；纯英文片段整体使用（strictTerm 再筛 ≥3 字符、非停用词）；
 * 含中文的片段取其中的英文词，以及中文段按停用词断开后的 ≥2 字片段（不再细切成两字词，免得过宽；
 * 只切收藏这一侧的标题，不切提示词，见设计第 9 节第 2 条）。
 */
function titleTerms(title: string): string[] {
  const out: string[] = [];
  for (const frag of title.toLowerCase().split(TITLE_SPLIT)) {
    if (!frag) continue;
    if (ASCII.test(frag)) {
      out.push(frag);
      continue;
    }
    out.push(...(frag.match(/[a-z0-9_]+/g) ?? []));
    for (const run of frag.match(/\p{Script=Han}+/gu) ?? []) {
      for (const piece of run.split(CN_STOP_RE)) {
        if (piece.length < 2) continue;
        out.push(piece);
      }
    }
  }
  return out;
}

const fileWords = (e: RecallEntry) => e.triggers.files.map((f) => basename(f, extname(f))).filter((w) => !w.includes('*'));

/** 推送中收藏的宽松匹配：收藏这一侧的词（关键词、文件名、报错特征、标题片段）出现在提示词里即命中。 */
export function favoriteMatches(text: string, entries: RecallEntry[]): Candidate[] {
  const hay = text.toLowerCase();
  const out: Candidate[] = [];
  const at = new Date().toISOString();
  for (const e of entries) {
    const words = [...e.triggers.keywords, ...fileWords(e), ...e.triggers.errorSignatures, ...titleTerms(e.title)];
    const hit = words.find((w) => strictTerm(w.trim().toLowerCase())?.(hay));
    if (hit) out.push({ id: e.id, score: 1 + e.quality, record: { memoryId: e.id, kind: 'prompt', reason: `提示词提到「${hit.trim()}」`, at } });
  }
  return out;
}

/** 提示词里出现了记忆的关键词或相关文件名（适合没有空格的中文长句）。 */
function promptMatches(text: string, entries: RecallEntry[]): Candidate[] {
  const hay = text.toLowerCase();
  const out: Candidate[] = [];
  const at = new Date().toISOString();
  for (const e of entries) {
    const words = [...e.triggers.keywords, ...fileWords(e)];
    const hit = words.find((w) => strictTerm(w.trim().toLowerCase())?.(hay));
    if (hit) out.push({ id: e.id, score: 1 + e.quality, record: { memoryId: e.id, kind: 'prompt', reason: `提示词提到「${hit}」`, at } });
  }
  return out;
}

/** 提示词的某个词（严格匹配）命中标题或关键词：本机检索结果里算「确定」，否则（只命中摘要等）算「可能」。 */
function titleOrKeywordHit(e: RecallEntry, text: string): boolean {
  const title = e.title.toLowerCase();
  const kws = e.triggers.keywords.map((k) => k.toLowerCase());
  return text.toLowerCase().split(/\s+/).some((t) => {
    const m = t ? strictTerm(t) : null;
    return !!m && (m(title) || kws.some((k) => m(k)));
  });
}

/** 层：0 = 推送中的收藏，1 = 确定匹配，2 = 可能相关。 */
type Tier = 0 | 1 | 2;
interface Tiered { entry: RecallEntry; tier: Tier; score: number; record: RecallRecord }

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * 按事件找出要注入的记忆，分两档：
 * - 确定匹配：推送中的收藏（层 0）在前，其余确定匹配（层 1）在后；受 min(perInjectMax, perSessionMax − 已注入数) 限制；
 * - 可能相关：超出名额的确定匹配在前，其余可能相关（层 2）在后；受 maybeMax 限制（会话开始放宽到 10）。
 * 层内按分数降序（本项目条目乘 PROJECT_FACTOR）；会话开始的收藏例外，按收藏时间倒序。已完整注入的条目不再出现；已列过的不再进可能相关，但可升为确定。
 */
export function recallFor(
  event: InternalEvent,
  ctx: { binding: Binding; state: SessionState; index: RecallIndex; remote?: RemoteHit[]; now?: Date },
): RecallPlan {
  const { state, index, binding } = ctx;
  const now = ctx.now ?? new Date();
  const at = now.toISOString();
  const local = index.entries();
  const pushing = new Set(index.pushingFavoriteIds(now));
  const listedFav = new Set(index.favoriteIds);
  const factor = (e: RecallEntry) => (index.projectId && e.projectId === index.projectId ? PROJECT_FACTOR : 1);
  const favLabel = (id: Id) => {
    // 服务端说推送中、但本地收藏表还没有（下次同步才有截止时间）：只标「收藏」，不猜日期
    if (!Object.hasOwn(index.favoritePushUntil, id) && !listedFav.has(id)) return '收藏';
    const t = Date.parse(index.favoritePushUntil[id] ?? '');
    if (Number.isNaN(t)) return '收藏（长期）';
    const d = new Date(t);
    return `收藏（推送至 ${pad(d.getMonth() + 1)}-${pad(d.getDate())}）`;
  };
  const cands: Tiered[] = [];
  const add = (entry: RecallEntry, tier: Tier, score: number, kind: RecallRecord['kind'], reason: string) =>
    cands.push({ entry, tier, score, record: { memoryId: entry.id, kind, reason, at } });

  switch (event.kind) {
    case 'session-start': {
      // 设计 9.1：按收藏时间倒序（favoriteIds 由服务端按此顺序给出），不按质量 / 项目重排
      index.favoriteIds.forEach((id, i) => {
        const e = pushing.has(id) ? index.get(id) : undefined;
        if (e) add(e, 0, index.favoriteIds.length - i, 'session-start', favLabel(id));
      });
      break;
    }
    case 'prompt': {
      const byId = new Map(local.map((e) => [e.id, e]));
      for (const c of favoriteMatches(event.text, local.filter((e) => pushing.has(e.id)))) {
        const e = byId.get(c.id)!;
        add(e, 0, c.score * factor(e), 'prompt', c.record.reason);
      }
      for (const c of promptMatches(event.text, local)) {
        const e = byId.get(c.id)!;
        add(e, 1, c.score * factor(e), 'prompt', c.record.reason);
      }
      for (const h of searchEntries(local, event.text, 10, { strict: true })) {
        add(h.entry, titleOrKeywordHit(h.entry, event.text) ? 1 : 2, h.score * factor(h.entry), 'prompt', h.reason.replace(/^离线·/, ''));
      }
      for (const h of ctx.remote ?? []) {
        const sim = h.similarity;
        // 服务端说推送中、但本地已按 pushUntil 判为过期的，按普通条目处理
        const fav = h.pushing && !(listedFav.has(h.entry.id) && !pushing.has(h.entry.id));
        // 远程分数已含服务端的本项目系数，不再相乘
        if (sim === undefined) add(h.entry, 2, h.score, 'prompt', h.reason);
        else if (fav && sim >= FAVORITE_CONFIRM_SIMILARITY) add(h.entry, 0, h.score, 'prompt', h.reason);
        else if (sim >= CONFIRM_SIMILARITY) add(h.entry, 1, h.score, 'prompt', h.reason);
        else if (sim >= MAYBE_SIMILARITY) add(h.entry, 2, h.score, 'prompt', h.reason);
      }
      break;
    }
    case 'pre-edit': {
      for (const abs of event.paths) {
        const rel = toRepoPath(abs, binding.repoRoot);
        if (!rel) continue;
        for (const { entry } of matchFiles(rel, local)) add(entry, 1, (1 + entry.quality) * factor(entry), 'pre-edit', `你正在改 ${rel}`);
      }
      break;
    }
    case 'post-tool': {
      for (const { entry, signature } of matchErrors(event.output, local)) {
        add(entry, 1, (2 + entry.quality) * factor(entry), 'on-error', `这个错误团队遇到过：${signature.slice(0, 120)}`);
      }
      break;
    }
    case 'session-end':
      return { confirmed: [], maybe: [] };
  }

  // 推送中的收藏整体排在其他确定匹配之前；理由标出收藏有效期
  for (const c of cands) {
    if (c.tier === 1 && pushing.has(c.entry.id)) c.tier = 0;
    if (c.tier === 0 && c.record.kind !== 'session-start') c.record.reason = `${favLabel(c.entry.id)}：${c.record.reason}`;
  }

  // 同一条取最高层（同层取高分）；已完整注入的不再出现
  const injected = new Set(state.injectedIds);
  const best = new Map<Id, Tiered>();
  for (const c of cands) {
    if (injected.has(c.entry.id)) continue;
    const prev = best.get(c.entry.id);
    if (!prev || c.tier < prev.tier || (c.tier === prev.tier && c.score > prev.score)) best.set(c.entry.id, c);
  }
  const sorted = [...best.values()].sort((a, b) => a.tier - b.tier || b.score - a.score);

  const left = Math.max(0, Math.min(index.budget.perInjectMax, index.budget.perSessionMax - state.injectedIds.length));
  const strong = sorted.filter((c) => c.tier < 2);
  const mentioned = new Set(state.mentionedIds);
  const maxMaybe = event.kind === 'session-start' ? SESSION_START_MAYBE_MAX : Number.isFinite(index.budget.maybeMax) ? Math.max(0, Math.floor(index.budget.maybeMax)) : 3;
  const maybe = [...strong.slice(left), ...sorted.filter((c) => c.tier === 2)]
    .filter((c) => !mentioned.has(c.entry.id))
    .slice(0, maxMaybe)
    .map((c): RecallRecord => ({ ...c.record, kind: 'maybe' }));
  return { confirmed: strong.slice(0, left).map((c) => c.record), maybe };
}

/**
 * 确定匹配每条一行：[Matriarch] 《标题》— 摘要（召回理由：…）用 get_memory <id> 查看全文；
 * 有可能相关时追加一行：[Matriarch] 可能相关：《A》(idA) /《B》(idB) — 需要时用 get_memory 查看。
 * 不属于当前项目的条目（公共库）在标题后加「（公共）」。
 */
export function formatInjection(plan: RecallPlan, entries: RecallEntry[], currentProjectId: Id | null): string {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const pub = (e: RecallEntry) => (currentProjectId && e.projectId !== currentProjectId ? '（公共）' : '');
  const lines: string[] = [];
  for (const r of plan.confirmed) {
    const e = byId.get(r.memoryId);
    if (e) lines.push(`[Matriarch] 《${e.title}》${pub(e)}— ${e.summary}（召回理由：${r.reason}）用 get_memory ${e.id} 查看全文`);
  }
  const maybe = plan.maybe.flatMap((r) => {
    const e = byId.get(r.memoryId);
    return e ? [`《${e.title}》${pub(e)}(${e.id})`] : [];
  });
  if (maybe.length) lines.push(`[Matriarch] 可能相关：${maybe.join(' /')} — 需要时用 get_memory 查看`);
  return lines.join('\n');
}
