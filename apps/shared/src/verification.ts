const MISSING = new Set(['', '未验证', '无', 'none', 'n/a', 'unverified']);

/** "验证结果"为空或仅为未验证类占位词时视为缺失。 */
export function isVerificationMissing(text: string | null | undefined): boolean {
  if (text == null) return true;
  return MISSING.has(text.replace(/\s+/g, '').toLowerCase());
}
