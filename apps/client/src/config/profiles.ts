import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Id, MemberKind } from '@matriarch/shared/types';
import { homePath } from './home';

export interface Profile {
  name: string;
  server: string;
  kind: MemberKind;
  memberId: Id;
  token: string;
  /** setup 签发的 Agent 令牌：服务端令牌 id（用于吊销）与标签（matriarch@<主机名>）。 */
  tokenId?: string;
  tokenLabel?: string;
}

interface ConfigFile {
  profiles: Record<string, Omit<Profile, 'name'>>;
}

const configPath = () => homePath('config.json');

function readConfig(): ConfigFile {
  try {
    const raw = JSON.parse(readFileSync(configPath(), 'utf8'));
    return { profiles: raw?.profiles && typeof raw.profiles === 'object' ? raw.profiles : {} };
  } catch {
    return { profiles: {} };
  }
}

/** 原子写入并保持 0600（含令牌）。 */
export function writePrivateJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function loadProfiles(): Record<string, Profile> {
  const cfg = readConfig();
  return Object.fromEntries(Object.entries(cfg.profiles).map(([name, p]) => [name, { name, ...p }]));
}

export function getProfile(name: string): Profile | null {
  return loadProfiles()[name] ?? null;
}

export function saveProfile(p: Profile): void {
  const cfg = readConfig();
  const { name, ...rest } = p;
  cfg.profiles[name] = rest;
  writePrivateJson(configPath(), cfg);
}

export function removeProfile(name: string): boolean {
  const cfg = readConfig();
  if (!(name in cfg.profiles)) return false;
  delete cfg.profiles[name];
  writePrivateJson(configPath(), cfg);
  return true;
}

export function hasConfig(): boolean {
  return existsSync(configPath());
}
