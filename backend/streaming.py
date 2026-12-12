"""Bounded-memory readers for large grids and random-access trajectories.

Indexes and grid storage are temporary, outside the user's calculation files.
Each request performs bounded work; the UI polls until indexing is complete.
"""
from pathlib import Path
import json, sqlite3, tempfile, time, math, shutil
import numpy as np
from vasp_analyzer.parsers.xdatcar import _parse_header
from vasp_analyzer.parsers.poscar import parse_poscar
from vasp_analyzer.parsers.chgcar import kind_for_filename
from vasp_analyzer.models.structure import StructureData
from vasp_analyzer.models.volumetric import VolumetricField,FieldKind
from vasp_analyzer.services.md import describe_ensemble, target_temperature
from workflows import incar,small_text,number,monitor

_CACHE={}
def reader(path,cls):
    p=Path(path); st=p.stat(); key=(cls.__name__,str(p)); old=_CACHE.get(key)
    rewritten=False
    if old and cls is Trajectory and st.st_mtime_ns!=old.mtime and old.anchor:
        with p.open('rb') as source:
            source.seek(max(0,old.offset-len(old.anchor))); rewritten=source.read(len(old.anchor))!=old.anchor
    if old and (rewritten or old.identity!=(st.st_dev,st.st_ino) or st.st_size<old.size or (st.st_mtime_ns!=old.mtime and (cls is Grid or st.st_size==old.size))):
        old.close(); old=None; _CACHE.pop(key,None)
    if old is None:
        if len(_CACHE)>=3: _CACHE.pop(next(iter(_CACHE))).close()
        old=cls(p); _CACHE[key]=old
    old.size=st.st_size; old.mtime=st.st_mtime_ns
    return old

class Trajectory:
    def __init__(self,p):
        self.path=p; s=p.stat(); self.identity=(s.st_dev,s.st_ino); self.size=s.st_size; self.mtime=s.st_mtime_ns
        self.temp=tempfile.TemporaryDirectory(prefix='physics-frames-'); self.db=sqlite3.connect(str(Path(self.temp.name)/'index.sqlite3'))
        self.db.execute('CREATE TABLE frames(id INTEGER PRIMARY KEY, offset INTEGER, lattice TEXT, cart INTEGER, step INTEGER)')
        self.anchor=b''; self.offset=0; self.n_frames=0; self.info=None; self.partial=False
    def close(self): self.db.close(); self.temp.cleanup()
    def scan(self,budget=.35):
        deadline=time.monotonic()+budget
        with self.path.open('rb') as f:
            f.seek(self.offset)
            while time.monotonic()<deadline:
                start=f.tell(); raw=f.readline(); line=raw.decode(errors='replace').strip()
                if not raw: break
                if not raw.endswith(b'\n'): f.seek(start); self.partial=True; break
                if not line: self.offset=f.tell(); continue
                if self.info and line.lower().startswith(('direct','cartesian')) and 'configuration' in line.lower():
                    position=f.tell(); complete=True
                    for _ in range(self.info['n_atoms']):
                        row=f.readline()
                        if not row.endswith(b'\n'): complete=False; break
                        if len(row.split())<3: raise ValueError('Truncated XDATCAR coordinate row at byte '+str(f.tell()-len(row)))
                        try:
                            values=[number(x.decode()) for x in row.split()[:3]]
                            if not all(np.isfinite(values)): raise ValueError()
                        except ValueError: raise ValueError('Invalid XDATCAR coordinates at byte '+str(f.tell()-len(row)))
                    if not complete: f.seek(start); self.partial=True; break
                    try: step=int(line.split('=')[-1])
                    except ValueError: step=self.n_frames+1
                    self.db.execute('INSERT INTO frames VALUES(?,?,?,?,?)',(self.n_frames,position,json.dumps(self.info['lattice'].tolist()),self.info['coordinate_scale'] if line.lower().startswith('c') else 0,step))
                    self.n_frames+=1; self.offset=f.tell(); self.partial=False
                else:
                    header=[raw]+[f.readline() for _ in range(6)]
                    lines=[part.decode(errors='replace') for part in header]
                    counts=lines[5].split()
                    if not all(t.isdigit() for t in counts):
                        counts=lines[6].split()
                    if counts and all(t.isdigit() for t in counts) and sum(map(int,counts))>20000:
                        raise ValueError('Trajectory exceeds 20,000 interactive atoms per frame.')
                    info=_parse_header(lines,0)
                    if info is None:
                        if f.tell()>=self.size: f.seek(start); self.partial=True; break
                        raise ValueError('Invalid XDATCAR header at byte '+str(start))
                    current,cursor=info
                    scale=number(lines[1].split()[0])
                    raw_lattice=np.array([[number(x) for x in row.split()[:3]] for row in lines[2:5]])
                    current['coordinate_scale']=scale if scale>0 else (abs(scale)/abs(np.linalg.det(raw_lattice)))**(1/3)
                    if not np.isfinite(current['lattice']).all() or abs(np.linalg.det(current['lattice']))<1e-12: raise ValueError('Invalid XDATCAR lattice.')
                    if current['n_atoms']>20000: raise ValueError('Trajectory exceeds 20,000 interactive atoms per frame.')
                    if self.info and current['species']!=self.info['species']: raise ValueError('Trajectory species change between frames.')
                    self.info=current
                    if cursor==6: f.seek(start+sum(map(len,header[:6])))
                    self.offset=f.tell()
            f.seek(max(0,self.offset-128));self.anchor=f.read(min(128,self.offset))
        self.db.commit()
        return self.offset/max(self.size,1)
    def frame(self,index):
        row=self.db.execute('SELECT offset,lattice,cart,step FROM frames WHERE id=?',(index,)).fetchone()
        if not row: raise ValueError('Frame has not been indexed yet.')
        position,lattice,cart,step=row; lattice=np.array(json.loads(lattice))
        with self.path.open('rb') as f:
            f.seek(position); coords=np.array([[number(x) for x in f.readline().decode().split()[:3]] for _ in self.info['species']])
        if not np.isfinite(coords).all(): raise ValueError('Trajectory contains non-finite coordinates.')
        if cart: coords=(coords*cart)@np.linalg.inv(lattice)
        return StructureData(lattice=lattice,species=self.info['species'],frac_coords=coords,comment=self.info['comment'],source='XDATCAR'),step

class Grid:
    def __init__(self,p):
        self.path=p; s=p.stat(); self.identity=(s.st_dev,s.st_ino); self.size=s.st_size; self.mtime=s.st_mtime_ns
        self.temp=tempfile.TemporaryDirectory(prefix='physics-grid-'); self.count=0
        with p.open('rb') as f:
            lines=[f.readline() for _ in range(6)]
            try: counts=[int(x) for x in lines[5].split()]
            except ValueError:
                lines.append(f.readline()); counts=[int(x) for x in lines[-1].split()]
            n=sum(counts)
            if n<1 or n>20000: raise ValueError('Grid structure must contain 1–20,000 interactive atoms.')
            lines.append(f.readline())
            if lines[-1].strip().lower().startswith(b's'): lines.append(f.readline())
            lines += [f.readline() for _ in range(n)]
            pos=Path(self.temp.name)/'POSCAR'; pos.write_bytes(b''.join(lines)); parsed=parse_poscar(pos)
            if not parsed.ok: raise ValueError('Invalid volumetric structure header.')
            self.structure=parsed.value
            if not np.isfinite(self.structure.lattice).all() or self.structure.volume < 1e-12:
                raise ValueError('Invalid volumetric lattice. Check the file header and cell volume.')
            for _ in range(100):
                raw=f.readline()
                if not raw.strip(): continue
                tokens=raw.split()
                if len(tokens)!=3 or not all(t.isdigit() for t in tokens): raise ValueError('Invalid volumetric grid dimensions.')
                self.shape=tuple(map(int,tokens)); break
            else: raise ValueError('No volumetric grid dimensions.')
            if min(self.shape)<1: raise ValueError('Grid dimensions must be positive.')
            self.offset=f.tell()
        self.total=math.prod(self.shape); self.kind=kind_for_filename(p.name)
        if self.total>self.size:
            raise ValueError('Volumetric grid is truncated. Wait until writing completes.')
        if self.total*8>shutil.disk_usage(self.temp.name).free:
            raise ValueError('Insufficient temporary disk space for this grid. Free space or set TMPDIR to a larger scratch directory.')
        self.values=np.memmap(Path(self.temp.name)/'values.bin',dtype='float64',mode='w+',shape=(self.total,))
        self.minimum=float('inf'); self.maximum=-float('inf'); self.sum=0.
    def close(self):
        if getattr(self,'values',None) is not None: self.values._mmap.close(); self.values=None
        self.temp.cleanup()
    def scan(self,budget=.35):
        deadline=time.monotonic()+budget
        factor=1. if self.kind in (FieldKind.ELF,FieldKind.POTENTIAL) else self.structure.volume
        with self.path.open('rb') as f:
            f.seek(self.offset)
            while self.count<self.total and time.monotonic()<deadline:
                # The final grid line can be followed by PAW augmentation: never parse it as density.
                # readlines(hint) still reads an arbitrarily long next line. Stop
                # immediately after the last voxel, including on sparse files.
                tokens=[]; remaining=self.total-self.count; consumed=0
                while consumed<256*1024 and len(tokens)<remaining:
                    line=f.readline(1024**2)
                    if not line: raise ValueError('Volumetric grid is truncated; wait until writing completes.')
                    if len(line)==1024**2 and not line.endswith(b'\n'):
                        raise ValueError('Oversized grid row. Verify this is a VASP text grid.')
                    consumed+=len(line)
                    tokens.extend(line.split()[:remaining-len(tokens)])
                values=np.asarray([number(t.decode()) for t in tokens],dtype=float)/factor
                if not len(values) or not np.isfinite(values).all(): raise ValueError('Invalid numeric values in volumetric grid.')
                self.values[self.count:self.count+len(values)]=values; self.count+=len(values); self.offset=f.tell()
                self.minimum=min(self.minimum,float(values.min())); self.maximum=max(self.maximum,float(values.max())); self.sum+=float(values.sum())
        return self.count/self.total
    def field(self):
        return VolumetricField(self.structure,self.values.reshape(self.shape,order='F'),kind=self.kind,source_file=self.path.name)
    def suggested(self):
        sample=self.values[::max(1,self.total//100000)]
        if self.kind.bounded_range:return .5
        return float(np.percentile(np.abs(sample),99)*.5 if self.kind.is_signed else np.percentile(sample,92))

def load_md(path,frame,pack):
    p=Path(path)
    if not (p/'XDATCAR').is_file():
        raise ValueError('XDATCAR is missing. Select an MD folder containing a trajectory.')
    d=reader(p/'XDATCAR',Trajectory); progress=d.scan()
    if not d.n_frames:
        if d.partial or d.offset>=d.size:
            raise ValueError('No complete XDATCAR frames. Check the trajectory header or retry after writing finishes.')
        return {'loading':True,'progress':progress,'message':'Indexing complete trajectory frames…'}
    frame=min(max(0,int(frame)),d.n_frames-1); s,step=d.frame(frame)
    tags=incar(small_text(p/'INCAR'))[0]
    try:
        stride=max(1,int(tags.get('NBLOCK','1')))
    except ValueError:
        stride=1
    m=monitor(str(p),record=False)
    rows=m['energy']
    try:
        # For a relaxation, POTIM is a step-width parameter and has no
        # interpretation as elapsed physical time.
        md=tags.get('IBRION')=='0' or any('T' in r for r in rows)
        dt=number(tags['POTIM']) if md else None
        if dt is not None and (not np.isfinite(dt) or dt<=0):
            dt=None
    except (KeyError,ValueError):
        dt=None
    times=[(r['step']-1)*dt/1000 if dt else r['step'] for r in rows]
    series={}
    for tag,name,unit in [('T','Temperature','K'),('F','Potential energy','eV'),('E','Total energy','eV'),('EK','Kinetic energy','eV')]:
        if rows and all(tag in r for r in rows): series[tag]={'name':name,'unit':unit,'values':[r[tag] for r in rows]}
    issues=[]
    if d.partial:
        issues.append({'message':'Only complete frames are indexed. The partial final frame will be retried.'})
    if rows and rows[0]['step']>1:
        issues.append({'message':f"Showing the most recent {len(rows)} recorded steps. Frame navigation covers the full indexed trajectory."})
    return {
        'n_frames':d.n_frames,'frame':frame,'n_atoms':s.n_atoms,'timestep':dt,
        'duration_ps':d.n_frames*dt*stride/1000 if dt else None,
        'stride':stride,'frame_time':frame*stride*dt/1000 if dt else frame*stride+1,
        'time_unit':'ps' if dt else 'step', 'times':times,'ensemble':describe_ensemble(tags),
        'target_temperature':target_temperature(tags),'series':series,'structure':pack(s),
        'sources':[name for name in ('XDATCAR','INCAR',m['energy_source']) if name and (p/name).is_file()],
        'issues':issues,'indexing':progress<1 and not d.partial,'progress':progress,
        'streamed':True,'configuration':step,
    }

def eigenval(p):
    """Read one k-point block at a time, retaining only numeric eigenvalues."""
    from vasp_analyzer.models.bands import BandData
    from vasp_analyzer.core.errors import Issue,Severity
    with Path(p).open() as f:
        header=[f.readline() for _ in range(6)]
        dims=header[5].split()
        if len(dims)<3 or not header[0].split(): raise ValueError('EIGENVAL header is incomplete.')
        ne=number(dims[0]); nk,nb=map(int,dims[1:3]); ni=int(header[0].split()[0])
        if min(nk,nb)<1: raise ValueError('EIGENVAL has no eigenvalues.')
        if nk*nb>1000000: raise ValueError('This EIGENVAL exceeds one million plotted band points. Use a smaller band/path selection for an interactive view; the source file was not loaded into memory.')
        points=[]; weights=[]; energies=[]; occupations=[]; nspin=None
        for _ in range(nk):
            line=f.readline()
            while line and not line.strip(): line=f.readline()
            if not line: break
            k=[number(x) for x in line.split()]
            if len(k)!=4 or not np.isfinite(k).all(): raise ValueError('Invalid EIGENVAL k-point row.')
            rows=[]
            for b in range(nb):
                row=f.readline().split()
                if not row: break
                if int(row[0])!=b+1 or len(row) not in (3,5): raise ValueError('Invalid EIGENVAL band row.')
                spin=2 if len(row)==5 else 1
                if nspin is not None and spin!=nspin: raise ValueError('Inconsistent EIGENVAL spin columns.')
                nspin=spin; rows.append([number(x) for x in row[1:]])
            if len(rows)!=nb:break
            values=np.array(rows)
            if not np.isfinite(values).all(): raise ValueError('Non-finite EIGENVAL values.')
            points.append(k[:3]);weights.append(k[3]);energies.append(values[:,:nspin]);occupations.append(values[:,nspin:])
    if not points:raise ValueError('No complete EIGENVAL k-points.')
    issues=[]
    if len(points)<nk:issues=[Issue(code='eigenval_truncated',message=f'EIGENVAL is incomplete: {len(points)} of {nk} k-points.',severity=Severity.WARNING,source='EIGENVAL')]
    return BandData(kpoints=np.array(points),weights=np.array(weights),energies=np.array(energies).transpose(2,0,1),occupations=np.array(occupations).transpose(2,0,1),n_electrons=ne,n_ions=ni),issues

def slice_view(field,axis,fraction):
    """Bound the display slice, retaining original voxel positions in skew cells."""
    from vasp_analyzer.services.volumetric import SliceData,_plane_basis,AXIS_NAMES
    other=[i for i in range(3) if i!=axis]; position=(fraction%1)*field.shape[axis];index=int(position);weight=position-index
    selections=[slice(None)]*3;selections[axis]=index
    plane=field.values[tuple(selections)]
    u=np.arange(0,plane.shape[0],max(1,int(np.ceil(plane.shape[0]/400))))
    v=np.arange(0,plane.shape[1],max(1,int(np.ceil(plane.shape[1]/400))))
    selections[axis]=(index+1)%field.shape[axis]
    values=(1-weight)*plane[np.ix_(u,v)]+weight*field.values[tuple(selections)][np.ix_(u,v)]
    eu=np.append(u/plane.shape[0],1.);ev=np.append(v/plane.shape[1],1.)
    gu,gv=np.meshgrid(eu,ev,indexing='ij');e1,e2=_plane_basis(field.lattice,axis)
    cart=gu[...,None]*field.lattice[other[0]]+gv[...,None]*field.lattice[other[1]]
    return SliceData(values,cart@e1,cart@e2,axis,fraction%1,(fraction%1)*float(np.linalg.norm(field.lattice[axis])),f'{AXIS_NAMES[other[0]]} (Å)',f'{AXIS_NAMES[other[1]]} (Å)'),values.shape!=plane.shape

def close_readers():
    for obj in list(_CACHE.values()):
        try:obj.close()
        except Exception:pass
    _CACHE.clear()

import atexit
atexit.register(close_readers)
