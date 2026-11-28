import type { Memory } from '@matriarch/shared/types';

export interface RenderCtx {
  typeName: string;
  authorName: string;
}

/** Windows 保留设备名（不分大小写，带扩展名也算，如 `nul.txt`）：建不出同名目录。 */
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * 目录名：类型名去掉路径分隔与开头的点，避免写出工作区之外；结尾的点 / 空格换成 `_`、
 * Windows 保留名加 `_` 前缀，否则在 Windows 上写不出来（该项永远失败并卡住整个队列）。
 */
function safeDir(name: string): string {
  const s = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_').trim().replace(/[. ]+$/, '_');
  if (!s) return '_';
  return WIN_RESERVED.test(s) ? `_${s}` : s;
}

/** 记忆在镜像仓库里的路径：`<类型>/<id>.md`。 */
export function mirrorPath(m: Pick<Memory, 'id'>, typeName: string): string {
  return `${safeDir(typeName)}/${m.id}.md`;
}

const SECTIONS: [keyof Memory['body'], string][] = [
  ['problem', '问题'],
  ['cause', '原因'],
  ['attempts', '试错'],
  ['solution', '解决'],
  ['verification', '验证'],
  ['limits', '局限'],
];

/** front-matter 的值统一用 JSON 写法（同时是合法 YAML），输出稳定、可比较。 */
const v = (x: unknown) => JSON.stringify(x ?? null);

/** 把一条记忆渲染为 Markdown（front-matter + 六段正文）。输出只取决于记忆内容，重复导出结果相同。 */
export function renderMemory(m: Memory, ctx: RenderCtx): string {
  const fm = [
    `id: ${v(m.id)}`,
    `title: ${v(m.title)}`,
    `type: ${v(ctx.typeName)}`,
    `status: ${v(m.status)}`,
    `author: ${v(ctx.authorName)}`,
    `version: ${m.version}`,
    `tags: ${v(m.tags)}`,
    `appliesTo: ${v(m.appliesTo)}`,
    `evidence: ${v(m.evidence)}`,
    `checkRule: ${v(m.checkRule ?? null)}`,
    `expiresAt: ${v(m.expiresAt)}`,
    `createdAt: ${v(m.createdAt)}`,
  ];
  const parts = [`---\n${fm.join('\n')}\n---`, `# ${m.title}`];
  if (m.summary.trim()) parts.push(m.summary.trim());
  for (const [key, label] of SECTIONS) {
    const text = (m.body?.[key] ?? '').trim();
    if (text) parts.push(`## ${label}\n\n${text}`);
  }
  return `${parts.join('\n\n')}\n`;
}
