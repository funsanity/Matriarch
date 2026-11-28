import { useT } from '../i18n';

const MARKER = /^\s*(?:[①-⑳❶-❿]|\d+\s*[.、)）]|[-*•·])\s*/;

/** 把试错过程拆成节点：以 ①②③、1. / 1、、- / * / • 开头的行开启新节点，其余行并入上一节点。 */
export function parseAttempts(text: string): string[] {
  const nodes: string[] = [];
  let sawMarker = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (MARKER.test(raw)) {
      sawMarker = true;
      nodes.push(raw.replace(MARKER, '').trim());
    } else if (nodes.length && sawMarker) nodes[nodes.length - 1] = `${nodes[nodes.length - 1]} ${line}`;
    else if (nodes.length) nodes[nodes.length - 1] = `${nodes[nodes.length - 1]}\n${line}`;
    else nodes.push(line);
  }
  return nodes;
}

/** 试错过程时间线：前面的节点是走不通的路，最后一个节点标为"定位原因"。 */
export function AttemptsTimeline({ text }: { text: string }) {
  const t = useT();
  const nodes = parseAttempts(text);
  if (nodes.length === 0) return <p className="mx-muted">{t('attempts.empty')}</p>;
  return (
    <ol className="mx-timeline">
      {nodes.map((n, i) => {
        const last = i === nodes.length - 1;
        return (
          <li key={i} className={`mx-timeline-node${last ? ' is-root' : ''}`}>
            <span className="mx-timeline-dot" aria-hidden="true">{last ? '✓' : i + 1}</span>
            <div className="mx-timeline-body">
              <span className={`mx-badge mx-tone-${last ? 'success' : 'neutral'}`}>{last ? t('attempts.rootCause') : t('attempts.dead')}</span>
              <p>{n}</p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
