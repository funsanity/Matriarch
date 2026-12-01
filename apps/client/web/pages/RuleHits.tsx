import { useEffect, useState } from 'react';
import { Link, useT } from '@matriarch/shared/ui';
import { errorText, qs } from '../api';
import { useLocal } from '../app';

interface Hit { id: string; memoryId: string; memoryTitle: string; file: string; line: number; excerpt: string; falsePositive: boolean; falsePositiveSuggested?: boolean; createdAt: string }

/** 规则命中（问题复现）列表：人类成员把误报标出来即确认（同一位置之后不再提示、不再上报、CI 跳过）；Agent 的标记显示为待确认。 */
export function RuleHits() {
  const s = useLocal();
  const t = useT();
  const [hits, setHits] = useState<Hit[] | null>(null);
  const load = () => {
    s.client.server.get(`/rule-hits${qs({ project: s.projectId })}`).then((r) => setHits(r.hits)).catch((e) => { s.notify(errorText(e), 'danger'); setHits([]); });
  };
  useEffect(load, [s.projectId]);
  const mark = async (h: Hit) => {
    try {
      await s.client.local.post('/rule-hits/false-positive', { memoryId: h.memoryId, hitId: h.id, file: h.file, line: h.line, excerpt: h.excerpt });
      s.notify(t('ruleHits.marked'), 'success');
      load();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  return (
    <>
      <div className="mx-page-head">
        <h1 className="mx-page-title">{t('ruleHits.title')}</h1>
      </div>
      <p className="mx-muted">{t('ruleHits.hint')}</p>
      {hits === null ? <p className="mx-muted">{t('common.loading')}</p> : hits.length === 0 ? <p className="mx-muted">{t('ruleHits.empty')}</p> : (
        <div className="mx-table-wrap"><table className="mx-table">
          <thead>
            <tr><th>{t('ruleHits.memory')}</th><th>{t('ruleHits.location')}</th><th>{t('ruleHits.excerpt')}</th><th>{t('ruleHits.at')}</th><th /></tr>
          </thead>
          <tbody>
            {hits.map((h) => (
              <tr key={h.id}>
                <td><Link to={`/project?id=${h.memoryId}`}>{h.memoryTitle}</Link></td>
                <td><code>{h.file}:{h.line}</code></td>
                <td><code>{h.excerpt}</code></td>
                <td>{h.createdAt.slice(0, 16).replace('T', ' ')}</td>
                <td>
                  {h.falsePositive ? <span className="mx-muted">{t('ruleHits.fp')}</span> : h.falsePositiveSuggested ? (
                    <><span className="mx-muted">{t('ruleHits.fpSuggested')}</span>{' '}<button type="button" className="mx-btn mx-btn-sm" onClick={() => mark(h)}>{t('ruleHits.confirmFp')}</button></>
                  ) : <button type="button" className="mx-btn mx-btn-sm" onClick={() => mark(h)}>{t('ruleHits.markFp')}</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </>
  );
}
