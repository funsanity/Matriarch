import ExcelJS from 'exceljs';
import { httpError } from '../http/errors';

export interface SheetData {
  name: string;
  header: string[];
  rows: string[][];
}

export async function writeWorkbook(sheets: SheetData[]): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  for (const s of sheets) {
    const ws = wb.addWorksheet(s.name, { views: [{ state: 'frozen', ySplit: 1 }] });
    // 整列设为文本格式：管理员在导出内容下方新填的行也按文本保存（避免 1.10 → 1.1、1-2 → 日期）
    s.header.forEach((_h, c) => {
      ws.getColumn(c + 1).numFmt = '@';
    });
    const all = [s.header, ...s.rows];
    all.forEach((cells, r) => {
      const row = ws.getRow(r + 1);
      cells.forEach((v, c) => {
        const cell = row.getCell(c + 1);
        cell.value = String(v ?? '');
        cell.numFmt = '@';
        if (r === 0) cell.font = { bold: true };
      });
      row.commit();
    });
  }
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    const o = v as unknown as Record<string, unknown>;
    if ('richText' in o && Array.isArray(o.richText)) {
      return (o.richText as { text: string }[]).map((t) => t.text).join('');
    }
    if ('formula' in o || 'sharedFormula' in o) return 'result' in o ? cellText(o.result as ExcelJS.CellValue) : '';
    if ('error' in o) return '';
    if ('text' in o) return cellText(o.text as ExcelJS.CellValue); // hyperlink
  }
  return '';
}

/** 导入上限：数据行（不含各表表头）总数、每表列数。 */
export const MAX_IMPORT_ROWS = 10_000;
export const MAX_IMPORT_COLS = 200;

/**
 * 读取工作簿为稠密的字符串表格。按"最后一个有值的行 / 列"计算尺寸，并在分配稠密数组之前检查上限
 * （各表最后有值行号 − 1 之和 > maxRows，或某表最后有值列号 > maxCols → 422 TOO_LARGE），
 * 避免远处的单个单元格让服务端分配巨大数组。
 */
export async function readWorkbook(
  bytes: Uint8Array,
  limits: { maxRows: number; maxCols: number } = { maxRows: MAX_IMPORT_ROWS, maxCols: MAX_IMPORT_COLS },
): Promise<SheetData[]> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(Buffer.from(bytes) as unknown as ExcelJS.Buffer);
  } catch {
    httpError(422, 'BAD_FILE', 'not a valid xlsx file');
  }
  // 第一遍：只看有值的行和单元格（ExcelJS 内部是稀疏数组），算出各表尺寸
  const dims = wb.worksheets.map((ws) => {
    let last = 0;
    let width = 0;
    ws.eachRow((row, rn) => {
      let lastCol = 0;
      row.eachCell((_cell, cn) => {
        lastCol = cn;
      });
      if (lastCol > 0) last = rn;
      width = Math.max(width, lastCol);
    });
    return { last, width };
  });
  let dataRows = 0;
  for (const d of dims) {
    if (d.width > limits.maxCols) httpError(422, 'TOO_LARGE', `too many columns (max ${limits.maxCols})`);
    dataRows += Math.max(0, d.last - 1);
  }
  if (dataRows > limits.maxRows) httpError(422, 'TOO_LARGE', `too many rows (max ${limits.maxRows})`);
  const out: SheetData[] = [];
  wb.worksheets.forEach((ws, i) => {
    const { last, width } = dims[i]!;
    const dense: string[][] = [];
    for (let r = 1; r <= last; r++) {
      const row = ws.findRow(r);
      const cells: string[] = [];
      for (let c = 1; c <= width; c++) cells.push(row ? cellText(row.findCell(c)?.value ?? null) : '');
      dense.push(cells);
    }
    out.push({ name: ws.name, header: dense[0] ?? [], rows: dense.slice(1) });
  });
  return out;
}

export function sheetName(code: string, used: Set<string>): string {
  const base = code.replace(/[\\/?*[\]:]/g, '').slice(0, 31) || 'Sheet';
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) {
    const suf = `-${n}`;
    name = base.slice(0, 31 - suf.length) + suf;
  }
  used.add(name.toLowerCase());
  return name;
}
