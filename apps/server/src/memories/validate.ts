import { z } from 'zod';

/** 标题 / 摘要长度上限（记忆编辑与 xlsx 导入共用）。 */
export const TITLE_MAX = 200;
export const SUMMARY_MAX = 500;
export const EvidenceSchema = z.array(
  z.object({ path: z.string(), lines: z.string().optional(), commit: z.string().optional(), blobSha: z.string().optional() }),
);
