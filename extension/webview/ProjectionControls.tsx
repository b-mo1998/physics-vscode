import React, { useState } from 'react';
export function ProjectionControls({
  data,
  params,
  onApply,
}: {
  data: any;
  params: any;
  onApply: (p: any) => void;
}) {
  const [element, setElement] = useState(params.projection?.element || '');
  const [atoms, setAtoms] = useState<string>(
    (params.projection?.atoms || []).map((i: number) => i + 1).join(', '),
  );
  const [orbitals, setOrbitals] = useState((params.projection?.orbitals || []).join(', '));
  const [mode, setMode] = useState(params.projection ? params.projectionDisplay || 'weight' : 'none');
  const [wannier, setWannier] = useState(!!params.wannier);
  const [band, setBand] = useState(params.textureBand || 1);
  const [error, setError] = useState('');
  const [edited, setEdited] = useState(false);
  return (
    <details
      open
      className="card fold"
      onChangeCapture={() => setEdited(true)}
      data-projection-draft={edited || undefined}
    >
      <summary>Projected bands</summary>
      <label className="field">
        Display
        <select value={mode} onChange={(e) => setMode(e.target.value)}>
          <option value="none">Plain eigenvalues</option>
          <option value="weight" disabled={!data.projection_available}>
            PROCAR fat bands
          </option>
          {['x', 'y', 'z'].map((a) => (
            <option key={a} value={a} disabled={!data.projection_available}>
              Spin component m{a}
            </option>
          ))}
        </select>
      </label>
      {mode !== 'none' && (
        <>
          <label className="field">
            Element
            <select
              value={element}
              onChange={(e) => {
                setElement(e.target.value);
                setAtoms('');
              }}
            >
              <option value="">All elements</option>
              {data.elements.map((s: string) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          <label className="field">
            Atom IDs (1-based, optional)
            <input value={atoms} onChange={(e) => setAtoms(e.target.value)} placeholder="1, 2, 5" />
          </label>
          <label className="field">
            Orbitals (optional)
            <input
              value={orbitals}
              onChange={(e) => setOrbitals(e.target.value)}
              placeholder="pz or px, py"
            />
          </label>
          <p className="hint">
            Atom IDs override the element filter. Leave orbitals blank to sum all columns.{' '}
            {data.projection?.orbitals && `Available: ${data.projection.orbitals.join(', ')}`}
          </p>
          {mode !== 'weight' && (
            <label className="field">
              Spin texture band
              <input
                type="number"
                min={1}
                max={data.n_bands}
                value={band}
                onChange={(e) => setBand(Number(e.target.value))}
              />
            </label>
          )}
        </>
      )}
      <label className="toggle">
        <input
          type="checkbox"
          checked={wannier}
          disabled={!data.wannier_available}
          onChange={(e) => setWannier(e.target.checked)}
        />
        Wannier interpolation overlay
      </label>
      {!data.projection_available && (
        <p className="hint">Include PROCAR for orbital weights and spin texture.</p>
      )}
      <button
        className="wide primary"
        disabled={!data.projection_available && !data.wannier_available}
        onClick={() => {
          const ids = atoms.trim()
            ? atoms
                .split(/[,\s]+/)
                .filter(Boolean)
                .map(Number)
            : [];
          if (mode !== 'none' && ids.some((i) => !Number.isInteger(i) || i < 1 || i > data.n_atoms)) {
            setError(`Atom IDs must be between 1 and ${data.n_atoms}.`);
            return;
          }
          if (
            !['none', 'weight'].includes(mode) &&
            (!Number.isInteger(band) || band < 1 || band > data.n_bands)
          ) {
            setError('Select a valid band number.');
            return;
          }
          setError('');
          setEdited(false);
          onApply({
            ...(mode === 'none'
              ? {}
              : {
                  projection: {
                    element,
                    atoms: ids.map((i) => i - 1),
                    orbitals: orbitals.split(/[,\s]+/).filter(Boolean),
                  },
                  projectionDisplay: mode,
                  textureBand: band,
                }),
            wannier,
          });
        }}
      >
        Apply projection
      </button>
      {error && <p className="attention">{error}</p>}
      {data.projection && <p className="hint">{data.projection.note}</p>}
      {data.wannier && <p className="hint">{data.wannier.note}</p>}
    </details>
  );
}
