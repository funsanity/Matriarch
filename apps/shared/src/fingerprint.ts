import { createHash } from 'node:crypto';

/** 按 hunk 计算内容指纹：只看增删行内容，忽略行号与空白，squash / rebase 后仍一致。 */
export function hunkHashes(diff: string): string[] {
  const hashes: string[] = [];
  let current: string[] | null = null;
  const flush = () => {
    if (current) {
      const joined = current.join('\n');
      if (joined.replace(/\n/g, '').length > 0) hashes.push(createHash('sha1').update(joined).digest('hex'));
    }
    current = null;
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) {
      flush();
      current = [];
    } else if (line.startsWith('diff --git') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      flush();
    } else if (current && (line.startsWith('+') || line.startsWith('-'))) {
      const content = line.slice(1).replace(/\s+/g, '');
      if (content.length > 0) current.push(content);
    }
  }
  flush();
  return hashes;
}

export function coverage(ciHashes: string[], known: Set<string>): number {
  if (ciHashes.length === 0) return 0;
  return ciHashes.filter((h) => known.has(h)).length / ciHashes.length;
}
