/** 记忆向量的存储、增量索引与暴力余弦检索（memory_vectors 表）。 */
import type { Database } from 'bun:sqlite';
import type { Id, Memory } from '@matriarch/shared/types';
import { memoryFromRow, onMemoryChanged } from '../memories/store';
import { l2normalize, type Embedder } from './embed';

/** 向量文本 = 标题 + 摘要 + 问题 + 原因 + 关键词（不含解决方案细节与验证结果，避免稀释语义）。 */
export function vectorText(m: Memory): string {
  return [m.title, m.summary, m.body.problem, m.body.cause, [...m.triggers.keywords, ...m.tags].join(' ')]
    .map((s) => (s ?? '').trim())
    .filter(Boolean)
    .join('\n');
}

function toBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

function fromBlob(b: Uint8Array): Float32Array {
  // 复制一份以保证 4 字节对齐
  return new Float32Array(Uint8Array.from(b).buffer);
}

/** force=false 时，并发下旧版本的异步结果不能覆盖新版本；backfill 读的是当前行，用 force=true 无条件覆盖。 */
function store(db: Database, embedder: Embedder, m: Pick<Memory, 'id' | 'version'>, v: Float32Array, force = false): void {
  if (v.length !== embedder.dim) throw new Error(`向量维度 ${v.length} 与模型声明 ${embedder.dim} 不符`);
  const guard = force ? '' : 'where excluded.version >= memory_vectors.version or excluded.model != memory_vectors.model or excluded.dim != memory_vectors.dim';
  db.run(
    `insert into memory_vectors(memory_id, version, model, dim, vector) values (?, ?, ?, ?, ?)
     on conflict(memory_id) do update set version = excluded.version, model = excluded.model, dim = excluded.dim, vector = excluded.vector ${guard}`,
    [m.id, m.version, embedder.model, embedder.dim, toBlob(l2normalize(v))],
  );
}

export async function indexMemory(db: Database, embedder: Embedder, m: Memory): Promise<void> {
  const [v] = await embedder.embed([vectorText(m)], 'passage');
  store(db, embedder, m, v!);
}

export function deleteVector(db: Database, id: Id): void {
  db.run('delete from memory_vectors where memory_id = ?', [id]);
}

/** 为已生效、但无向量 / 版本不符 / 模型或维度不同的记忆补建向量；返回本次处理条数。 */
export async function backfill(db: Database, embedder: Embedder, limit = 200): Promise<number> {
  const rows = db.query(
    `select m.* from memories m left join memory_vectors v on v.memory_id = m.id
     where m.status = 'active' and (v.memory_id is null or v.version != m.version or v.model != ? or v.dim != ?)
     order by m.id limit ?`,
  ).all(embedder.model, embedder.dim, limit) as any[];
  if (rows.length === 0) return 0;
  const memories = rows.map(memoryFromRow);
  const vectors = await embedder.embed(memories.map(vectorText), 'passage');
  db.transaction(() => memories.forEach((m, i) => store(db, embedder, m, vectors[i]!, true)))();
  return memories.length;
}

/** 在可见范围（给定项目、已生效、当前模型）内暴力余弦；按相似度降序。count = 参与比较的向量数。 */
export function vectorSearch(
  db: Database,
  embedder: Embedder,
  projectIds: Id[],
  query: Float32Array,
  limit = 50,
): { ranked: { id: Id; similarity: number }[]; count: number } {
  if (projectIds.length === 0) return { ranked: [], count: 0 };
  const rows = db.query(
    `select v.memory_id id, v.vector from memory_vectors v join memories m on m.id = v.memory_id
     where m.status = 'active' and m.project_id in (${projectIds.map(() => '?').join(',')}) and v.model = ? and v.dim = ?`,
  ).all(...projectIds, embedder.model, embedder.dim) as { id: Id; vector: Uint8Array }[];
  const q = l2normalize(Float32Array.from(query));
  const min = embedder.minSimilarity ?? 0;
  const ranked: { id: Id; similarity: number }[] = [];
  for (const r of rows) {
    const v = fromBlob(r.vector);
    let dot = 0;
    for (let i = 0; i < q.length; i++) dot += q[i]! * v[i]!;
    if (dot >= min && dot > 0) ranked.push({ id: r.id, similarity: dot });
  }
  ranked.sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id));
  return { ranked: ranked.slice(0, limit), count: rows.length };
}

/** 记忆生效 / 修改时异步建向量，离开生效状态时删除向量。embedder 每次现取（服务启动后才异步加载完成）。 */
export function wireVectorIndex(db: Database, getEmbedder: () => Embedder | null | undefined): void {
  onMemoryChanged(db, (m) => {
    if (m.status !== 'active') {
      deleteVector(db, m.id);
      return;
    }
    const embedder = getEmbedder();
    if (!embedder) return;
    indexMemory(db, embedder, m).catch((err) => console.warn(`[embed] 建向量失败 ${m.id}：${(err as Error)?.message ?? err}`));
  });
}
