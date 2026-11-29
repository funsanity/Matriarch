import { Api } from '../api/client';
import type { CliIo } from '../cli';
import { loadProfiles, type Profile } from '../config/profiles';
import { choose, describeError } from './io';
import { HUMAN_PROFILE, type MeResponse } from './setup';

const PUBLIC_CODE = 'public';

/**
 * install 省略 --project 时自动选择：按人类档案的 /me 项目角色，排除内置的公共知识库（除非只有它）；
 * 一个 → 直接用；多个 → 交互选择，不能交互时报错列出代码。返回项目代码，或退出码。
 */
export async function autoProject(io: CliIo, fallback: Profile | null): Promise<string | number> {
  const profiles = loadProfiles();
  const human = profiles[HUMAN_PROFILE]?.kind === 'human' ? profiles[HUMAN_PROFILE]! : Object.values(profiles).find((p) => p.kind === 'human') ?? null;
  const who = human ?? fallback;
  if (!who) {
    io.err('需要 --project <项目代码>（还没有登录，无法自动选择项目：先运行 matriarch setup）');
    return 2;
  }
  let roles: MeResponse['roles'];
  try {
    roles = (await new Api(who, { timeoutMs: 5000 }).get<MeResponse>('/me')).roles ?? [];
  } catch (err) {
    io.err(`无法自动选择项目（${describeError(err)}）。请用 --project <项目代码> 指定。`);
    return 1;
  }
  let candidates = roles.filter((r) => r.code !== PUBLIC_CODE);
  if (candidates.length === 0) candidates = roles.filter((r) => r.code === PUBLIC_CODE);
  if (candidates.length === 0) {
    io.err('你还没有加入任何项目，请联系管理员把你加入项目后重试。');
    return 1;
  }
  if (candidates.length === 1) {
    io.out(`项目：${candidates[0]!.code}（${candidates[0]!.name}）`);
    return candidates[0]!.code;
  }
  const options = candidates.map((r) => `${r.code}（${r.name}）`);
  const picked = await choose(io, '你参与了多个项目，选择本仓库对应的项目：', options);
  const idx = picked === null ? -1 : options.indexOf(picked);
  if (idx === -1) {
    io.err(`你参与了多个项目：${candidates.map((r) => r.code).join('、')}。请用 --project <项目代码> 指定。`);
    return 2;
  }
  return candidates[idx]!.code;
}
