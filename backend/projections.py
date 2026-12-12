"""Stream selected PROCAR character; never allocate an ion × orbital tensor."""
import hashlib,time,json
import numpy as np
from vasp_analyzer.parsers.procar import peek_procar_header
from vasp_analyzer.parsers.wannier import parse_band_dat,parse_win
from workflows import number

_READERS={}
class Projection:
    def __init__(self,p,b,s,selection):
        h=peek_procar_header(p)
        if not h or (h.n_kpoints,h.n_bands)!=(b.n_kpoints,b.n_bands): raise ValueError('PROCAR dimensions do not match EIGENVAL.')
        if s is None or s.n_atoms!=h.n_ions: raise ValueError('A matching structure is required to identify PROCAR atoms.')
        self.b=b; self.p=p; self.h=h; self.count=0; self.done=False; self.orbitals=[]; self.noncollinear=None
        ids=selection.get('atoms',[]); element=selection.get('element','')
        if ids and any(type(i)!=int or i<0 or i>=h.n_ions for i in ids): raise ValueError('Atom IDs are outside the structure.')
        self.atoms=set(ids) if ids else {i for i,el in enumerate(s.species) if not element or el==element}
        if not self.atoms: raise ValueError('The selected element has no atoms.')
        self.requested=selection.get('orbitals',[])
        self.values=np.zeros((*b.energies.shape,4)); self.stream=self.parse()
    def parse(self):
        seen=np.zeros(self.b.energies.shape,dtype=bool); spin=0; k=-1; band=-1; tables=[]; orb=[]; row=0; total=0.
        def finish():
            nonlocal tables
            if band<0:return
            if row or len(tables) not in (1,4): raise ValueError('PROCAR contains incomplete projection/spin tables.')
            nc=len(tables)==4
            if self.noncollinear is not None and self.noncollinear!=nc: raise ValueError('Inconsistent spin tables in PROCAR.')
            self.noncollinear=nc
            if seen[spin,k,band]: raise ValueError('Duplicate PROCAR band record.')
            seen[spin,k,band]=True; self.values[spin,k,band,:len(tables)]=tables; self.count+=1; tables=[]
        with self.p.open(errors='replace') as f:
            for line in f:
                line=line.strip()
                if line.startswith('k-point'):
                    finish(); band=-1
                    parts=line.replace(':',' ').split(); nk=int(parts[1])-1
                    if nk==0 and k>=0: spin+=1
                    k=nk
                    if not (0<=k<self.b.n_kpoints and spin<self.b.n_spin): raise ValueError('PROCAR spin/k-point count differs from EIGENVAL.')
                    kp=np.array([number(x) for x in parts[2:5]])
                    if not np.allclose((kp-self.b.kpoints[k]+.5)%1-.5,0,atol=2e-5): raise ValueError('PROCAR k-points differ from EIGENVAL.')
                elif line.startswith('band '):
                    finish(); parts=line.split(); band=int(parts[1])-1
                    if k<0 or not 0<=band<self.b.n_bands: raise ValueError('Invalid PROCAR band index.')
                    energy=number(parts[parts.index('energy')+1])
                    if not np.isfinite(energy) or abs(energy-self.b.energies[spin,k,band])>.01: raise ValueError('PROCAR band energies differ from EIGENVAL; projections were not applied.')
                    yield
                elif line.startswith('ion '):
                    if row: raise ValueError('Incomplete PROCAR ion table.')
                    names=line.split()[1:]
                    if names[-1]=='tot': names=names[:-1]
                    if self.orbitals and self.orbitals!=names: raise ValueError('PROCAR orbital headers change within the file.')
                    self.orbitals=names
                    if any(o not in names for o in self.requested): raise ValueError('Unknown orbital selection. Available: '+', '.join(names))
                    orb=[i for i,o in enumerate(names) if not self.requested or o in self.requested]; row=0; total=0.
                elif band>=0 and line and line.split()[0].isdigit():
                    parts=line.split(); ion=int(parts[0])-1
                    if ion!=row or len(parts)<len(self.orbitals)+1: raise ValueError('Incomplete or unsupported PROCAR ion table (phase-factor tables are not supported).')
                    values=[number(x) for x in parts[1:1+len(self.orbitals)]]
                    if not np.isfinite(values).all(): raise ValueError('Non-finite PROCAR projections.')
                    if ion in self.atoms: total+=sum(values[i] for i in orb)
                    row+=1
                    if row==self.h.n_ions: tables.append(total); row=0; total=0.
            finish()
        if not seen.all(): raise ValueError('PROCAR ended before all eigenvalues had projections.')
        self.done=True
    def scan(self):
        deadline=time.monotonic()+.4
        while not self.done and time.monotonic()<deadline:
            try:next(self.stream)
            except StopIteration:self.done=True
        return self.done

def project(p,b,s,selection):
    st=p.stat(); key=(str(p),st.st_mtime_ns,st.st_size,json.dumps(selection,sort_keys=True))
    # EIGENVAL and structure compatibility are checked while streaming; invalidate
    # the aggregate if either reference changes even when PROCAR is unchanged.
    key+=(b.energies.shape,hashlib.sha256(b.energies.tobytes()).digest(),
          hashlib.sha256(b.kpoints.tobytes()).digest(),tuple(s.species) if s else ())
    if key not in _READERS:
        if len(_READERS)>=2:
            old=_READERS.pop(next(iter(_READERS))); old.stream.close()
        _READERS[key]=Projection(p,b,s,selection)
    d=_READERS[key]
    try:ready=d.scan()
    except Exception:
        d.stream.close(); _READERS.pop(key,None); raise
    if not ready:return {'loading':True,'progress':d.count/b.energies.size,'message':'Streaming selected PROCAR projections…'}
    return {'weights':d.values[...,0].tolist(),'spin':d.values[0,...,1:].tolist() if d.noncollinear else None,'orbitals':d.orbitals,'atoms':[i+1 for i in sorted(d.atoms)],'source':'PROCAR','kpoints':b.kpoints.tolist(),'selection':selection,'note':'Marker area is proportional to the selected projected character, clipped to [0,1] for display; hover shows the original sum. Spin components are projected magnetization in the PROCAR spin basis.'}

def wannier(c,b,s,spec):
    path=c.index.path_for('w90_band_dat'); win=c.index.path_for('w90_win')
    if not path or not win: raise ValueError('Wannier overlays require *_band.dat and the matching .win kpoint_path.')
    w=parse_win(win); d=parse_band_dat(path)
    if not w.ok or not d.ok: raise ValueError('Wannier bands or path could not be read.')
    if not spec or not spec.is_line_mode or not b.is_line_mode: raise ValueError('Wannier overlays require a verified VASP line-mode path.')
    coords=[]
    for line in w.value.blocks.get('kpoint_path',[]):
        parts=line.split()
        if len(parts)<8: raise ValueError('Invalid Wannier kpoint_path.')
        coords.extend([[number(x) for x in parts[1:4]],[number(x) for x in parts[5:8]]])
    if len(coords)!=len(spec.path_coords) or not np.allclose(coords,spec.path_coords,atol=1e-6): raise ValueError('Wannier and VASP path endpoints differ; overlay refused.')
    with c.index.path_for('kpoints').open() as f: flags=[next(f,'') for _ in range(4)]
    if not flags[3].strip().lower().startswith('r'): raise ValueError('Only reciprocal-coordinate KPOINTS can be aligned with Wannier kpoint_path.')
    x=d.value.x
    if len(x)<2 or x[-1]<=x[0] or np.any(np.diff(x)<0): raise ValueError('Invalid Wannier path distances.')
    mapped=(x-x[0])/(x[-1]-x[0])*(b.x()[-1]-b.x()[0])+b.x()[0]
    return {'x':mapped.tolist(),'energies':d.value.energies.tolist(),'source':path.name,'note':'Identical reciprocal path endpoints verified against .win; path distances scaled to the VASP axis. Energies use the same selected reference.'}
