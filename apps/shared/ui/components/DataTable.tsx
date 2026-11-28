import type { ReactNode } from 'react';
import { EmptyState } from './EmptyState';

export interface Column<T> {
  key: string;
  header: ReactNode;
  render?(row: T): ReactNode;
  align?: 'left' | 'right' | 'center';
  width?: string;
}

export function DataTable<T>({ columns, rows, rowKey, onRowClick, empty, selectedKey }: {
  columns: Column<T>[];
  rows: T[];
  rowKey(row: T): string;
  onRowClick?(row: T): void;
  empty?: ReactNode;
  selectedKey?: string;
}) {
  if (rows.length === 0) return <>{empty ?? <EmptyState />}</>;
  return (
    <div className="mx-table-wrap">
      <table className="mx-table">
        <thead>
          <tr>{columns.map((c) => <th key={c.key} style={{ textAlign: c.align, width: c.width }}>{c.header}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const k = rowKey(r);
            return (
              <tr key={k} className={`${onRowClick ? 'is-clickable' : ''}${selectedKey === k ? ' is-selected' : ''}`} onClick={onRowClick ? () => onRowClick(r) : undefined}>
                {columns.map((c) => <td key={c.key} style={{ textAlign: c.align }}>{c.render ? c.render(r) : String((r as any)[c.key] ?? '')}</td>)}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
