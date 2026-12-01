import { z } from 'zod';
import type { CaptureInput } from './truncate';

export const GENERATE_SYSTEM = `你是团队记忆系统的"生成 AI"。你会收到一次编码工作的代码变更（diff）、会话摘录、报错和提交说明，判断其中是否有值得写成团队记忆的经验，有就写成一条候选记忆。

硬性要求：
1. 多数情况应回答"不值得记"（worth=false）。只有别人以后大概率会再次遇到、且答案不显而易见的问题才值得记。
2. 只为【已解决并已验证】的问题生成。问题未解决、只是尝试、推测、计划、或没有验证依据 → worth=false，并在 reasonIfNot 用一句中文说明原因。
3. 证据（evidence）只能引用 diff 或会话中实际出现的文件路径，使用仓库相对路径，不得编造。
4. triggers.errorSignatures 只能摘自会话或报错原文中真实出现的报错文本（可去掉行号、地址等易变部分）；没有报错就留空。
5. triggers.keywords 给 5–12 个检索关键词：覆盖中文和英文说法、成员描述症状时的口语说法、涉及的模块 / 组件名、常见同义词。
6. appliesTo 仅当 diff 或会话明确提到依赖包与版本时填写，否则留空数组。
7. body 六段用中文写清楚：problem 问题现象、cause 根因、attempts 尝试过但无效的做法（按序号）、solution 解决办法、verification 如何验证（必须具体，例如"iPhone 14 真机通过"、"单测 xxx 通过"）、limits 适用限制。
8. title 不超过 40 字，summary 不超过 120 字，能让人一眼判断是否相关。
9. type 与 languages 只能从给定列表中选择。
10. 不要包含密钥、令牌、密码、个人信息。
11. checkRule（检查规则，可选）：如果这个问题的"出错写法"能用一行代码的正则表达式准确识别，就起草一条规则，让客户端和 CI 以后自动拦截同样的写法；否则给 null。
    格式 { "kind": "regex", "pattern": 正则, "flags": ""/"i"/"m"/"im", "files": [仓库相对 glob，如 "src/**/*.ts"], "message": 一句话说明为什么不能这样写、应该怎么写 }。
    要求：pattern 必须命中 diff 中被删除（-）的那行出错写法，且不能命中修复后新增（+）的行，也不能命中 diff 里未改动的上下文行（空格开头的行，即已知正常的代码）；
    逐行匹配；不超过 300 字符；不得使用反向引用或 (a+)+ 这类嵌套量词；files 覆盖以后可能重犯同样写法的同类代码（如 "src/**/*.ts"），不要只写这次改的那一个文件——规则的用处是在别处重犯时拦住；但不得是 "**/*" 或 "*"。
    范围放宽后要靠 pattern 本身压低误报：把出错写法的上下文特征写进正则（作用在什么对象 / 变量上、配合什么参数），例如只匹配"对用户输入调用 eval"而不是所有 eval 调用；同名但无害的用法不应命中。
    修复删掉了一种具体、可辨认的错误写法（例如某个 API 的特定用法、某个参数取值）时，应当起草规则——这正是以后自动拦截复发的依据；
    只有出错写法无法用一行正则准确区分（如逻辑顺序、跨行状态）、或规则必然大量误报时才给 null。

只输出一个 JSON 对象。`;

/** 生成 AI 起草的规则只做结构上的宽松解析（格式错误按没有规则处理，不影响生成）；真正的校验与自检在共享时进行。 */
const DraftRule = z.object({ kind: z.string(), pattern: z.string(), flags: z.string().optional().nullable(), files: z.array(z.string()), message: z.string() }).passthrough();

const Body = z.object({
  problem: z.string(),
  cause: z.string(),
  attempts: z.string(),
  solution: z.string(),
  verification: z.string(),
  limits: z.string().default(''),
});

const Worth = z.object({
  worth: z.literal(true),
  type: z.string().default(''),
  languages: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(500),
  body: Body,
  triggers: z.object({ errorSignatures: z.array(z.string()).default([]), keywords: z.array(z.string()).default([]) }).default({}),
  appliesTo: z.array(z.object({ pkg: z.string(), range: z.string() })).default([]),
  evidence: z.array(z.object({ path: z.string(), lines: z.string().optional() })).default([]),
  checkRule: DraftRule.nullable().optional().catch(null),
});
const NotWorth = z.object({ worth: z.literal(false), reasonIfNot: z.string().default('') });

export const GenerateOutput = z.discriminatedUnion('worth', [Worth, NotWorth]);
export type GenerateOutput = z.output<typeof GenerateOutput>;

const strArr = { type: 'array', items: { type: 'string' } };
/** 检查规则的 JSON schema（生成与整理共用）；可为 null。 */
export const CHECK_RULE_SCHEMA = {
  type: ['object', 'null'],
  additionalProperties: false,
  required: ['kind', 'pattern', 'flags', 'files', 'message'],
  properties: {
    kind: { type: 'string', enum: ['regex'] },
    pattern: { type: 'string' },
    flags: { type: 'string', enum: ['', 'i', 'm', 'im'] },
    files: { type: 'array', items: { type: 'string' } },
    message: { type: 'string' },
  },
} as const;
export const GENERATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['worth'],
  properties: {
    worth: { type: 'boolean' },
    reasonIfNot: { type: 'string' },
    type: { type: 'string' },
    languages: strArr,
    tags: strArr,
    title: { type: 'string' },
    summary: { type: 'string' },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['problem', 'cause', 'attempts', 'solution', 'verification', 'limits'],
      properties: Object.fromEntries(['problem', 'cause', 'attempts', 'solution', 'verification', 'limits'].map((k) => [k, { type: 'string' }])),
    },
    triggers: {
      type: 'object',
      additionalProperties: false,
      required: ['errorSignatures', 'keywords'],
      properties: { errorSignatures: strArr, keywords: strArr },
    },
    appliesTo: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['pkg', 'range'], properties: { pkg: { type: 'string' }, range: { type: 'string' } } },
    },
    evidence: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['path'], properties: { path: { type: 'string' }, lines: { type: 'string' } } },
    },
    checkRule: CHECK_RULE_SCHEMA,
  },
} as const;

function section(title: string, text: string | undefined): string {
  return text && text.trim() ? `## ${title}\n${text}\n\n` : '';
}

export function buildGenerateUser(input: CaptureInput, typeNames: string[], languageNames: string[]): string {
  return [
    `可选 type：${typeNames.join('、')}\n可选 languages：${languageNames.join('、') || '（无）'}\n使用的工具：${input.tool ?? '未知'}\n\n`,
    section('Agent 自述', input.agentSummary),
    section('报错原文', input.errorText),
    section('提交说明', input.commitMessages?.join('\n')),
    section('代码变更（diff）', input.diff || '（无）'),
    section('会话摘录', input.session),
  ].join('');
}
