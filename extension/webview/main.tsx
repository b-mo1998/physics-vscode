import { Workflows, workflowPages } from './Workflows';
import { ProjectionControls } from './ProjectionControls';
import React, { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { rpc, host, fmt } from './bridge';
import { Viewer, type ViewerHandle } from './Viewer';
import { readDraft, draftDefaults, type ReviewedJob } from './agentJobDraft';
import { useViewTool, type ViewContext } from './agentView';
import { Plot } from './Plot';
import './style.css';
const pages = ['Structure', 'Editor', 'Bands', 'Charge', 'MD', 'NEB', 'Phonons', 'Inputs'];
const navigation: Record<string, string> = {
  Editor: 'Atom editor',
  Bands: 'Bands & DOS',
  MD: 'Dynamics',
  NEB: 'NEB path',
  Inputs: 'Files',
  Monitor: 'Live monitor',
  Validate: 'Validate inputs',
  Submit: 'Preview job',
  History: 'Run history',
};
const descriptions: Record<string, string> = {
  Structure: 'Explore the unit cell, bonds and symmetry in 3D.',
  Editor: 'Move or change atoms, then review your edits before saving.',
  Bands: 'Explore energy bands and the density of states (DOS).',
  Charge: 'Inspect isosurfaces, slices and planar averages of the selected field.',
  MD: 'Play a molecular dynamics (MD) trajectory and inspect its thermodynamic data.',
  NEB: 'Inspect the nudged elastic band (NEB) images and reaction barrier.',
  Phonons: 'Select a point on the dispersion plot to inspect a vibrational mode.',
  Inputs: 'Open an input or output file in the text editor.',
  Monitor: 'Updates every 5 seconds while visible. Plots show the latest 4,000 points.',
  Validate: 'Check saved inputs and review any suggested edits before applying them.',
  Submit: 'Review the Slurm script, resources and inputs. Submission requires a separate confirmation.',
  History: 'Input snapshots, job receipts, measured results and notes for this calculation.',
};
const requirements: Record<string, string> = {
  Structure: 'Open a folder with POSCAR, CONTCAR or a readable volumetric file such as CHGCAR.',
  Editor: 'Open POSCAR, CONTCAR or a .vasp structure from the Physics sidebar.',
  Bands: 'Use EIGENVAL for bands or DOSCAR for the density of states. Include KPOINTS for path labels.',
  Charge: 'Choose a folder containing CHGCAR, CHG, ELFCAR or LOCPOT.',
  MD: 'Choose a trajectory folder containing XDATCAR. INCAR and OSZICAR add time and energy information.',
  NEB: 'Choose the parent folder of numbered images (00, 01, 02, …). Include POSCAR or CONTCAR in each image and OUTCAR for energies.',
  Phonons: 'Open the folder containing Phonopy band.yaml. Include eigenvectors for animation.',
};
function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <details open className="card fold">
      <summary>{title}</summary>
      {children}
    </details>
  );
}
function Stat({ label, value, source }: { label: string; value: any; source?: string }) {
  return (
    <div className="stat" title={source ? `Source: ${source}` : undefined}>
      <small>{label}</small>
      <strong>{value ?? '—'}</strong>
      {source && <em>{source}</em>}
    </div>
  );
}
function Toggle({
  label,
  value,
  onChange,
}: {
  label: string;
  value: boolean;
  onChange: (b: boolean) => void;
}) {
  return (
    <label className="toggle">
      <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}
function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  step = 0.1,
}: {
  label: string;
  value: number;
  onChange: (n: number) => void;
  min?: number;
  max?: number;
  step?: number;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => {
    setDraft(String(value));
  }, [value]);
  function valid(v: string) {
    const n = Number(v);
    return (
      v.trim() !== '' &&
      Number.isFinite(n) &&
      !(step === 1 && !Number.isInteger(n)) &&
      (min === undefined || n >= min) &&
      (max === undefined || n <= max)
    );
  }
  return (
    <label className="number-field">
      <span>{label}</span>
      <input
        type="number"
        value={draft}
        min={min}
        max={max}
        step={step}
        aria-invalid={!valid(draft)}
        onBlur={() => {
          if (!valid(draft)) setDraft(String(value));
        }}
        onChange={(e) => {
          const v = e.target.value;
          setDraft(v);
          if (valid(v)) onChange(Number(v));
        }}
      />
    </label>
  );
}
function App() {
  const [streamProgress, setStreamProgress] = useState<any>();
  const [reload, setReload] = useState(0),
    [stopped, setStopped] = useState(false);
  const [agentJob, setAgentJob] = useState<ReviewedJob>();
  const [agentSharing, setAgentSharing] = useState(false);
  const sharing = useRef(false),
    shareRevision = useRef(0);
  const viewerRef = useRef<ViewerHandle | null>(null);
  const viewContext = useRef<() => ViewContext>(() => {
    throw Error('Calculation is loading.');
  });
  const [controls, setControls] = useState(true),
    [inspector, setInspector] = useState(true);
  const [canCheckConnection, setCanCheckConnection] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [slow, setSlow] = useState(false);
  const stopRef = useRef<() => void>(() => {}),
    navRef = useRef<(p: string) => void>(() => {});
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const outside = (e: Event) => {
      if (menu.current && !menu.current.contains(e.target as Node)) menu.current.open = false;
    };
    const key = (e: KeyboardEvent) => {
      if (menu.current && e.key === 'Escape') menu.current.open = false;
    };
    document.addEventListener('click', outside);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('click', outside);
      document.removeEventListener('keydown', key);
    };
  }, []);
  const [init, setInit] = useState<any>();
  const [info, setInfo] = useState<any>();
  const [page, setPage] = useState('Structure');
  const [data, setData] = useState<any>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [changed, setChanged] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [params, setParams] = useState<any>({});
  const [playing, setPlaying] = useState(false);
  const [cell, setCell] = useState(true);
  const [bonds, setBonds] = useState(true);
  const [ghosts, setGhosts] = useState(true);
  const [style, setStyle] = useState('ball');
  const [energyMin, setEnergyMin] = useState(-10);
  const [energyMax, setEnergyMax] = useState(10);
  const [reference, setReference] = useState('fermi');
  const [opacity, setOpacity] = useState(0.55);
  const [sourceIndex, setSourceIndex] = useState(0);
  const [axis, setAxis] = useState(2);
  const [fraction, setFraction] = useState(0.5);
  const [iso, setIso] = useState<number | undefined>();
  const [showSurface, setShowSurface] = useState(true);
  const [phase, setPhase] = useState(0);
  const [repeats, setRepeats] = useState([1, 1, 1]);
  const [coords, setCoords] = useState([0, 0, 0]);
  const [symbol, setSymbol] = useState('Si');
  const [cartesian, setCartesian] = useState(false);
  const [search, setSearch] = useState('');
  useEffect(() => {
    if (!busy) {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), 800);
    return () => clearTimeout(timer);
  }, [busy]);
  const act = useCallback(async (method: string, args: any = {}) => {
    try {
      setError('');
      return await rpc(method, args);
    } catch (e) {
      setError((e as Error).message);
      throw e;
    }
  }, []);
  useEffect(() => {
    rpc('ready')
      .then((d) => {
        setInit(d);
        if (!shareRevision.current) {
          sharing.current = d.agentSharing === true && !d.customEditor;
          setAgentSharing(sharing.current);
        }
        setInfo(d.info);
        setPage(d.page);
        const saved = d.state;
        if (saved) {
          host.setState({ ...host.getState(), ...saved });
          setParams(saved.params || {});
          setEnergyMin(saved.energyMin ?? -10);
          setEnergyMax(saved.energyMax ?? 10);
          setReference(saved.reference || 'fermi');
          setCell(saved.cell ?? true);
          setBonds(saved.bonds ?? true);
          setGhosts(saved.ghosts ?? true);
          setStyle(saved.style || 'ball');
          setOpacity(saved.opacity ?? 0.55);
          setAxis(saved.axis ?? 2);
          setFraction(saved.fraction ?? 0.5);
          setSourceIndex(saved.sourceIndex ?? 0);
          setRepeats(saved.repeats || [1, 1, 1]);
          setCartesian(saved.cartesian ?? false);
        }
        setBusy(!!d.customEditor || !['Inputs', 'Editor', ...workflowPages].includes(d.page));
      })
      .catch((e) => {
        setError(e.message);
        setBusy(false);
        if (document.body.dataset.hpc === 'true')
          void rpc('hasClusterManager')
            .then(setCanCheckConnection)
            .catch(() => {});
      });
    const receive = (e: MessageEvent) => {
      const m = e.data;
      if (m?.type === 'agentSharing') {
        shareRevision.current++;
        sharing.current = m.enabled === true;
        setAgentSharing(sharing.current);
      }
      if ((m?.type === 'agentRequest' || m?.type === 'agentJobDraft') && typeof m.id === 'string') {
        const revision = shareRevision.current;
        const respond = (body: object) =>
          host.postMessage({ method: 'agentResponse', requestId: m.id, ...body });
        const answer = async () => {
          if (!sharing.current) throw Error('Share this calculation using Agent tools first.');
          if (m.type === 'agentJobDraft') {
            const before = viewContext.current();
            const options = readDraft(m.options, before);
            const templates = await rpc('workflow', { action: 'jobTemplates' });
            const current = viewContext.current();
            if (revision !== shareRevision.current || !sharing.current || current.page !== before.page)
              throw Error('The shared view changed while loading job settings.');
            readDraft(options, current);
            const job = { options, templates };
            draftDefaults(job);
            current.navigate('Submit');
            setAgentJob(job);
            respond({ result: { accepted: true } });
            return;
          }
          const result = await useViewTool(m.method, m.params ?? {}, viewContext.current());
          if (!sharing.current || revision !== shareRevision.current)
            throw Error('Sharing changed during this request.');
          respond({ result });
        };
        void answer().catch((e: Error) => respond({ error: e.message }));
        return;
      }
      if (m.type === 'navigate') {
        navRef.current(m.page);
      }
      if (m.type === 'document') {
        setData(m.data);
        setDirty(m.dirty);
        setBusy(false);
        setSelected([]);
        setError('');
      }
      if (m.type === 'documentError') {
        setData(undefined);
        setError(m.error);
        setBusy(false);
      }
      if (m.type === 'saved') setDirty(false);
      if (m.type === 'changed') setChanged(true);
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, []);
  useEffect(() => {
    if (!init) return;
    setSelected([]);
    setError('');
    setStreamProgress(undefined);
    setStopped(false);
    if (init.customEditor && page === 'Editor') return;
    if (['Inputs', 'Editor', ...workflowPages].includes(page)) {
      setData(undefined);
      setBusy(false);
      return;
    }
    let current = true,
      timer: number | undefined;
    const cleanup = () => {
      current = false;
      window.clearTimeout(timer);
    };
    stopRef.current = () => {
      cleanup();
      setPlaying(false);
      setStopped(true);
      setBusy(false);
      setStreamProgress(undefined);
      void rpc('cancel').catch((e) => setError(e.message));
    };
    setBusy(true);
    const available = info.capabilities?.available || [];
    const dosOnly = page === 'Bands' && !available.includes('bands') && available.includes('dos');
    const load = () =>
      rpc('load', { ...params, page: dosOnly ? 'dos' : page.toLowerCase() })
        .then((d) => {
          if (!current) return;
          if (d.loading) {
            setStreamProgress(d);
            timer = window.setTimeout(load, 300);
            return;
          }
          setData(
            dosOnly
              ? {
                  dos: d,
                  energies: [],
                  fermi: d.e_fermi == null ? null : { value: d.e_fermi, provenance: { source: 'DOSCAR' } },
                  onlyDos: true,
                }
              : d,
          );
          setStreamProgress(undefined);
          setBusy(false);
          if (page === 'Charge') setIso(d.isovalue);
          if (d.indexing) {
            setStreamProgress({ progress: d.progress, message: 'Indexing trajectory frames…' });
            timer = window.setTimeout(load, 1000);
          }
        })
        .catch((e) => {
          if (current) {
            setError(e.message);
            setData(undefined);
            setStreamProgress(undefined);
            setBusy(false);
            setPlaying(false);
          }
        });
    void load();
    return cleanup;
  }, [init, page, params, reload]);
  useEffect(() => {
    if (!playing || busy || stopped || !data) return;
    if (page === 'Phonons') {
      const timer = setInterval(() => setPhase((p) => (p + 1) % 32), 60);
      return () => clearInterval(timer);
    }
    if (page === 'MD' || page === 'NEB') {
      const timer = setTimeout(
        () =>
          setParams((p: any) => ({
            ...p,
            frame: ((data.frame || 0) + 1) % (data.n_frames || data.n_images),
          })),
        150,
      );
      return () => clearTimeout(timer);
    }
  }, [playing, busy, stopped, data, page]);
  useEffect(() => {
    if (!init) return;
    const state = {
      uri: init.uri,
      page,
      params,
      energyMin,
      energyMax,
      reference,
      cell,
      bonds,
      ghosts,
      style,
      opacity,
      axis,
      fraction,
      sourceIndex,
      repeats,
      cartesian,
    };
    const merged = { ...host.getState(), ...state };
    host.setState(merged);
    const timer = setTimeout(() => void rpc('persist', host.getState()).catch(() => {}), 250);
    return () => clearTimeout(timer);
  }, [
    init,
    page,
    params,
    energyMin,
    energyMax,
    reference,
    cell,
    bonds,
    ghosts,
    style,
    opacity,
    axis,
    fraction,
    sourceIndex,
    repeats,
    cartesian,
  ]);
  const navigate = (p: string, fromAgent = false) => {
    if (!fromAgent && p === page && p === 'Monitor' && params.readOnlyMonitor) setParams({});
    if (![...pages, ...workflowPages].includes(p) || p === page) return;
    if (init?.customEditor) {
      void act('newTab', { page: p }).catch(() => {});
      return;
    }
    setAgentJob(undefined);
    setPlaying(false);
    setData(undefined);
    setBusy(!['Inputs', 'Editor', ...workflowPages].includes(p));
    setParams(fromAgent && p === 'Monitor' ? { readOnlyMonitor: true } : {});
    setSearch('');
    setPage(p);
    setSourceIndex(0);
    setAxis(2);
    setFraction(0.5);
    setIso(undefined);
    setRepeats([1, 1, 1]);
    setPhase(0);
    window.scrollTo(0, 0);
  };
  navRef.current = navigate;
  useEffect(() => {
    document.querySelector('nav .active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [page]);
  const refresh = async () => {
    setRefreshing(true);
    setPlaying(false);
    try {
      const next = await act('refresh');
      setAgentJob(undefined);
      setInfo(next);
      setChanged(false);
      setReload((i) => i + 1);
    } catch {
    } finally {
      setRefreshing(false);
    }
  };
  const select = (i: number, multi: boolean) => {
    setSelected((prev) => (multi ? (prev.includes(i) ? prev.filter((x) => x !== i) : [...prev, i]) : [i]));
  };
  const s = page === 'Structure' || page === 'Editor' ? data : data?.structure;
  useEffect(() => {
    if (s && selected.length && s.species[selected[0]]) {
      const index = selected[0];
      setCoords((cartesian ? s.cart_coords : s.frac_coords)[index]);
      setSymbol(s.species[index]);
    }
  }, [selected, cartesian, s]);
  const edit = async (operation: string, extra: any = {}) => {
    if (document.querySelector('.editor-grid input[aria-invalid=true]')) {
      setError('Please enter valid numeric values.');
      return;
    }
    setBusy(true);
    try {
      await act('edit', { operation, indices: selected, coords, symbol, cartesian, ...extra });
    } catch {
    } finally {
      setBusy(false);
    }
  };
  viewContext.current = () => {
    if (!init || init.customEditor) throw Error('Use a calculation tab for agent tools.');
    return {
      page,
      busy: busy || refreshing,
      changed,
      stopped,
      playing,
      data,
      params,
      selected,
      warnings: (info?.issues?.length || 0) + (data?.issues?.length || 0) + Number(!!error),
      settings: { energyMin, energyMax, reference, cell, bonds, ghosts, style, opacity, showSurface },
      viewer: viewerRef.current,
      navigate: (next) => navigate(next, true),
      apply(changes, next) {
        if (changes.energyMin !== undefined) setEnergyMin(changes.energyMin);
        if (changes.energyMax !== undefined) setEnergyMax(changes.energyMax);
        if (changes.reference !== undefined) setReference(changes.reference);
        if (changes.cell !== undefined) setCell(changes.cell);
        if (changes.bonds !== undefined) setBonds(changes.bonds);
        if (changes.ghosts !== undefined) setGhosts(changes.ghosts);
        if (changes.style !== undefined) setStyle(changes.style);
        if (changes.opacity !== undefined) setOpacity(changes.opacity);
        if (changes.showSurface !== undefined) setShowSurface(changes.showSurface);
        if (next) {
          setPlaying(false);
          setPhase(0);
          if (page === 'Charge') {
            setSourceIndex(params.source_index ?? 0);
            setAxis(next.axis as number);
            setFraction(next.fraction as number);
          }
          setParams(next);
        }
      },
    };
  };
  const hasControls =
    ['Structure', 'Bands', 'Charge', 'MD', 'NEB', 'Phonons'].includes(page) ||
    (page === 'Editor' && init?.customEditor);
  const hasInspector = hasControls && !['Bands', 'Phonons'].includes(page);
  const toolbar = (
    <div className="actions">
      {hasControls && data && (
        <button
          aria-pressed={controls}
          title="Toggle visualization controls"
          onClick={() => {
            setControls(!controls);
            if (!controls && window.innerWidth <= 720)
              requestAnimationFrame(() =>
                document
                  .querySelector('.workspace-grid>aside:first-child')
                  ?.scrollIntoView({ block: 'start' }),
              );
          }}
        >
          Controls
        </button>
      )}
      {hasInspector && data && (
        <button
          aria-pressed={inspector}
          title="Toggle properties and plots"
          onClick={() => {
            setInspector(!inspector);
            if (!inspector && window.innerWidth <= 1100)
              requestAnimationFrame(() =>
                document
                  .querySelector('.workspace-grid>aside:last-child')
                  ?.scrollIntoView({ block: 'start' }),
              );
          }}
        >
          Inspector
        </button>
      )}
      <button onClick={refresh} disabled={refreshing || !init || busy} title="Reread saved scientific files">
        {refreshing ? 'Refreshing…' : '↻ Refresh'}
      </button>
      <details ref={menu} className="more-menu">
        <summary aria-label="More calculation actions" title="More actions">
          •••
        </summary>
        <div
          onClick={() => {
            if (menu.current) menu.current.open = false;
          }}
        >
          <button onClick={() => act('openFolder').catch(() => {})}>Open folder…</button>
          <button onClick={() => act('newTab', { page }).catch(() => {})}>New tab</button>
          <button onClick={() => act('pin').catch(() => {})}>Pin calculation folder</button>
          {init?.hpcAvailable && (
            <button onClick={() => act('connection').catch(() => {})}>Cluster dashboard</button>
          )}
          {data && (
            <button
              onClick={() =>
                act('exportData', {
                  name: page.toLowerCase() + '-data.json',
                  content: JSON.stringify(data, null, 2),
                }).catch(() => {})
              }
            >
              Export data as JSON…
            </button>
          )}
        </div>
      </details>
    </div>
  );
  function structureControls() {
    return (
      <>
        <Card title="Appearance">
          <label className="field">
            Representation
            <select value={style} onChange={(e) => setStyle(e.target.value)}>
              <option value="ball">Ball & stick</option>
              <option value="space">Space filling</option>
            </select>
          </label>
          <Toggle label="Unit cell" value={cell} onChange={setCell} />
          <Toggle label="Bonds" value={bonds} onChange={setBonds} />
          <Toggle label="Periodic images" value={ghosts} onChange={setGhosts} />
          <p className="hint">Bonds inferred from covalent radii. Faded atoms are periodic images.</p>
        </Card>
        {page === 'Structure' && (
          <Card title="Supercell">
            <div className="triple">
              {repeats.map((n, i) => (
                <NumberField
                  key={i}
                  label={['a', 'b', 'c'][i]}
                  value={n}
                  min={1}
                  max={8}
                  step={1}
                  onChange={(v) => setRepeats(repeats.map((x, j) => (i === j ? v : x)))}
                />
              ))}
            </div>
            <button className="wide" onClick={() => setParams({ repeats })}>
              Repeat cell in viewer
            </button>
          </Card>
        )}
        <Card title="Selection">
          <p>
            {selected.length
              ? `${selected.length} atom${selected.length > 1 ? 's' : ''} selected`
              : 'Click an atom to inspect it.'}
          </p>
          {selected.length > 0 && s?.frac_coords[selected[0]] && (
            <>
              <Stat label="Element / index" value={`${s.species[selected[0]]} · ${selected[0] + 1}`} />
              <Stat
                label="Fractional coordinates"
                value={s.frac_coords[selected[0]].map((n: number) => fmt(n, 5)).join(', ')}
              />
              <button onClick={() => setSelected([])}>Clear selection</button>
            </>
          )}
          <p className="hint">Shift-click to select multiple atoms.</p>
        </Card>
      </>
    );
  }
  function metadata() {
    return s ? (
      <>
        <Card title="Structure information">
          <div className="stat-grid">
            <Stat label="Composition" value={s.full_formula} />
            <Stat label="Atoms" value={s.n_atoms} />
            <Stat
              label="Space group"
              value={s.space_group_symbol ? `${s.space_group_symbol} (${s.space_group_number})` : '—'}
            />
            <Stat label="Crystal system" value={s.crystal_system} />
            <Stat label="Cell volume" value={`${fmt(s.volume)} Å³`} />
          </div>
          <hr />
          <h4>Lattice parameters</h4>
          {s.parameters.map((v: number, i: number) => (
            <div className="kv" key={i}>
              <span>{['a', 'b', 'c'][i]}</span>
              <strong>{fmt(v, 5)} Å</strong>
            </div>
          ))}
          <h4>Lattice angles</h4>
          {s.angles.map((v: number, i: number) => (
            <div className="kv" key={i}>
              <span>{['α', 'β', 'γ'][i]}</span>
              <strong>{fmt(v, 3)}°</strong>
            </div>
          ))}
        </Card>
        <Card title="Structure source">
          <p>{s.source || 'Structure'} · Å / fractional coordinates</p>
          <p className="hint">
            Symmetry is calculated from the current structure. Scientific values originate in the VASP
            Analyzer core.
          </p>
        </Card>
      </>
    ) : null;
  }
  function viewer() {
    return s ? (
      <Viewer
        viewerRef={viewerRef}
        data={s}
        selected={selected}
        onSelect={select}
        cell={cell}
        bonds={bonds}
        ghosts={ghosts && page !== 'Phonons'}
        style={style}
        surface={page === 'Charge' && showSurface ? data?.mesh : undefined}
        opacity={opacity}
        positions={page === 'Phonons' ? data?.frames?.[phase] : undefined}
        onError={setError}
      />
    ) : (
      <div className="empty">No structure is available for this dataset.</div>
    );
  }
  function editorControls() {
    return (
      <>
        <Card title="Atomic edits">
          <p className="hint">
            {selected.length ? `${selected.length} selected` : 'Select atoms in the viewer or table.'}
          </p>
          <div className="segmented">
            <button className={!cartesian ? 'active' : ''} onClick={() => setCartesian(false)}>
              Fractional
            </button>
            <button className={cartesian ? 'active' : ''} onClick={() => setCartesian(true)}>
              Cartesian
            </button>
          </div>
          <label className="field">
            Element
            <input value={symbol} onChange={(e) => setSymbol(e.target.value)} />
          </label>
          <div className="triple">
            {coords.map((n, i) => (
              <NumberField
                label={['x', 'y', 'z'][i]}
                key={i}
                value={n}
                onChange={(v) => setCoords(coords.map((x, j) => (i === j ? v : x)))}
                step={0.01}
              />
            ))}
          </div>
          <button
            className="primary wide"
            disabled={selected.length !== 1 || busy}
            title="Set the position of one selected atom"
            onClick={() => edit('move')}
          >
            Set coordinates
          </button>
          <div className="button-grid">
            <button disabled={!selected.length || busy} onClick={() => edit('species')}>
              Set element
            </button>
            <button
              disabled={!selected.length || selected.length === s?.n_atoms || busy}
              onClick={() => edit('delete')}
            >
              Delete
            </button>
            <button disabled={!selected.length || busy} onClick={() => edit('fix')}>
              Fix position
            </button>
            <button disabled={!selected.length || busy} onClick={() => edit('free')}>
              Release position
            </button>
            <button
              disabled={!selected.length || busy}
              title="Copy the selected atoms and add 0.05 to each fractional coordinate"
              onClick={() => edit('duplicate', { coords: [0.05, 0.05, 0.05], cartesian: false })}
            >
              Duplicate atom
            </button>
            <button disabled={busy || !symbol.trim()} onClick={() => edit('add')}>
              Insert atom
            </button>
          </div>
        </Card>
        <Card title="Structure operations">
          <div className="button-grid">
            <button disabled={busy} onClick={() => edit('wrap')}>
              Wrap to cell
            </button>
            <button disabled={busy} onClick={() => edit('center')}>
              Center
            </button>
            <button disabled={busy} onClick={() => edit('sort')}>
              Sort elements
            </button>
            <button disabled={busy} onClick={() => act('undo').catch(() => {})}>
              Undo
            </button>
            <button disabled={busy} onClick={() => act('redo').catch(() => {})}>
              Redo
            </button>
          </div>
          <div className="triple">
            {repeats.map((n, i) => (
              <NumberField
                label={['a', 'b', 'c'][i]}
                key={i}
                value={n}
                min={1}
                max={8}
                step={1}
                onChange={(v) => setRepeats(repeats.map((x, j) => (j === i ? v : x)))}
              />
            ))}
          </div>
          <button className="wide" disabled={busy} onClick={() => edit('supercell', { repeats })}>
            Build supercell
          </button>
        </Card>
        <Card title="Save & export">
          <button
            className="primary wide"
            disabled={busy || !dirty}
            onClick={() =>
              act('save')
                .then((ok) => {
                  if (!ok) setError('Save cancelled. Your edits are still open.');
                })
                .catch(() => {})
            }
          >
            Save structure{dirty ? ' •' : ''}
          </button>
          <div className="button-grid">
            {['poscar', 'cif', 'xyz'].map((format) => (
              <button key={format} onClick={() => act('exportStructure', { format }).catch(() => {})}>
                {format.toUpperCase()}
              </button>
            ))}
          </div>
          <p className="hint">
            Changes use native document undo. Export asks for a destination. POSCAR rows are grouped by
            element.
          </p>
        </Card>
        {data?.overlaps?.length > 0 && (
          <div className="notice warning">
            {data.overlaps.length} pair(s) are closer than 0.5 Å. Review before saving.
          </div>
        )}
      </>
    );
  }
  function atomTable() {
    return (
      s && (
        <Card title={`Atomic coordinates · ${s.n_atoms} atoms`}>
          <input
            className="search"
            placeholder="Filter by element or atom number…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Atom</th>
                  <th>Element</th>
                  <th>x {cartesian ? '(Å)' : '(frac)'}</th>
                  <th>y</th>
                  <th>z</th>
                  <th>Free to move</th>
                </tr>
              </thead>
              <tbody>
                {s.species
                  .map((el: string, i: number) => ({ el, i }))
                  .filter(
                    ({ el, i }: any) =>
                      !search || el.toLowerCase().includes(search.toLowerCase()) || String(i + 1) === search,
                  )
                  .slice(0, 500)
                  .map(({ el, i }: any) => (
                    <tr
                      tabIndex={0}
                      aria-selected={selected.includes(i)}
                      onKeyDown={(e) => {
                        if (e.key === ' ' || e.key === 'Enter') {
                          e.preventDefault();
                          select(i, e.shiftKey || e.metaKey || e.ctrlKey);
                        }
                      }}
                      className={selected.includes(i) ? 'selected' : ''}
                      key={i}
                      onClick={(e) => select(i, e.shiftKey || e.metaKey || e.ctrlKey)}
                    >
                      <td>{i + 1}</td>
                      <td>
                        <b>{el}</b>
                      </td>
                      {(cartesian ? s.cart_coords : s.frac_coords)[i].map((n: number, j: number) => (
                        <td key={j}>{fmt(n, 6)}</td>
                      ))}
                      <td>
                        {s.selective_dynamics?.[i]?.map((b: boolean) => (b ? 'T' : 'F')).join(' ') || 'T T T'}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          <p className="hint">
            Select a row to edit its coordinates in Controls. T allows motion and F fixes the corresponding
            lattice direction. Up to 500 matching rows are shown.
          </p>
        </Card>
      )
    );
  }
  function bandsContent() {
    const d = data;
    const f = reference === 'fermi' ? d.fermi?.value : 0;
    const offset = f ?? 0;
    const traces: any[] = [];
    d.energies.forEach((spin: number[][], is: number) => {
      for (let band = 0; band < d.n_bands; band++) {
        const x: any[] = [],
          y: any[] = [];
        spin.forEach((point: number[], i: number) => {
          if (d.segment_breaks.includes(i)) {
            x.push(null);
            y.push(null);
          }
          x.push(d.x[i]);
          y.push(point[band] - offset);
        });
        traces.push({
          x,
          y,
          type: 'scatter',
          mode: d.line_mode ? 'lines' : 'markers',
          line: { color: is ? '#e7a76d' : '#68a9ff', width: 1.3 },
          marker: { size: 3 },
          name: d.energies.length === 1 ? `Band ${band + 1}` : `${is ? '↓' : '↑'} band ${band + 1}`,
          hovertemplate: 'k: %{x:.4f}<br>E: %{y:.4f} eV<extra>' + `Band ${band + 1}` + '</extra>',
        });
      }
    });
    const projection = d.projection;
    const mode = params.projectionDisplay || 'weight';
    if (projection) {
      const component = projection.spin ? ['x', 'y', 'z'].indexOf(mode) : -1;
      d.energies.forEach((spin: number[][], is: number) => {
        for (let band = 0; band < d.n_bands; band++) {
          const weights = projection.weights[is].map((point: number[]) => point[band]);
          const values =
            component >= 0 && projection.spin
              ? projection.spin.map((point: number[][]) => point[band][component])
              : weights;
          traces.push({
            x: d.x,
            y: spin.map((p) => p[band] - offset),
            type: 'scatter',
            mode: 'markers',
            name:
              component >= 0
                ? `m${mode} · band ${band + 1}`
                : `Projected band ${band + 1}${d.energies.length > 1 ? (is ? ' ↓' : ' ↑') : ''}`,
            marker: {
              size:
                component >= 0 ? 5 : weights.map((w: number) => 14 * Math.sqrt(Math.max(0, Math.min(1, w)))),
              color: component >= 0 && projection.spin ? values : '#e9b66f',
              ...(component >= 0 && projection.spin
                ? {
                    colorscale: 'RdBu',
                    cmin: -1,
                    cmax: 1,
                    showscale: band === 0 && is === 0,
                    colorbar: { title: { text: `m${mode}` } },
                  }
                : {}),
            },
            customdata: values,
            hovertemplate:
              'E: %{y:.4f} eV<br>Projection: %{customdata:.4f}<extra>Band ' + (band + 1) + '</extra>',
          });
        }
      });
    }
    if (d.wannier)
      d.wannier.energies.forEach((e: number[], i: number) =>
        traces.push({
          x: d.wannier.x,
          y: e.map((v) => v - offset),
          mode: 'lines',
          line: { color: '#ed9dca', width: 1.6, dash: 'dot' },
          name: `Wannier ${i + 1}`,
        }),
      );
    if (energyMax <= energyMin)
      return (
        <p role="alert" className="notice error">
          Set Maximum above Minimum in the energy window.
        </p>
      );
    const yaxis = {
      title: { text: f != null && reference === 'fermi' ? 'E − Eꜰ (eV)' : 'Energy (eV)' },
      range: [energyMin, energyMax],
      zeroline: true,
      zerolinecolor: '#e99c7e',
      zerolinewidth: 1.5,
    };
    const labels = d.labels || [];
    return (
      <>
        {projection && mode !== 'weight' && !projection.spin && (
          <p className="notice warning">
            This PROCAR has no complete noncollinear spin texture. Projected weights are shown. Separate spin
            channels retain their original band lines.
          </p>
        )}
        <div className={'bands-grid' + (d.onlyDos || !d.dos ? ' single' : '')}>
          {!d.onlyDos && (
            <Plot
              title={d.line_mode ? 'Electronic band structure' : 'Eigenvalues · k-point mesh'}
              traces={traces}
              layout={{
                xaxis: {
                  title: { text: d.x_title },
                  ...(labels.length
                    ? {
                        tickvals: labels.map((l: any) => l.position),
                        ticktext: labels.map((l: any) => l.label),
                      }
                    : {}),
                },
                yaxis,
              }}
            />
          )}
          {d.dos && (
            <Plot
              title="Density of states"
              traces={d.dos.total.map((values: number[], i: number) => ({
                x: values.map((v) => (i ? -v : v)),
                y: d.dos.energies.map((e: number) => e - offset),
                type: 'scatter',
                mode: 'lines',
                fill: 'tozerox',
                line: { color: i ? '#e7a76d' : '#68a9ff', width: 1.4 },
                name: i ? 'Spin down (mirrored)' : d.dos.total.length > 1 ? 'Spin up' : 'Total DOS',
              }))}
              layout={{ xaxis: { title: { text: 'States / eV' } }, yaxis }}
            />
          )}
        </div>
        {projection?.spin && mode !== 'weight' && spinTexture(projection)}
        {d.dos?.total.length > 1 && <p className="hint">Spin-down DOS is mirrored around zero.</p>}
        {d.onlyDos && <p className="hint">DOSCAR loaded. Include EIGENVAL for electronic bands.</p>}
        {!d.onlyDos && !d.line_mode && (
          <p className="notice">
            KPOINTS does not define a line-mode path. Discrete eigenvalues are shown against k-point index; no
            symmetry path is inferred.
          </p>
        )}
      </>
    );
  }
  function spinTexture(p: any) {
    const band = Math.min(data.n_bands - 1, Math.max(0, (params.textureBand || 1) - 1));
    const sample = p.kpoints
      .map((k: number[], i: number) => ({ k, m: p.spin[i][band] }))
      .filter((_: any, i: number) => i % Math.max(1, Math.ceil(p.kpoints.length / 300)) === 0);
    const span = Math.max(...sample.map((r: any) => r.k[0])) - Math.min(...sample.map((r: any) => r.k[0]));
    const scale = (span || 1) * 0.06;
    return (
      <Plot
        title={`Spin texture · band ${band + 1} · projection onto kx–ky`}
        traces={[
          {
            x: sample.map((r: any) => r.k[0]),
            y: sample.map((r: any) => r.k[1]),
            mode: 'markers',
            customdata: sample.map((r: any) => [r.k[2], ...r.m]),
            text: sample.map(
              (r: any) => `kz=${r.k[2]} · m=(${r.m.map((v: number) => fmt(v, 4)).join(', ')})`,
            ),
            marker: {
              color: sample.map((r: any) => r.m[2]),
              colorscale: 'RdBu',
              cmin: -1,
              cmax: 1,
              size: 6,
              showscale: true,
              colorbar: { title: { text: 'mz' } },
            },
            name: 'Spin texture',
          },
        ]}
        layout={{
          xaxis: { title: { text: 'kx (reciprocal fractional)' } },
          yaxis: { title: { text: 'ky (reciprocal fractional)' }, scaleanchor: 'x' },
          annotations: sample.map((r: any) => ({
            x: r.k[0] + r.m[0] * scale,
            y: r.k[1] + r.m[1] * scale,
            ax: r.k[0],
            ay: r.k[1],
            xref: 'x',
            yref: 'y',
            axref: 'x',
            ayref: 'y',
            showarrow: true,
            arrowhead: 3,
            arrowcolor: '#e8bc78',
            arrowsize: 1,
          })),
          showlegend: false,
        }}
      />
    );
  }
  function chargePlots() {
    const sl = data.slice;
    const vals = sl.values;
    const u = vals.length,
      v = vals[0]?.length || 0;
    const skew = sl.x_edges[0].some((x: number, j: number) => Math.abs(x - sl.x_edges[0][0]) > 1e-8);
    const trace = skew
      ? {
          type: 'scatter',
          mode: 'markers',
          x: vals.flatMap((row: number[], i: number) =>
            row.map((_, j) => (sl.x_edges[i][j] + sl.x_edges[i + 1][j + 1]) / 2),
          ),
          y: vals.flatMap((row: number[], i: number) =>
            row.map((_, j) => (sl.y_edges[i][j] + sl.y_edges[i + 1][j + 1]) / 2),
          ),
          marker: {
            color: vals.flat(),
            colorscale: 'Viridis',
            size: 5,
            symbol: 'square',
            showscale: true,
            colorbar: { title: { text: data.units } },
          },
          hovertemplate: 'x: %{x:.3f} Å<br>y: %{y:.3f} Å<br>value: %{marker.color:.4f}<extra></extra>',
        }
      : {
          type: 'heatmap',
          x: Array.from({ length: u }, (_, i) => (sl.x_edges[i][0] + sl.x_edges[i + 1][0]) / 2),
          y: Array.from({ length: v }, (_, j) => (sl.y_edges[0][j] + sl.y_edges[0][j + 1]) / 2),
          z: Array.from({ length: v }, (_, j) => vals.map((row: number[]) => row[j])),
          colorscale: 'Viridis',
          colorbar: { title: { text: data.units } },
        };
    return (
      <>
        <Plot
          title={`Section · ${fmt(sl.distance)} Å`}
          traces={[trace]}
          layout={{
            xaxis: { title: { text: sl.x_label } },
            yaxis: { title: { text: sl.y_label }, scaleanchor: 'x' },
          }}
        />
        <Plot
          title="Planar average"
          traces={[{ x: data.average.x, y: data.average.y, mode: 'lines', line: { color: '#6faeff' } }]}
          layout={{
            xaxis: { title: { text: `${['a', 'b', 'c'][params.axis ?? 2]} (Å)` } },
            yaxis: { title: { text: data.units } },
          }}
        />
      </>
    );
  }
  function sequencePlots() {
    if (page === 'NEB') {
      const first = data.images[0]?.energy;
      const y = data.images.map((im: any) => (im.energy == null || first == null ? null : im.energy - first));
      return (
        <>
          <Plot
            title="Reaction energy profile"
            traces={[
              {
                x: data.reaction_coordinate || data.images.map((_: any, i: number) => i),
                y,
                type: 'scatter',
                mode: 'lines+markers',
                connectgaps: false,
                line: { color: '#70acff' },
                marker: { size: data.images.map((_: any, i: number) => (i === data.frame ? 12 : 7)) },
                name: 'NEB',
              },
            ]}
            layout={{
              xaxis: {
                title: { text: data.reaction_coordinate ? 'Reaction coordinate (Å)' : 'Image index' },
              },
              yaxis: { title: { text: 'Energy relative to initial (eV)' } },
            }}
            onClick={(e) => setParams({ frame: e.points[0].pointIndex })}
          />
          <Card title="Path information">
            <Stat label="Method" value={data.method} />
            <Stat
              label="Forward barrier"
              value={data.barrier == null ? 'Unavailable / incomplete' : `${fmt(data.barrier)} eV`}
            />
            <Stat label="Image energy" value={`${fmt(data.images[data.frame]?.energy)} eV`} />
            <Stat label="Maximum force" value={`${fmt(data.images[data.frame]?.max_force)} eV/Å`} />
            <p className="hint">
              Climbing image: {data.climbing_image == null ? 'unavailable' : data.climbing_image + 1}{' '}
              {data.climbing_image_origin && `(${data.climbing_image_origin})`}
            </p>
          </Card>
        </>
      );
    }
    return Object.entries(data.series || {}).map(([name, series]: any) => (
      <Plot
        key={name}
        title={`${series.name} (${series.unit})`}
        traces={[
          {
            x: data.times.slice(0, series.values.length),
            y: series.values,
            mode: 'lines',
            line: { color: '#70acff' },
            name: series.name,
          },
        ]}
        layout={{
          xaxis: { title: { text: data.time_unit === 'ps' || data.timestep ? 'Time (ps)' : 'Ionic step' } },
          yaxis: { title: { text: series.unit } },
        }}
      />
    ));
  }
  function phononPlots() {
    const indices: (number | null)[] = [];
    data.distances?.forEach((d: number, i: number) => {
      if (i && d <= data.distances[i - 1]) indices.push(null);
      indices.push(i);
    });
    const x = indices.map((i) => (i == null ? null : data.distances[i]));
    const traces = Array.from({ length: data.n_branches }, (_, i) => ({
      x,
      y: indices.map((j) => (j == null ? null : data.frequencies[j][i])),
      customdata: indices,
      mode: 'lines',
      line: { width: i === (params.branch || 0) ? 2.5 : 1.2 },
      name: `Branch ${i + 1}`,
    }));
    return (
      <>
        {data.n_branches > 0 && (
          <Plot
            title="Phonon dispersion"
            traces={traces}
            layout={{
              colorway: ['#6faeff', '#50c5ad', '#c499ed', '#edbd73', '#e58ba5', '#75cede'],
              xaxis: {
                title: { text: 'Wave vector' },
                tickvals: data.labels.map((l: any) => data.distances[l[0]]),
                ticktext: data.labels.map((l: any) => l[1]),
              },
              yaxis: { title: { text: 'Frequency (THz)' }, zeroline: true },
            }}
            onClick={(e) => {
              setPlaying(false);
              setParams({
                q: e.points[0].customdata ?? e.points[0].pointIndex,
                branch: e.points[0].curveNumber,
              });
            }}
          />
        )}
        {data.dos && (
          <Plot
            title="Phonon density of states"
            traces={[
              { x: data.dos.frequencies, y: data.dos.total, mode: 'lines', line: { color: '#7eb2fa' } },
            ]}
            layout={{ xaxis: { title: { text: 'Frequency (THz)' } }, yaxis: { title: { text: 'DOS' } } }}
          />
        )}
      </>
    );
  }

  const metadataInfo = info?.metadata;
  const editFile =
    info?.files?.find((f: any) => f.role === 'poscar') || info?.files?.find((f: any) => f.role === 'contcar');
  const largeEditor = editFile?.bytes > 4 * 1024 ** 2;
  const otherFolder = info?.directory && info?.opened_directory && info.directory !== info.opened_directory;
  const sourceFolder = info?.directory?.split(/[\\/]/).filter(Boolean).at(-1);
  const chart = useMemo(
    () => (page === 'Bands' && data ? bandsContent() : undefined),
    [page, data, reference, energyMin, energyMax, params],
  );
  const vibration = useMemo(
    () => (page === 'Phonons' && data ? phononPlots() : undefined),
    [page, data, params],
  );
  const field = useMemo(() => (page === 'Charge' && data ? chargePlots() : undefined), [page, data, params]);
  const sequence = useMemo(
    () => (['MD', 'NEB'].includes(page) && data ? sequencePlots() : undefined),
    [page, data],
  );

  const workflow = workflowPages.includes(page);
  const missing = init && !busy && !data && !!requirements[page] && (page !== 'Editor' || init.customEditor);
  const title =
    (
      {
        Bands: data?.onlyDos ? 'Density of states' : 'Electronic structure',
        MD: 'Molecular dynamics (MD)',
        NEB: 'Reaction path (NEB)',
        Editor: 'Structure editor',
        Charge: 'Charge density',
        Monitor: 'Live convergence monitor',
        Validate: 'Validate inputs',
        Submit: 'Preview Slurm job',
        History: 'Calculation history',
        Inputs: 'Calculation files',
      } as Record<string, string>
    )[page] || page;
  if (!init)
    return (
      <div className="empty-state">
        {busy ? (
          <div className="loading" role="status">
            <span className="spinner" />
            Opening calculation…
            {slow && <button onClick={() => rpc('cancel').catch((e) => setError(e.message))}>Cancel</button>}
          </div>
        ) : (
          <>
            <h2>Could not open calculation</h2>
            <p role="alert">{error}</p>
            <div className="actions">
              <button className="primary" onClick={() => location.reload()}>
                Retry
              </button>
              {error.toLowerCase().includes('runtime') ||
              /python|environment|interpreter|backend/i.test(error) ? (
                <button
                  onClick={() =>
                    act('repairRuntime')
                      .then((changed) => {
                        if (changed) location.reload();
                      })
                      .catch(() => {})
                  }
                >
                  Set up Python…
                </button>
              ) : null}
              {canCheckConnection && (
                <button onClick={() => act('connection').catch(() => {})}>Connection checks</button>
              )}
              <button onClick={() => act('openFolder').catch(() => {})}>Open another folder…</button>
            </div>
          </>
        )}
      </div>
    );
  return (
    <div className={'app' + (controls ? '' : ' controls-off') + (inspector ? '' : ' inspector-off')}>
      <header>
        <div className="brand" title={info?.opened_directory}>
          <span className="brand-mark" aria-hidden>
            ⌬
          </span>
          <div>
            <strong>{info?.name || 'Physics'}</strong>
            <small>
              {init.remote === 'local' ? 'Local calculation' : 'Remote · ' + (init.hostName || init.remote)}
            </small>
          </div>
        </div>
        <nav aria-label="Scientific workspaces">
          {pages.map((p) => (
            <button
              key={p}
              title={descriptions[p]}
              className={page === p ? 'active' : ''}
              aria-current={page === p ? 'page' : undefined}
              onClick={() => navigate(p)}
            >
              {navigation[p] || p}
            </button>
          ))}
        </nav>
        <button
          className="compare"
          onClick={() => act('compare').catch(() => {})}
          title="Compare with another calculation"
        >
          Compare
        </button>
      </header>
      <div className="workflow-nav" aria-label="Calculation tools">
        {workflowPages.map((p) => (
          <button
            key={p}
            title={descriptions[p]}
            aria-current={page === p ? 'page' : undefined}
            className={page === p ? 'active' : ''}
            onClick={() => navigate(p)}
          >
            {navigation[p]}
          </button>
        ))}
        {!init.customEditor && (
          <button
            className="agent-tools"
            title={
              agentSharing
                ? 'Manage or stop sharing this calculation with agents'
                : 'Share this calculation with an MCP client'
            }
            onClick={() => act('agentTools').catch(() => {})}
          >
            <svg
              aria-hidden="true"
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            >
              <circle cx="3" cy="8" r="2" />
              <circle cx="12" cy="3" r="2" />
              <circle cx="12" cy="13" r="2" />
              <path d="M5 7 10 4 M5 9 10 12" />
            </svg>
            Agent tools
            <span role="status">{agentSharing ? 'Sharing' : ''}</span>
          </button>
        )}
      </div>
      <div className="page-title">
        <div>
          <h1>{title}</h1>
          <p>{descriptions[page]}</p>
        </div>
        {toolbar}
      </div>
      {changed && (
        <div className="notice changed">
          Saved files have changed.{' '}
          {page === 'Monitor'
            ? 'The monitor checks for updates automatically.'
            : 'Refresh to read the latest values.'}
        </div>
      )}
      {info?.issues?.length > 0 && (
        <details className="notice warning">
          <summary>
            {info.issues.length} validation notice{info.issues.length > 1 ? 's' : ''} ·{' '}
            {info.issues[0].message}
          </summary>
          {info.issues.map((i: any, j: number) => (
            <p key={j}>
              <b>{i.source || i.code}</b> — {i.message}
            </p>
          ))}
        </details>
      )}
      {error && !missing && (
        <div className="notice error" role="alert">
          <span>{error}</span>
          <button aria-label="Dismiss error" onClick={() => setError('')}>
            ×
          </button>
        </div>
      )}
      {workflow && (
        <section className={otherFolder ? 'notice warning' : 'notice'}>
          <strong>{page === 'Submit' ? 'Submission folder' : 'Selected calculation folder'}</strong>
          {init.remote !== 'local' && <span> · {init.hostName || init.remote}</span>}
          <div className="path-line">{info.opened_directory}</div>
          {otherFolder && (
            <>
              <p>This tool uses the selected folder. The scientific view found data in a different folder.</p>
              <div className="path-line">{info.directory}</div>
              <button onClick={() => act('openDiscovered', { page }).catch(() => {})}>
                Open {sourceFolder} instead
              </button>
            </>
          )}
        </section>
      )}
      {workflow && (
        <Workflows
          key={page + reload}
          page={page}
          agentJob={agentJob}
          readOnlyMonitor={params.readOnlyMonitor === true}
        />
      )}
      {(streamProgress || (busy && (!data || slow))) && (
        <div className={data ? 'notice loading-inline' : 'loading'} role="status">
          <span className="spinner" />
          {streamProgress?.message || 'Reading ' + page.toLowerCase() + '…'}
          {streamProgress && (
            <>
              <progress max={1} value={streamProgress.progress} />
              {Math.round(streamProgress.progress * 100)}%
            </>
          )}
          {!init.customEditor && <button onClick={() => stopRef.current()}>Cancel</button>}
        </div>
      )}
      {data && stopped && (
        <div className="notice">
          Reading stopped. <button onClick={refresh}>Resume</button>
        </div>
      )}
      {missing && (
        <div className="empty-state">
          <span aria-hidden>⌬</span>
          <h2>{stopped ? 'Reading stopped' : title + ' unavailable'}</h2>
          {error && <p role="alert">{error}</p>}
          <p>{requirements[page]}</p>
          <div className="actions">
            <button className="primary" onClick={refresh}>
              Retry
            </button>
            {page === 'Bands' && (params.projection || params.wannier) && (
              <button onClick={() => setParams({})}>Show plain bands</button>
            )}
            <button onClick={() => navigate('Inputs')}>Inspect files</button>
            <button onClick={() => act('openFolder').catch(() => {})}>Open folder…</button>
          </div>
        </div>
      )}
      {(page === 'Structure' || (page === 'Editor' && init?.customEditor)) && data && (
        <div className={`workspace-grid ${page === 'Editor' ? 'editor-grid' : ''}`}>
          <aside>{page === 'Editor' ? editorControls() : structureControls()}</aside>
          <main>
            <div className="viewer-card">{viewer()}</div>
            {page === 'Editor' && atomTable()}
          </main>
          <aside>{page === 'Editor' ? structureControls() : metadata()}</aside>
        </div>
      )}
      {page === 'Editor' && !init?.customEditor && (
        <div className="empty-state">
          <span>⌖</span>
          <h2>Edit an atomic structure</h2>
          {largeEditor ? (
            <>
              <p>
                {editFile.name} exceeds the 4 MiB atomic editor limit. Open the file as plain text instead.
              </p>
              <button
                className="primary"
                onClick={() => act('openFile', { path: editFile.path }).catch(() => {})}
              >
                Open in text editor
              </button>
            </>
          ) : editFile ? (
            <>
              <p>Open {editFile.name} in the atomic editor. Changes stay in your document until you save.</p>
              <button className="primary" onClick={() => act('openEditor').catch(() => {})}>
                Open structure editor
              </button>
            </>
          ) : (
            <>
              <p>{requirements.Editor}</p>
              <button onClick={() => act('openFolder').catch(() => {})}>Open folder…</button>
            </>
          )}
        </div>
      )}
      {page === 'Bands' && data && (
        <div className="workspace-grid two">
          <aside>
            <Card title="Energy window">
              <NumberField label="Minimum (eV)" value={energyMin} onChange={setEnergyMin} />
              <NumberField label="Maximum (eV)" value={energyMax} onChange={setEnergyMax} />
              <label className="field">
                Energy reference
                <select
                  value={data.fermi ? reference : 'absolute'}
                  disabled={!data.fermi}
                  onChange={(e) => setReference(e.target.value)}
                >
                  <option value="fermi">Fermi level</option>
                  <option value="absolute">File energies</option>
                </select>
                {!data.fermi && (
                  <small>No verified Fermi level. Energies use the file’s original reference.</small>
                )}
              </label>
              <button
                className="wide"
                onClick={() => {
                  setEnergyMin(-10);
                  setEnergyMax(10);
                }}
              >
                Reset range
              </button>
            </Card>
            {!data.onlyDos && (
              <ProjectionControls
                key={JSON.stringify(params)}
                data={data}
                params={params}
                onApply={setParams}
              />
            )}
            <Card title="Electronic information">
              <Stat
                label="Fermi energy"
                value={data.fermi ? `${fmt(data.fermi.value, 5)} eV` : 'Unavailable'}
                source={data.fermi?.provenance?.source}
              />
              {!data.onlyDos && (
                <>
                  <Stat
                    label="Sampled gap"
                    value={
                      data.gap
                        ? `${fmt(data.gap.gap)} eV · ${data.gap.vbm_kpoint === data.gap.cbm_kpoint ? 'direct' : 'indirect'}`
                        : 'Not resolved'
                    }
                  />
                  <Stat label="Bands / k-points" value={`${data.n_bands} / ${data.n_kpoints}`} />
                  <p className="hint">
                    The gap uses the sampled k-points. A sparse path may miss crossings. Zoom by dragging.
                    Double-click to reset. Use Export for print figures or CSV.
                  </p>
                </>
              )}
            </Card>
          </aside>
          <main>{chart}</main>
        </div>
      )}
      {page === 'Charge' && data && (
        <div className="workspace-grid">
          <aside>
            <Card title="Density controls">
              <label className="field">
                Source
                <select
                  value={sourceIndex}
                  onChange={(e) => {
                    setSourceIndex(+e.target.value);
                    setIso(undefined);
                  }}
                >
                  {info.volumetric_sources.map((s: any, i: number) => (
                    <option key={i} value={i}>
                      {s.path.split('/').pop()}
                    </option>
                  ))}
                </select>
              </label>
              {sourceIndex === (params.source_index ?? 0) ? (
                <NumberField
                  label={`Isovalue (${data.units})`}
                  value={iso ?? (sourceIndex === (params.source_index ?? 0) ? data.isovalue : 0)}
                  onChange={setIso}
                  step={0.01}
                />
              ) : (
                <p className="hint">Update the view to load the suggested isovalue.</p>
              )}
              <Toggle label="Show isosurface" value={showSurface} onChange={setShowSurface} />
              <label className="field">
                Opacity
                <input
                  type="range"
                  min=".05"
                  max="1"
                  step=".05"
                  value={opacity}
                  onChange={(e) => setOpacity(+e.target.value)}
                />
              </label>
              <label className="field">
                Slice plane
                <select value={axis} onChange={(e) => setAxis(+e.target.value)}>
                  <option value={2}>a–b</option>
                  <option value={0}>b–c</option>
                  <option value={1}>a–c</option>
                </select>
              </label>
              <NumberField
                label="Fractional slice position"
                value={fraction}
                min={0}
                max={1}
                step={0.05}
                onChange={setFraction}
              />
              <button
                className="primary wide"
                onClick={() =>
                  setParams({
                    source_index: sourceIndex,
                    axis,
                    fraction,
                    ...(iso !== undefined ? { isovalue: iso } : {}),
                  })
                }
              >
                Update density view
              </button>
              <p className="hint">
                Mesh reduced for display. Averages and integration use the full parsed grid.
              </p>
            </Card>
            <Card title="Field information">
              <Stat label="Field" value={data.label} />
              <Stat label="Grid" value={data.shape.join(' × ')} />
              <Stat label="Minimum / maximum" value={`${fmt(data.minimum, 5)} / ${fmt(data.maximum, 5)}`} />
              <Stat label="Integral" value={fmt(data.integration.integral, 5)} />
            </Card>
          </aside>
          <main>
            <div className="viewer-card">{viewer()}</div>
          </main>
          <aside className="plot-stack">{field}</aside>
        </div>
      )}
      {(page === 'MD' || page === 'NEB') && data && (
        <div className="workspace-grid trajectory">
          <aside>
            {structureControls()}
            <Card title="Run information">
              <Stat label={page === 'MD' ? 'Frames' : 'Images'} value={data.n_frames || data.n_images} />
              {page === 'MD' && (
                <>
                  {data.frame_time != null && (
                    <Stat
                      label="Current frame"
                      value={fmt(data.frame_time, 6) + ' ' + (data.time_unit || '')}
                    />
                  )}
                  <Stat label="Time step" value={data.timestep ? `${data.timestep} fs` : 'Unavailable'} />
                  <Stat label="Ensemble" value={data.ensemble} />
                  <Stat
                    label="Duration"
                    value={data.duration_ps == null ? 'Unavailable' : `${fmt(data.duration_ps)} ps`}
                  />
                </>
              )}
            </Card>
          </aside>
          <main>
            <div className="viewer-card">
              {viewer()}
              <div className="playback">
                <button className="primary" onClick={() => setPlaying(!playing)}>
                  {playing ? 'Ⅱ Pause' : '▶ Play'}
                </button>
                <button
                  aria-label="Previous frame"
                  disabled={!data.frame}
                  onClick={() => {
                    setPlaying(false);
                    setParams({ frame: data.frame - 1 });
                  }}
                >
                  ‹
                </button>
                <input
                  aria-label="Frame index"
                  type="range"
                  min={0}
                  max={(data.n_frames || data.n_images) - 1}
                  value={data.frame}
                  onChange={(e) => {
                    setPlaying(false);
                    setParams({ frame: +e.target.value });
                  }}
                />
                <button
                  aria-label="Next frame"
                  disabled={data.frame === (data.n_frames || data.n_images) - 1}
                  onClick={() => {
                    setPlaying(false);
                    setParams({ frame: data.frame + 1 });
                  }}
                >
                  ›
                </button>
                <span>
                  {data.frame + 1} / {data.n_frames || data.n_images}
                </span>
              </div>
            </div>
          </main>
          <aside className="plot-stack">
            {sequence}
            {page === 'MD' && !Object.keys(data.series || {}).length && (
              <Card title="Thermodynamics">
                <p className="hint">
                  No complete time series yet. Include OSZICAR to plot temperature and energies.
                </p>
              </Card>
            )}
          </aside>
        </div>
      )}
      {page === 'Phonons' && data && (
        <div className="workspace-grid two">
          <aside>
            <Card title="Mode selection">
              {data.n_branches > 0 ? (
                <>
                  <NumberField
                    label="Q-point index (1-based)"
                    value={(params.q || 0) + 1}
                    min={1}
                    max={data.n_qpoints}
                    step={1}
                    onChange={(q) => setParams({ ...params, q: q - 1 })}
                  />
                  <NumberField
                    label="Branch (1-based)"
                    value={(params.branch || 0) + 1}
                    min={1}
                    max={data.n_branches}
                    step={1}
                    onChange={(branch) => setParams({ ...params, branch: branch - 1 })}
                  />
                  <Stat label="Imaginary modes" value={data.imaginary_count} />
                  <button
                    className="primary wide"
                    disabled={!data.frames?.length}
                    onClick={() => setPlaying(!playing)}
                  >
                    {playing ? 'Pause mode' : 'Animate mode'}
                  </button>
                  <p className="hint">
                    {data.frames?.length
                      ? 'Animation amplitude: 0.25 Å. Click a dispersion point to select a mode.'
                      : 'Eigenvectors are not available in these files.'}
                  </p>
                </>
              ) : (
                <p>Include band.yaml for phonon modes.</p>
              )}
            </Card>
            {data.structure && <div className="mini-viewer">{viewer()}</div>}
          </aside>
          <main className="phonon-plots">{vibration}</main>
        </div>
      )}
      {page === 'Inputs' && (
        <div className="inputs-layout">
          <Card title="Calculation files">
            <p className="hint">
              Open a file in the native editor for syntax highlighting, search, editing, and saving.
            </p>
            <input
              className="search"
              placeholder="Search filenames…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <div className="file-list">
              {!info?.files?.some((f: any) => f.name.toLowerCase().includes(search.toLowerCase())) && (
                <p>
                  {search
                    ? 'No files match this filter.'
                    : 'No recognized VASP files found. Open a calculation folder.'}
                </p>
              )}
              {info?.files
                ?.filter((f: any) => f.name.toLowerCase().includes(search.toLowerCase()))
                .map((f: any) => (
                  <button
                    className="file-row"
                    key={f.path}
                    onClick={() => act('openFile', { path: f.path }).catch(() => {})}
                  >
                    <span className="file-icon">≡</span>
                    <span>
                      <strong>{f.name}</strong>
                      <small>{f.path}</small>
                    </span>
                    <span>{fmt(f.bytes / 1024, 1)} KB</span>
                    <span>↗</span>
                  </button>
                ))}
            </div>
          </Card>
          <Card title="Calculation metadata">
            {Object.entries(info?.metadata || {})
              .filter(([, v]: any) => v && typeof v === 'object' && 'value' in v)
              .map(([key, v]: any) => (
                <Stat
                  key={key}
                  label={key.replaceAll('_', ' ')}
                  value={String(v.value)}
                  source={v.provenance?.source}
                />
              ))}
          </Card>
        </div>
      )}
      {data?.issues?.length > 0 && (
        <details className="notice">
          <summary>Dataset notes ({data.issues.length})</summary>
          {data.issues.map((i: any, j: number) => (
            <p key={j}>{i.message}</p>
          ))}
        </details>
      )}
      <footer>
        <span className={'status-dot' + (error || missing ? ' issue' : '')} />
        <span>
          {init.customEditor
            ? dirty
              ? 'Unsaved changes'
              : 'Saved document'
            : busy
              ? 'Reading…'
              : error || missing
                ? 'Check source files'
                : metadataInfo?.system?.value || info.name}
        </span>
        <strong>{s?.full_formula || metadataInfo?.formula?.value}</strong>
        {s?.n_atoms && <span>{s.n_atoms} atoms</span>}
        {metadataInfo?.spin_mode?.value && <span>{metadataInfo.spin_mode.value}</span>}
        {metadataInfo?.e_fermi && (
          <span>
            E<sub>F</sub> {fmt(metadataInfo.e_fermi.value, 5)} eV
          </span>
        )}
        {metadataInfo?.encut && <span>ENCUT {fmt(metadataInfo.encut.value)} eV</span>}
        <span className="footer-path" title={info.opened_directory}>
          {info.opened_directory}
        </span>
      </footer>
    </div>
  );
}
class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: string }> {
  state = { error: '' };
  static getDerivedStateFromError(e: Error) {
    return { error: e.message };
  }
  render() {
    return this.state.error ? (
      <div className="empty-state">
        <h2>The scientific view could not render</h2>
        <p>{this.state.error}</p>
        <button onClick={() => location.reload()}>Reload view</button>
      </div>
    ) : (
      this.props.children
    );
  }
}
createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);
