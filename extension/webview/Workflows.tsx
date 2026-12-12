import React, { useEffect, useState } from 'react';
import { rpc, fmt } from './bridge';
import { draftDefaults, type ReviewedJob } from './agentJobDraft';
import { Plot } from './Plot';
export const workflowPages = ['Monitor', 'Validate', 'Submit', 'History'];
export function Workflows({
  page,
  agentJob,
  readOnlyMonitor,
}: {
  page: string;
  agentJob?: ReviewedJob;
  readOnlyMonitor?: boolean;
}) {
  const [data, setData] = useState<any>();
  const [revision, retry] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [proposal, setProposal] = useState<any>();
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState<any>();
  const [receipt, setReceipt] = useState<any>();
  const [check, setCheck] = useState('');
  const [options, setOptions] = useState({
    template: 'vasp_std',
    name: 'vasp',
    account: '',
    partition: '',
    nodes: 1,
    tasks: 4,
    memory: 8,
    hours: 1,
    modules: '',
    executable: '',
  });
  const [activity, setActivity] = useState('');
  const call = async (action: string, p: any = {}) => {
    setError('');
    setBusy(true);
    setActivity(
      (
        {
          modules: 'Checking available software modules…',
          previewJob: 'Checking inputs and preparing the Slurm script…',
          checkJob: 'Checking the executable and Slurm resources without submitting…',
          submitJob: 'Waiting for submission confirmation or the Slurm job ID…',
          validate: 'Checking saved input files…',
          propose: 'Preparing an INCAR preview…',
          applyProposal: 'Reviewing INCAR edits…',
          note: 'Saving your note…',
          snapshot: 'Recording saved inputs…',
          history: 'Reading calculation history…',
          historyEvent: 'Reading this history entry…',
        } as Record<string, string>
      )[action] || 'Reading calculation…',
    );
    try {
      return await rpc('workflow', { action, ...p });
    } catch (e) {
      setError((e as Error).message);
      throw e;
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (preview || check || receipt)
      document.querySelector('.job-preview')?.scrollIntoView({ block: 'nearest' });
  }, [preview, check, receipt]);
  useEffect(() => {
    let active = true,
      inflight = false;
    setData(undefined);
    setError('');
    setSelected([]);
    setProposal(undefined);
    setPreview(undefined);
    setReceipt(undefined);
    const load = async () => {
      if (inflight || (page === 'Monitor' && document.hidden)) return;
      inflight = true;
      try {
        const d =
          (page === 'Submit' && agentJob ? agentJob.templates : undefined) ??
          (await rpc('workflow', {
            ...(page === 'Monitor' && readOnlyMonitor ? { record: false } : {}),
            action:
              page === 'Monitor'
                ? 'monitor'
                : page === 'Validate'
                  ? 'validate'
                  : page === 'History'
                    ? 'history'
                    : 'jobTemplates',
          }));
        if (active) {
          setError('');
          setData(d);
          if (page === 'Submit' && d.defaults) {
            setOptions((o) => ({
              ...o,
              ...Object.fromEntries(
                Object.entries(agentJob ? draftDefaults(agentJob) : d.defaults).filter(([, v]) => v != null),
              ),
            }));
          }
        }
      } catch (e) {
        if (active) setError((e as Error).message);
      } finally {
        inflight = false;
      }
    };
    if (page === 'Monitor') document.addEventListener('visibilitychange', load);
    void load();
    const timer = page === 'Monitor' ? setInterval(load, 5000) : undefined;
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [page, revision, agentJob, readOnlyMonitor]);
  useEffect(() => {
    if (page !== 'History') return;
    const changed = (event: MessageEvent) => {
      if (event.data?.type === 'agentHistoryChanged') retry((v) => v + 1);
    };
    window.addEventListener('message', changed);
    return () => window.removeEventListener('message', changed);
  }, [page]);
  const refresh = () => {
    setProposal(undefined);
    setSelected([]);
    return call(page === 'Validate' ? 'validate' : 'history')
      .then(setData)
      .catch(() => {});
  };
  return (
    <div className="workflow">
      {error && (
        <div role="alert" className="notice error">
          <span>{error}</span>
          {!data && <button onClick={() => retry((v) => v + 1)}>Retry</button>}
        </div>
      )}
      {!data && !error && (
        <div role="status" className="loading">
          <span className="spinner" />
          Reading calculation…
        </div>
      )}
      {busy && (
        <div role="status" className="notice loading-inline">
          <span className="spinner" />
          {activity}
        </div>
      )}
      {page === 'Monitor' && data && (
        <>
          <div className="card monitor-summary">
            <div>
              <small>CALCULATION STATUS</small>
              {readOnlyMonitor && (
                <p className="hint">
                  Read-only view · Select Live monitor again to record results in Run history.
                </p>
              )}
              <h2 className={data.status === 'needs attention' ? 'attention' : ''}>
                {(
                  {
                    unknown: 'Status unconfirmed',
                    queued:
                      data.scheduler?.state === 'CONFIGURING' ? 'Preparing to start' : 'Waiting to start',
                    running: data.scheduler?.state === 'COMPLETING' ? 'Finishing' : 'Running',
                    finished: 'Finished',
                    'needs attention': 'Needs attention',
                  } as Record<string, string>
                )[data.status] || data.status}
              </h2>
              <p>
                {data.scheduler?.job_id && data.scheduler?.state
                  ? `Slurm job ${data.scheduler.job_id} · ${data.scheduler.state}`
                  : data.scheduler?.message}
              </p>
              {data.status === 'unknown' && (
                <p>
                  {data.recent_activity
                    ? 'Files changed recently. Slurm has not confirmed a running job.'
                    : 'No running job was confirmed and the final VASP timing summary is missing.'}
                </p>
              )}
            </div>
            <div>
              <small>LATEST FREE ENERGY · F (eV)</small>
              <h2>{fmt(data.energy?.at(-1)?.F, 6)}</h2>
            </div>
            <div>
              <small>LATEST MAXIMUM FORCE (eV/Å)</small>
              <h2>{fmt(data.forces?.at(-1)?.maximum, 5)}</h2>
            </div>
            <div>
              <small>IONIC CONVERGENCE</small>
              <h2>{data.ionic_converged ? 'Reached' : 'Not confirmed'}</h2>
            </div>
          </div>
          {data.notices.map((n: string, i: number) => (
            <p className="notice warning" key={i}>
              {n}
            </p>
          ))}
          {Object.entries(data.sources)
            .filter(([, s]: any) => s.exists && s.progress < 1)
            .map(([name, s]: any) => (
              <p key={name}>
                Reading {name}: {(s.progress * 100).toFixed(1)}% <progress max={1} value={s.progress} />
              </p>
            ))}
          {!data.energy.length && !data.forces.length && !data.electronic.length && (
            <p className="notice">
              Waiting for complete steps. Include OSZICAR for energies and electronic iterations, and OUTCAR
              for forces.
            </p>
          )}
          <div className="workflow-plots">
            {data.energy.length > 0 && (
              <Plot
                title="Ionic energy"
                traces={[
                  {
                    x: data.energy.map((r: any) => r.step),
                    y: data.energy.map((r: any) => r.F ?? null),
                    mode: 'lines+markers',
                    name: 'Free energy F',
                  },
                ]}
                layout={{
                  xaxis: { title: { text: 'Ionic step' } },
                  yaxis: { title: { text: 'Energy (eV)' } },
                }}
              />
            )}
            {data.forces.length > 0 && (
              <Plot
                title="Maximum force"
                traces={[
                  {
                    x: data.forces.map((r: any) => r.step),
                    y: data.forces.map((r: any) => r.maximum),
                    mode: 'lines+markers',
                    name: 'Max |F|',
                  },
                ]}
                layout={{ xaxis: { title: { text: 'Force block' } }, yaxis: { title: { text: 'eV/Å' } } }}
              />
            )}
            {data.electronic.length > 0 && (
              <Plot
                title="Electronic convergence"
                traces={[
                  {
                    x: data.electronic.map((_: any, i: number) => i + 1),
                    y: data.electronic.map((r: any) => Math.abs(r.delta) || null),
                    customdata: data.electronic.map((r: any) => [r.ionic_step, r.iteration]),
                    text: data.electronic.map(
                      (r: any) => `Ionic step ${r.ionic_step}, iteration ${r.iteration}`,
                    ),
                    mode: 'lines',
                    name: '|ΔE|',
                  },
                ]}
                layout={{
                  xaxis: { title: { text: 'Electronic iteration (recent history)' } },
                  yaxis: { title: { text: '|ΔE| (eV)' }, type: 'log' },
                }}
              />
            )}
          </div>
          <p className="hint">
            VASP completion and ionic convergence are separate checks. A static run or an MD run can finish
            without an ionic minimization criterion.
          </p>
        </>
      )}
      {page === 'Validate' && data && (
        <>
          <div className="actions">
            <b>
              {data.errors} {data.errors === 1 ? 'error' : 'errors'} · {data.warnings}{' '}
              {data.warnings === 1 ? 'warning' : 'warnings'}
            </b>
            <button disabled={busy} onClick={refresh}>
              Recheck saved inputs
            </button>
            <button
              className="primary"
              disabled={busy || !selected.length}
              onClick={() =>
                call('propose', { codes: selected })
                  .then(setProposal)
                  .catch(() => {})
              }
            >
              Preview selected fixes
            </button>
          </div>
          {!data.issues.length && (
            <p className="notice">
              No known input issues found. Verify convergence settings for your system.
            </p>
          )}
          {data.issues.map((i: any, j: number) => (
            <section className={'card validation-row ' + i.severity} key={i.code + j}>
              <div>
                <b className={i.severity === 'error' ? 'attention' : ''}>
                  {i.severity.toUpperCase()} · {i.code}
                </b>
                <p>{i.message}</p>
              </div>
              {Object.keys(i.edits).length > 0 && (
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={selected.includes(i.code)}
                    onChange={(e) => {
                      setProposal(undefined);
                      setSelected(
                        e.target.checked ? [...selected, i.code] : selected.filter((x) => x !== i.code),
                      );
                    }}
                  />
                  Propose{' '}
                  {Object.entries(i.edits)
                    .map(([k, v]) => `${k}=${v}`)
                    .join(', ')}
                </label>
              )}
            </section>
          ))}
          {proposal && (
            <section className="card">
              <h3>Review proposed INCAR changes</h3>
              <div className="diff-grid">
                <div>
                  <small>BEFORE</small>
                  <pre>{proposal.before}</pre>
                </div>
                <div>
                  <small>PROPOSED</small>
                  <pre>{proposal.after}</pre>
                </div>
              </div>
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  call('applyProposal', { codes: selected, hash: proposal.hash, after: proposal.after })
                    .then((applied) => {
                      if (applied) {
                        setProposal(undefined);
                        setSelected([]);
                      }
                    })
                    .catch(() => {})
                }
              >
                Apply edits to open INCAR
              </button>
              <p className="hint">Inspect or undo these changes in the editor. Save the file to keep them.</p>
            </section>
          )}
        </>
      )}
      {page === 'Submit' && data && (
        <div className="submission-grid">
          <section className="card">
            <h3>{data.profile || 'Slurm'} job resources</h3>
            <p className="hint">
              {data.remote ? 'Connected to ' + (data.hostName || 'the remote host') + '. ' : ''}
              These CPU templates use mpirun. Enter your Slurm account, partition and modules for this
              cluster.
            </p>
            {agentJob && (
              <p role="status" className="notice">
                <strong>Agent draft</strong> · Check CPU resources, account and executable before generating
                the preview. Nothing was submitted automatically.
              </p>
            )}
            {!data.remote && (
              <p className="notice">
                Preview only. Open the calculation folder on a Linux cluster using Remote SSH to check modules
                and submit to Slurm.
              </p>
            )}
            <fieldset disabled={busy} className="job-fields">
              <label className="field">
                Template
                <select
                  value={options.template}
                  onChange={(e) => {
                    setOptions({
                      ...options,
                      template: e.target.value,
                      executable: options.executable.replace(/vasp_(std|gam|ncl)$/, e.target.value),
                    });
                    setCheck('');
                    setPreview(undefined);
                  }}
                >
                  {data.templates.map((t: any) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
              {Object.entries(options)
                .filter(([k]) => k !== 'template')
                .map(([k, v]) => (
                  <label className={typeof v === 'number' ? 'field' : 'field full'} key={k}>
                    {
                      {
                        name: 'Job name',
                        account: 'Slurm account',
                        partition: 'Partition (queue)',
                        nodes: 'Nodes',
                        tasks: 'MPI tasks per node',
                        memory: 'Memory per node (GB)',
                        hours: 'Wall time limit (hours)',
                        modules: 'Software modules, separated by spaces',
                        executable: 'VASP executable path (optional)',
                      }[k]
                    }
                    <input
                      type={typeof v === 'number' ? 'number' : 'text'}
                      min={1}
                      value={typeof v === 'number' && v === 0 ? '' : v}
                      placeholder={
                        k === 'modules'
                          ? 'Use the module names from your cluster'
                          : k === 'executable'
                            ? 'Default from template · ' + options.template
                            : ''
                      }
                      onChange={(e) => {
                        setOptions({
                          ...options,
                          [k]: typeof v === 'number' ? Number(e.target.value) : e.target.value,
                        });
                        setPreview(undefined);
                        setCheck('');
                      }}
                    />
                  </label>
                ))}
            </fieldset>
            <button
              disabled={busy || !data.remote}
              onClick={() =>
                call('modules')
                  .then((r) => setCheck(r))
                  .catch(() => {})
              }
            >
              List available VASP modules
            </button>
            <button
              className="primary wide"
              disabled={busy}
              onClick={() =>
                call('previewJob', { options })
                  .then((r) => {
                    setPreview(r);
                    setCheck('');
                    setReceipt(undefined);
                  })
                  .catch(() => {})
              }
            >
              Generate job preview
            </button>
          </section>
          <section className="card job-preview">
            <h3>Submission preview</h3>
            {preview ? (
              <>
                <p>{preview.checks.join(' · ')}</p>
                <p>
                  {preview.validation.errors} input {preview.validation.errors === 1 ? 'error' : 'errors'} ·{' '}
                  {preview.validation.warnings} {preview.validation.warnings === 1 ? 'warning' : 'warnings'}
                </p>
                {preview.validation.issues.map((issue: any, i: number) => (
                  <details key={i} className="notice warning">
                    <summary>
                      {issue.severity} · {issue.code}
                    </summary>
                    {issue.message}
                  </details>
                ))}
                <pre>{preview.script}</pre>
                <p>{preview.note}</p>
                <button
                  disabled={busy || !data.remote}
                  onClick={() =>
                    call('checkJob', { id: preview.id })
                      .then(setCheck)
                      .catch(() => {})
                  }
                >
                  Test modules and Slurm without submitting
                </button>
                <button
                  className="primary"
                  disabled={busy || !data.remote || preview.validation.errors > 0}
                  onClick={() =>
                    call('submitJob', { id: preview.id })
                      .then((r) => {
                        if (!r.cancelled) {
                          setReceipt(r);
                          setPreview(undefined);
                        }
                      })
                      .catch(() => {})
                  }
                >
                  Submit reviewed job…
                </button>
              </>
            ) : (
              <>
                <p>
                  Choose your resources, then generate a preview to check inputs and review the Slurm script.
                </p>
                <div className="request-summary">
                  {[
                    ['Partition', options.partition || '—'],
                    ['Nodes', options.nodes],
                    ['MPI tasks', options.nodes * options.tasks],
                    ['Total memory', options.memory * options.nodes + ' GB'],
                    ['Time limit', options.hours + ' h'],
                    ['Executable', options.executable || options.template],
                  ].map(([label, v]) => (
                    <div key={label} className="stat">
                      <small>{label}</small>
                      <strong>{v}</strong>
                    </div>
                  ))}
                </div>
              </>
            )}
            {check && <pre>{check}</pre>}
            {receipt && (
              <p className="notice">
                Slurm accepted job <b>{receipt.job_id}</b>. View its script and input checksums in Run
                history.
              </p>
            )}
          </section>
        </div>
      )}
      {page === 'History' && data && (
        <>
          <section className="card">
            <h3>Research notes</h3>
            <textarea
              aria-label="Research note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Why did you change these settings? What should you compare next?"
            />
            <div className="actions">
              <button
                className="primary"
                disabled={busy || !note.trim()}
                onClick={() =>
                  call('note', { text: note })
                    .then(() => {
                      setNote('');
                      refresh();
                    })
                    .catch(() => {})
                }
              >
                Save note
              </button>
              <button
                disabled={busy}
                onClick={() =>
                  call('snapshot')
                    .then(refresh)
                    .catch(() => {})
                }
              >
                Record saved inputs
              </button>
              <button disabled={busy} onClick={refresh}>
                Refresh history
              </button>
            </div>
          </section>
          <p className="hint">
            Latest 300 events · stored in .physics-ide/history.sqlite3 in this calculation folder. POTCAR
            contents are never copied into history.
          </p>
          {!data.length && (
            <p>No history yet. Save a note or record the current input files to get started.</p>
          )}
          {data.map((event: any) => (
            <details className="card history-entry" key={event.id}>
              <summary>
                <b>
                  {event.kind === 'job'
                    ? `Job ${event.payload.job_id}`
                    : event.kind === 'inputs'
                      ? 'Input snapshot'
                      : event.kind === 'note'
                        ? 'Note'
                        : event.kind === 'input_edit'
                          ? 'Reviewed input edit'
                          : 'Calculation result'}
                </b>
                <time>{new Date(event.timestamp * 1000).toLocaleString()}</time>
                <span>
                  {event.payload.reason || event.payload.text?.slice(0, 100) || event.payload.status || ''}
                </span>
              </summary>
              {event.kind === 'note' ? (
                <p className="note-text">{event.payload.text}</p>
              ) : event.kind === 'inputs' ? (
                Object.entries(event.payload.files).map(([name, f]: any) => (
                  <details key={name}>
                    <summary>
                      {name} · SHA-256 {f.sha256.slice(0, 12)}
                    </summary>
                    <pre>{f.text || `Fingerprint only · ${f.bytes} bytes`}</pre>
                  </details>
                ))
              ) : (
                <pre>{JSON.stringify(event.payload, null, 2)}</pre>
              )}
              <button
                onClick={() =>
                  call('historyEvent', { id: event.id })
                    .then((full) =>
                      rpc('exportData', {
                        name: `history-event-${event.id}.json`,
                        content: JSON.stringify(full, null, 2),
                      }),
                    )
                    .catch((e) => setError(e.message))
                }
              >
                Export full event
              </button>
            </details>
          ))}
        </>
      )}
    </div>
  );
}
