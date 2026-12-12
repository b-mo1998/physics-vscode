import React, { useEffect, useRef, useState, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { rpc, host } from './bridge';
import { Plot } from './Plot';
import { Folder, Run, Mode, summaryCSV, titleFor, metrics, overlay, value } from './comparison';
import './style.css';
import './compare.css';

function Compare() {
  const [runs, set] = useState<Run[]>([]);
  const jobs = useRef(new Map<string, symbol>());
  const [mode, setMode] = useState<Mode>('Bands');
  const [relative, setRelative] = useState(true);
  const [error, report] = useState('');
  const [choosing, choose] = useState(false);
  const queue = useRef<Folder[]>([]);
  const anyBusy = runs.some((r) => r.loading);
  function setFolder(folder: Folder) {
    const token = Symbol();
    const { key } = folder;
    jobs.current.set(key, token);
    const active = () => jobs.current.get(key) === token;
    const update = (patch: Partial<Run>) => {
      if (active()) set((old) => old.map((r) => (r.key === key ? { ...r, ...patch } : r)));
    };
    update({ loading: true, error: undefined, data: undefined, progress: undefined });
    async function poll() {
      try {
        if (!active()) return;
        const result = await rpc('compare', { key });
        if (result.loading) {
          update({ progress: result.progress });
          if (active()) setTimeout(poll, 250);
        } else update({ data: result, loading: false });
      } catch (e) {
        update({ error: (e as Error).message, loading: false });
      }
    }
    void poll();
  }
  function add(items: Folder[]) {
    report('');
    for (const f of items) {
      if (queue.current.some((r) => r.key === f.key)) continue;
      if (queue.current.length >= 6) {
        report('Compare up to six calculations at once. Remove a folder to add another.');
        break;
      }
      queue.current.push(f);
      set((old) => [...old, f]);
      setFolder(f);
    }
  }
  function remove(key: string) {
    jobs.current.delete(key);
    queue.current = queue.current.filter((r) => r.key !== key);
    set((old) => old.filter((r) => r.key !== key));
  }
  async function select() {
    choose(true);
    try {
      add(await rpc('choose'));
    } catch (e) {
      report(String(e));
    } finally {
      choose(false);
    }
  }
  useEffect(() => {
    const receive = (e: MessageEvent) => {
      if (e.data.type === 'folders') add(e.data.folders);
    };
    window.addEventListener('message', receive);
    rpc('ready')
      .then(({ folders, figurePresets }) => {
        host.setState({ ...host.getState(), figurePresets });
        add(folders);
      })
      .catch((e) => report(String(e)));
    return () => window.removeEventListener('message', receive);
  }, []);
  const invoke = (method: string, p: any = {}) => void rpc(method, p).catch((e) => report(String(e)));
  const stop = () => {
    jobs.current.clear();
    set((old) => old.map((r) => (r.loading ? { ...r, loading: false, error: 'Reading stopped.' } : r)));
    invoke('cancel');
  };
  const loaded = runs.filter((r) => r.data);
  const { traces, layout, warnings } = useMemo(() => overlay(runs, mode, relative), [runs, mode, relative]);
  const distinct = new Set(loaded.map((r) => r.data!.formula).filter(Boolean)).size > 1;
  const addButton = (
    <button className="primary" onClick={select} disabled={choosing || runs.length >= 6}>
      {choosing ? 'Choosing…' : '+ Add folders…'}
    </button>
  );
  return (
    <main className="comparison">
      <div className="compare-head">
        <div>
          <h1>Compare calculations</h1>
          <p>Results from saved files · {runs.length} of 6 folders</p>
        </div>
        <div className="actions">
          {!!runs.length &&
            (anyBusy ? (
              <button onClick={stop}>Stop reading</button>
            ) : (
              <button onClick={() => runs.forEach(setFolder)}>Refresh</button>
            ))}
          {!!runs.length && addButton}
        </div>
      </div>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {!runs.length ? (
        <section className="empty-state">
          <h2>Choose calculations to compare</h2>
          <p>
            Select folders together or add them one at a time. Each folder should contain the inputs or outputs
            for one run.
          </p>
          {addButton}
        </section>
      ) : (
        <>
          <section className="compare-list">
            {runs.map((r, i) => (
              <article key={r.key}>
                <div className="compare-head">
                  <button className="run-link" onClick={() => invoke('open', { key: r.key })} title={r.path}>
                    {titleFor(r, i)}
                  </button>
                  <button className="remove-run" aria-label={'Remove ' + r.path} onClick={() => remove(r.key)}>
                    ×
                  </button>
                </div>
                <small>{r.path}</small>
                {r.data && r.data.directory !== r.path && <small>Reading {r.data.directory}</small>}
                {r.loading && (
                  <p role="status">Reading… {r.progress != null ? Math.round(100 * r.progress) + '%' : ''}</p>
                )}
                {r.error && (
                  <p role="alert">
                    {r.error} <button onClick={() => setFolder(r)}>Retry</button>
                  </p>
                )}
                {!!r.data?.notices.length && (
                  <details>
                    <summary>{r.data.notices.length} data notes</summary>
                    {r.data.notices.map((s, k) => (
                      <p key={k}>{s}</p>
                    ))}
                  </details>
                )}
              </article>
            ))}
          </section>
          {loaded.length > 0 && (
            <>
              <section className="comparison-table">
                <div className="compare-head">
                  <h2>Results</h2>
                  <button
                    disabled={anyBusy}
                    onClick={() =>
                      invoke('exportData', {
                        name: 'calculation-comparison.csv',
                        content: summaryCSV(runs),
                        key: runs[0].key,
                      })
                    }
                  >
                    Export table · CSV
                  </button>
                </div>
                <div className="compare-scroll" tabIndex={0} role="region" aria-label="Comparison table">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Property</th>
                        {runs.map((r, i) => (
                          <th scope="col" title={r.path} key={r.key}>
                            {titleFor(r, i)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {metrics.map(([key, name, hint]) => (
                        <tr key={key}>
                          <th scope="row" title={hint}>
                            {name}
                          </th>
                          {runs.map((r) => {
                            const v = value(r.data, key);
                            const src =
                              key === 'energy'
                                ? r.data?.energy_source
                                : key === 'fermi'
                                  ? r.data?.fermi_source
                                  : undefined;
                            return (
                              <td key={r.key} title={String(v)}>
                                {typeof v === 'number'
                                  ? v.toLocaleString('en-US', { maximumFractionDigits: 6 })
                                  : v || '—'}
                                {src && <small>{src}</small>}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p>
                  — Unavailable or unconfirmed. Gaps describe sampled k-points only.{' '}
                  {distinct ? 'Different compositions detected. ' : ''}Compare total energies only for matching
                  compositions and compatible settings.
                </p>
              </section>
              <div className="compare-head">
                <div className="actions">
                  {(['Bands', 'DOS', 'Convergence'] as Mode[]).map((m) => (
                    <button
                      key={m}
                      className={m === mode ? 'primary' : ''}
                      aria-pressed={m === mode}
                      onClick={() => setMode(m)}
                    >
                      {m}
                    </button>
                  ))}
                </div>
                {mode !== 'Convergence' && (
                  <label>
                    Energy reference{' '}
                    <select
                      value={relative ? 'fermi' : 'raw'}
                      onChange={(e) => setRelative(e.target.value === 'fermi')}
                    >
                      <option value="fermi">Each run’s Fermi level</option>
                      <option value="raw">File energies</option>
                    </select>
                  </label>
                )}
              </div>
              {warnings.map((w) => (
                <p key={w} className="compare-warning">
                  {w}
                </p>
              ))}
              {mode === 'DOS' && <p>Spin-down is mirrored below zero for spin-polarized data.</p>}
              {mode !== 'Convergence' && !relative && (
                <p>Unshifted energies can have different reference potentials.</p>
              )}
              {traces.length > 0 && (
                <Plot
                  title={
                    mode === 'Bands'
                      ? 'Band dispersion'
                      : mode === 'DOS'
                        ? 'Density of states'
                        : 'Ionic convergence'
                  }
                  traces={traces}
                  layout={layout}
                />
              )}
            </>
          )}
        </>
      )}
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<Compare />);
