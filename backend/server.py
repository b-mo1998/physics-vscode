"""Physics IDE scientific adapter. Private JSON-lines RPC over stdio; no sockets.

Based on VASP Analyzer 76892bc (MIT), with local parser fixes documented
at the affected sources. Numerical data stays on the workspace host.
"""
from __future__ import annotations
import contextlib
import dataclasses
import enum
import hashlib
import json
import math
import os
import stat
from pathlib import Path
import sys
import tempfile
from collections import OrderedDict

sys.path.insert(0, str(Path(__file__).parent / 'vendor'))
import numpy as np
import workflows
import streaming
import projections
from discovery import discover_with_layout
from vasp_analyzer.services.layout import resolve_layout, BAND_ALIASES, MD_ALIASES, NEB_ALIASES
from vasp_analyzer.services import phonon
from vasp_analyzer.models.files import VASP_ROLES, WANNIER_ROLES
from vasp_analyzer.models.capabilities import Capability
from vasp_analyzer.parsers.poscar import parse_poscar
from vasp_analyzer.models.editable import EditableStructure
from vasp_analyzer.services.bonds import build_sites_and_bonds, unit_cell_edges
from vasp_analyzer.services.symmetry import analyse
from vasp_analyzer.services.supercell import build_supercell
from vasp_analyzer.services.kpath import build_kpath
from vasp_analyzer.parsers.kpoints import parse_kpoints
from vasp_analyzer.parsers.doscar import parse_doscar, peek_doscar_header
from vasp_analyzer.services.phonon import phonon_root, load_phonons, mode_displacements
from vasp_analyzer.services.neb import load_neb_path
from vasp_analyzer.parsers.chgcar import peek_volumetric_structure
from vasp_analyzer.services.volumetric import planar_average
from vasp_analyzer.services.isosurface import extract_isosurface, suggested_subsample
from vasp_analyzer.ui.pages.structure.export import save_poscar, save_cif

MAX_FILE = 512 * 1024**2
MAX_RESPONSE = 32 * 1024**2
CACHE = OrderedDict()

def clean(v):
    if isinstance(v, np.ndarray):
        if np.iscomplexobj(v): return {'real': clean(v.real), 'imag': clean(v.imag)}
        return clean(v.tolist())
    if isinstance(v, np.generic): return clean(v.item())
    if dataclasses.is_dataclass(v): return {f.name: clean(getattr(v, f.name)) for f in dataclasses.fields(v)}
    if isinstance(v, dict): return {str(k.value if isinstance(k, enum.Enum) else k): clean(x) for k, x in v.items()}
    if isinstance(v, (tuple, list, set)): return [clean(x) for x in v]
    if isinstance(v, enum.Enum): return v.value
    if isinstance(v, Path): return str(v)
    if isinstance(v, float) and not math.isfinite(v): return None
    return v

_CALC_NAMES = {role.filename.lower() for role in VASP_ROLES} | {'neb.dat', 'nebef.dat', 'spline.dat'}
_WANNIER_SUFFIXES = tuple(r.filename[len('wannier90'):] for r in WANNIER_ROLES)
_FIELD_NAMES = {'chgcar', 'chg', 'elfcar', 'locpot', 'parchg'}
_PHONON_NAMES = set(phonon.BAND_FILES + phonon.MESH_FILES + phonon.DOS_FILES +
                    phonon.PROJECTED_DOS_FILES + phonon.META_FILES + phonon.FORCE_FILES +
                    ('POSCAR', 'POSCAR-unitcell', 'SPOSCAR'))

def _stamp(s):
    return s.st_dev, s.st_ino, s.st_ctime_ns, s.st_mtime_ns, s.st_size

def fingerprint(root, *, phonons=False):
    """Check only loader inputs. Never traverse unrelated runs during streaming.

    Follow project aliases and numbered images even when symlinked. Depth is
    fixed by the layout, so a link back to the parent cannot cause a cycle.
    Phonopy has its own resolved root and allows data in direct child folders.
    """
    out=[]
    def scan(directory, kind):
        with os.scandir(directory) as entries:
            for entry in entries:
                name=entry.name.lower()
                child=None
                if kind in ('phonon','supplement'):
                    relevant=entry.name in _PHONON_NAMES
                    if kind=='phonon' and not name.startswith('.'):
                        child='supplement'
                elif kind=='image':
                    relevant=name in ('poscar','contcar','outcar')
                else:
                    relevant=(name in _CALC_NAMES or name.endswith(_WANNIER_SUFFIXES) or
                              name.partition('.')[0] in _FIELD_NAMES)
                    if kind=='root' and name in BAND_ALIASES + MD_ALIASES + NEB_ALIASES:
                        child='neb' if name in NEB_ALIASES else 'calculation'
                    elif kind in ('root','neb') and len(name)<=3 and name.isdecimal():
                        child='image'
                try:
                    if child and entry.is_dir():
                        # Empty image folders also affect the image count.
                        out.append((entry.path,))
                        scan(entry.path,child)
                    elif relevant:
                        s=entry.stat()
                        if stat.S_ISREG(s.st_mode):
                            out.append((entry.path,*_stamp(s)))
                except (FileNotFoundError,NotADirectoryError):
                    continue  # Dangling links or files removed between list and stat.
                except OSError as exc:
                    out.append((entry.path,'unreadable',exc.errno))
    scan(root,'phonon' if phonons else 'root')
    return tuple(sorted(out))

def cached(key, loader):
    if key in CACHE:
        CACHE.move_to_end(key); return CACHE[key]
    value=loader()
    CACHE[key]=value
    # Strict entry cap; large arrays are indexed or stored separately on disk.
    while len(CACHE)>4: CACHE.popitem(last=False)
    return value

def parsed(result):
    if not result.ok:
        raise ValueError('; '.join(i.message for i in result.issues) or 'No readable scientific data')
    return result.value, result.issues

def bounded(path):
    if path is None: raise ValueError('Required source file was not found.')
    if path.stat().st_size>MAX_FILE:
        raise ValueError('This input is too large for an in-memory structure reader. Large trajectory, density, eigenvalue and projection files use dedicated streaming readers.')
    return path

def calculation(path):
    p=Path(path).resolve()
    if not p.is_dir(): raise ValueError('Calculation folder does not exist.')
    return cached(('discover',str(p),fingerprint(p)),lambda:discover_with_layout(p,resolve_layout(p)))

def require(c, cap):
    cap=Capability(cap)
    if not c.can(cap): raise ValueError(c.why_not(cap) or f'{cap.value} is unavailable.')

def structure(c):
    require(c,'structure')
    for role in ('poscar','contcar','chgcar','chg','elfcar','locpot'):
        p=c.index.path_for(role)
        if p:
            if role in ('poscar','contcar'): return parsed(parse_poscar(bounded(p)))[0]
            s=peek_volumetric_structure(p)
            if s is not None: return s
    if c.volumetric_sources:
        s=peek_volumetric_structure(c.volumetric_sources[0].path)
        if s is not None: return s
    raise ValueError('No readable structure found.')

def pack_structure(s, bonds=True):
    if s.n_atoms>20000: raise ValueError('Structure exceeds the 20,000 atom interactive limit.')
    if not np.isfinite(s.lattice).all() or s.volume<1e-12 or not np.isfinite(s.frac_coords).all():
        raise ValueError('Invalid structure. Check lattice vectors, scale and coordinates before rendering.')
    analyse(s)
    data=clean(s)
    data.update(cart_coords=clean(s.cart_coords),n_atoms=s.n_atoms,formula=s.formula,
                full_formula=s.full_formula,volume=s.volume,parameters=s.lattice_parameters,
                angles=s.lattice_angles,edges=clean(unit_cell_edges(s.lattice)))
    if bonds:
        rendered=build_sites_and_bonds(s)
        data['sites']=clean(rendered.sites); data['bonds']=clean(rendered.bonds)
    return data

def discover(path):
    c=calculation(path)
    files={}
    for index in (c.index,c.md_index,c.neb_index):
        for key,e in index.entries.items():
            if e.exists and e.path:
                files.setdefault(str(e.path),{'name':e.path.name,'path':str(e.path),'bytes':e.size,'role':key,'usable':e.usable})
    return {'name':c.name,'directory':str(c.directory),'opened_directory':str(c.display_directory),
            'metadata':clean(c.metadata),'capabilities':clean(c.capabilities),
            'issues':clean(c.issues),'files':list(files.values()),
            'volumetric_sources':clean(c.volumetric_sources),'phonons':phonon_root(Path(path)) is not None,
            'md_directory':str(c.md_directory),'neb_directory':str(c.neb_directory)}

def density_of_states(c):
    require(c,'dos')
    path=c.index.path_for('doscar')
    header=peek_doscar_header(path)
    if header is None or header.n_points>250000:
        raise ValueError('Check DOSCAR. Its total DOS grid must have at most 250,000 points for display.')
    d,issues=parsed(parse_doscar(path))
    if not (np.isfinite(d.total).all() and np.isfinite(d.energies).all() and np.all(np.diff(d.energies)>0)):
        raise ValueError('DOSCAR contains non-finite values or an invalid energy grid. Verify that the file is complete.')
    return d,issues

def band_data(c,s):
    """Return measured values and a verified plot axis, without loading projections."""
    p=c.index.path_for('eigenval')
    b,issues=cached(('eigenval',str(p),_stamp(p.stat())),lambda:streaming.eigenval(p))
    messages=clean(issues)
    spec=None
    if c.index.path_for('kpoints'):
        r=parse_kpoints(c.index.path_for('kpoints')); spec=r.value if r.ok else None
        if spec and spec.is_line_mode:
            n=spec.n_divisions
            with c.index.path_for('kpoints').open() as source:
                mode=[next(source,'') for _ in range(4)][3].strip().lower()
            coords=spec.path_coords
            matched=(mode.startswith('r') and n>=2 and len(coords)%2==0 and n*len(coords)//2==b.n_kpoints)
            if matched:
                for i in range(0,len(coords),2):
                    expected=np.linspace(coords[i],coords[i+1],n)
                    actual=b.kpoints[i//2*n:(i//2+1)*n]
                    if not np.allclose(expected,actual,rtol=0,atol=2e-5):
                        matched=False
                        break
            if not matched:
                spec=None
                messages.append({'message':'Could not verify KPOINTS against the EIGENVAL path. Showing k-point indices. Check reciprocal coordinates, path sampling and file completeness.'})
    build_kpath(b,spec,s)
    fermi=c.metadata.e_fermi
    gap=None
    if fermi is not None and not issues:
        # A band crossing EF can make discrete mesh spacing look like a gap.
        below=b.energies <= fermi.value + 1e-6
        if not np.any(below.any(axis=1) & ~below.all(axis=1)):
            gap=b.band_gap(fermi.value)
    return b,spec,gap,messages

def bands(c,**params):
    require(c,'bands')
    s=structure(c) if c.can(Capability.STRUCTURE) else None
    b,spec,gap,issues=band_data(c,s)
    fermi=c.metadata.e_fermi
    # Polling PROCAR must not repeatedly serialize the entire EIGENVAL/DOSCAR.
    projection=None
    if params.get('projection'):
        if not c.index.path_for('procar'): raise ValueError('Matching PROCAR is missing. Check the atom and band counts.')
        projection=projections.project(c.index.path_for('procar'),b,s,params['projection'])
        if projection.get('loading'): return projection
    result={'energies':clean(b.energies),'x':clean(b.x()),'labels':clean(b.labels),
            'segment_breaks':b.segment_breaks,'line_mode':b.is_line_mode,'x_title':b.x_axis_title,
            'fermi':clean(fermi),'gap':clean(gap),'n_bands':b.n_bands,'n_kpoints':b.n_kpoints,
            'source':'EIGENVAL','issues':clean(issues),'dos':None}
    if c.can(Capability.DOS):
        try:
            d,di=density_of_states(c)
            result['dos']=clean(d); result['issues']+=clean(di)
        except (ValueError,OSError) as exc:
            result['issues'].append({'message':str(exc)})
    result['projection_available']=bool(c.index.path_for('procar'))
    result['elements']=sorted(set(s.species)) if s else []
    result['n_atoms']=s.n_atoms if s else 0
    result['wannier_available']=bool(c.index.path_for('w90_band_dat'))
    if projection: result['projection']=projection
    if params.get('wannier'): result['wannier']=projections.wannier(c,b,s,spec)
    return result

def compare(path):
    """Read one calculation at a time. Opening a comparison never creates history."""
    c=calculation(path)
    notices=[i.message for i in c.issues]
    monitor=workflows.monitor(c.directory,record=False,trust_outcar=c.index.has('outcar'))
    progress=min((r['progress'] for r in monitor['sources'].values() if not r.get('partial')),default=1)
    if progress<1:
        return {'loading':True,'progress':progress}
    notices.extend(monitor['notices'])
    if any(r.get('partial') for r in monitor['sources'].values()):
        notices.append('An unfinished output line was excluded. Refresh after VASP finishes writing.')
    if not monitor['completion_footer'] and monitor['energy']:
        notices.append('No VASP completion footer. Energy and forces reflect the latest complete records.')
    fermi=c.metadata.e_fermi
    s=structure(c) if c.can(Capability.STRUCTURE) else None
    rows=[{'step':r['step'],'F':r['F']} for r in monitor['energy'] if 'F' in r]
    result={
        'name':c.name, 'path':str(c.display_directory), 'directory':str(c.directory),
        'formula':s.full_formula if s else None, 'atoms':s.n_atoms if s else None,
        'energy':rows[-1]['F'] if rows else None, 'energy_source':monitor['energy_source'],
        'gap':None, 'fermi':fermi.value if fermi else None, 'fermi_source':fermi.source if fermi else None,
        'max_force':monitor['forces'][-1]['maximum'] if monitor['forces'] else None,
        'elapsed_s':monitor['elapsed_s'], 'converged':monitor['ionic_converged'] or None,
        'bands':None, 'dos':None, 'convergence':rows, 'notices':notices,
    }
    if c.can(Capability.BANDS):
        try:
            b,_,gap,messages=band_data(c,s)
            result['gap']=gap.gap if gap else None
            notices.extend(item['message'] for item in messages)
            # Include both sampled coordinates and the dimensional x axis.
            # Matching label names alone does not imply equivalent paths.
            axis=np.column_stack([b.kpoints,b.x()]).round(7)
            axis[axis==0]=0.0
            path_hash=hashlib.sha256(axis.tobytes()+b.x_axis_title.encode()).hexdigest()
            if b.energies.size<=500000 and b.n_kpoints<=100000:
                result['bands']={'energies':b.energies.tolist(),'x':b.x().tolist(),'labels':clean(b.labels),
                                 'segment_breaks':b.segment_breaks,'line_mode':b.is_line_mode,
                                 'x_title':b.x_axis_title,'path_hash':path_hash}
            else:
                notices.append('Band overlay exceeds 500,000 eigenvalues or 100,000 k-points. Open Bands for the individual run.')
        except (ValueError,OSError,IndexError) as exc:
            notices.append(f'Bands unavailable. {exc}')
    if c.can(Capability.DOS):
        try:
            d,issues=density_of_states(c)
            notices.extend(i.message for i in issues)
            result['dos']={'energies':d.energies.tolist(),'total':d.total.tolist()}
        except (ValueError,OSError) as exc:
            notices.append(f'DOS unavailable. {exc}')
    if c.is_empty and not s and not rows:
        notices.append('No calculation data found. Choose the folder that contains VASP inputs or outputs.')
    return result

def get_dataset(c,kind):
    p=c.display_directory
    root=(phonon_root(p) or p) if kind=='phonons' else c.neb_directory
    key=(kind,str(root),fingerprint(root,phonons=kind=='phonons'))
    def load():
        if kind=='neb':
            require(c,'neb_path'); return parsed(load_neb_path(c.neb_directory))
        if kind=='phonons': return parsed(load_phonons(root))
        raise ValueError('Unknown dataset')
    return cached(key,load)

def load_page(path,page,**params):
    c=calculation(path)
    if page=='structure':
        s=structure(c)
        repeats=params.get('repeats',[1,1,1])
        if len(repeats)!=3 or any(type(n)!=int or not 1<=n<=8 for n in repeats): raise ValueError('Supercell repeats must be integers from 1 to 8.')
        if s.n_atoms*np.prod(repeats)>20000: raise ValueError('Supercell exceeds 20,000 atoms.')
        return pack_structure(build_supercell(s,*repeats))
    if page=='bands': return bands(c,**params)
    if page=='md': return streaming.load_md(c.md_directory,params.get('frame',0),pack_structure)
    if page=='dos':
        return clean(density_of_states(c)[0])
    if page in ('neb','phonons'):
        d,issues=get_dataset(c,page)
        if page=='neb':
            frame=int(params.get('frame',0))
            if not 0<=frame<d.n_images: raise ValueError('Image outside the NEB path.')
            meta=clean(d)
            for im in meta['images']: im.pop('structure',None)
            notes=clean(issues)
            incompatible=any(i.code in ('neb_image_atom_mismatch','neb_image_species_mismatch') for i in issues)
            if (d.n_movable is not None and d.n_images!=d.n_movable+2) or [int(i.folder) for i in d.images]!=list(range(d.n_images)):
                incompatible=True
                notes.append({'message':'Incomplete NEB path. Check the numbered image folders and INCAR IMAGES before interpreting the barrier.'})
            meta.update(frame=frame,n_images=d.n_images,barrier=None if incompatible else d.forward_barrier,
                        structure=pack_structure(d.images[frame].structure) if d.images[frame].structure else None,
                        issues=notes)
            return meta
        q=int(params.get('q',0)); branch=int(params.get('branch',0))
        if d.bands and not (0<=q<d.n_qpoints and 0<=branch<d.n_branches): raise ValueError('Mode index is outside available data.')
        frames=mode_displacements(d,q,branch,np.linspace(0,2*np.pi,32,endpoint=False),amplitude=float(params.get('amplitude',0.25))) if d.has_eigenvectors else None
        return {'frequencies':clean(d.frequency_matrix),'distances':clean(d.distances),
                'labels':clean(d.labelled_qpoints()),'dos':clean(d.dos),'n_branches':d.n_branches,
                'n_qpoints':d.n_qpoints,'imaginary_count':d.imaginary_count(),'sources':d.source_files,
                'structure':pack_structure(d.structure) if d.structure else None,'frames':clean(frames),
                'q':q,'branch':branch,'has_eigenvectors':d.has_eigenvectors,'issues':clean(issues)}
    if page=='charge':
        require(c,'charge_density')
        sources=c.volumetric_sources
        index=int(params.get('source_index',0))
        if not 0<=index<len(sources): raise ValueError('Volumetric source is unavailable.')
        p=sources[index].path
        grid=streaming.reader(p,streaming.Grid); progress=grid.scan()
        if progress<1: return {'loading':True,'progress':progress,'message':'Streaming density grid to temporary disk storage…'}
        field=grid.field(); issues=[]
        axis=int(params.get('axis',2)); fraction=float(params.get('fraction',0.5))
        if axis not in (0,1,2) or not 0<=fraction<=1: raise ValueError('Invalid slice position.')
        iso=float(params.get('isovalue',grid.suggested()))
        if not math.isfinite(iso): raise ValueError('Isovalue must be finite.')
        mesh=extract_isosurface(field,iso,subsample=suggested_subsample(field),max_points=250000)
        sl,slice_reduced=streaming.slice_view(field,axis,fraction); x,y=planar_average(field,axis)
        return {'structure':pack_structure(grid.structure),'shape':field.shape,'minimum':grid.minimum,
                'maximum':grid.maximum,'mean':grid.sum/grid.total,'units':field.kind.units,'label':field.kind.label,
                'integration':{'integral':grid.sum*field.voxel_volume}, 'slice':clean(sl),'average':{'x':clean(x),'y':clean(y)},
                'mesh':clean(mesh),'isovalue':iso,'render_reduced':True,
                'source':p.name,'slice_reduced':slice_reduced,'streamed':True,'issues':clean(issues)+([{'message':'The displayed slice is sampled to at most 400 × 400 pixels. Integration and planar averages use the full grid.'}] if slice_reduced else [])}
    raise ValueError('Unknown scientific workspace')

def text_structure(text):
    if not isinstance(text,str) or len(text)>4*1024**2: raise ValueError('POSCAR text exceeds the 4 MiB editor limit.')
    with tempfile.TemporaryDirectory() as t:
        p=Path(t)/'POSCAR'; p.write_text(text)
        s,_=parsed(parse_poscar(p))
    if s.n_atoms>20000: raise ValueError('Structure exceeds 20,000 atoms.')
    return s

def valid_coords(value):
    v=np.asarray(value,dtype=float)
    if v.shape!=(3,) or not np.isfinite(v).all(): raise ValueError('Enter three finite coordinates.')
    return v

def edit(text,operation='inspect',**params):
    s=text_structure(text); m=EditableStructure.from_structure(s)
    indices=params.get('indices',[])
    if not isinstance(indices,list) or any(type(i)!=int or not 0<=i<m.n_atoms for i in indices): raise ValueError('Invalid atom selection.')
    def frac():
        v=valid_coords(params.get('coords'))
        return m.to_fractional(v) if params.get('cartesian') else v
    if operation=='move': m=m.with_coords(indices,np.tile(frac(),(len(indices),1)))
    elif operation=='translate': m=m.translated(indices,frac())
    elif operation=='add':
        from pymatgen.core import Element
        symbol=str(params.get('symbol','')).strip(); Element(symbol)
        m,_=m.with_atom_added(symbol,frac())
    elif operation=='delete': m=m.with_atoms_removed(indices)
    elif operation=='duplicate': m,_=m.with_atoms_duplicated(indices,frac())
    elif operation=='fix': m=m.with_selective(indices,np.array([False,False,False]))
    elif operation=='free': m=m.with_selective(indices,np.array([True,True,True]))
    elif operation=='species':
        from pymatgen.core import Element
        symbol=str(params.get('symbol','')).strip(); Element(symbol)
        m=m.copy()
        for i in indices: m.species[i]=symbol
    elif operation=='wrap': m=m.wrapped()
    elif operation=='center': m=m.centred()
    elif operation=='sort': m=m.sorted_by_element()
    elif operation=='supercell':
        repeats=params.get('repeats',[1,1,1])
        if len(repeats)!=3 or any(type(n)!=int or not 1<=n<=8 for n in repeats): raise ValueError('Supercell repeats must be integers from 1 to 8.')
        if m.n_atoms*np.prod(repeats)>20000: raise ValueError('Supercell exceeds 20,000 atoms.')
        m=EditableStructure.from_structure(build_supercell(m.to_structure(),*repeats))
    elif operation not in ('inspect','export'): raise ValueError('Unknown structure edit.')
    if not m.n_atoms and operation!='inspect': raise ValueError('A saved POSCAR must contain at least one atom.')
    result=m.to_structure()
    with tempfile.TemporaryDirectory() as t:
        p=Path(t)/'POSCAR'; save_poscar(result,p); output=p.read_text()
        # Exporter groups species. Read its output so renderer/table indices
        # always refer to the exact authoritative text being committed.
        result,_=parsed(parse_poscar(p))
        if params.get('format')=='cif':
            result.space_group_symbol=None; result.space_group_number=None
            save_cif(result,p); output=p.read_text()
        elif params.get('format')=='xyz':
            lattice=' '.join(f'{x:.16g}' for x in result.lattice.flat)
            output=f'{result.n_atoms}\nLattice="{lattice}" Properties=species:S:1:pos:R:3 pbc="T T T"\n'
            output+='\n'.join(el+' '+' '.join(f'{x:.16g}' for x in xyz) for el,xyz in zip(result.species,result.cart_coords))+'\n'
    inspected=s if operation=='inspect' else result
    data=pack_structure(inspected)
    data['text']=text if operation=='inspect' else output
    em=EditableStructure.from_structure(inspected)
    data['overlaps']=clean(em.close_pairs(0.5)) if em.n_atoms<4000 else []
    return data

def dispatch(method,p):
    if method=='compare': return compare(**p)
    if method=='validate': return workflows.validate(**p)
    if method=='propose': return workflows.proposal(**p)
    if method=='monitor': return workflows.monitor(**p)
    if method=='history': return workflows.history(**p)
    if method=='input_fingerprint': return {k:v['sha256'] for k,v in workflows.inputs(p['path']).items()}
    if method=='health':
        import spglib, pymatgen.core, scipy, monty
        from pymatgen.symmetry.analyzer import SpacegroupAnalyzer
        return {'version':'0.6.0','python':sys.version.split()[0],'core':'vasp-analyzer 76892bc','qt_loaded':any(k.startswith('PySide6') for k in sys.modules)}
    if method=='discover': return discover(**p)
    if method=='load': return load_page(**p)
    if method=='edit': return edit(**p)
    if method=='clear':
        CACHE.clear()
        workflows._READERS.clear()
        streaming.close_readers()
        for projection in projections._READERS.values():
            projection.stream.close()
        projections._READERS.clear()
        return True
    raise ValueError('Unsupported scientific operation')

def main():
    for line in sys.stdin:
        request={}
        try:
            if len(line)>8*1024**2: raise ValueError('Request exceeds 8 MiB limit.')
            request=json.loads(line)
            # Any incidental parser output belongs in stderr, never in RPC.
            with contextlib.redirect_stdout(sys.stderr): result=dispatch(request['method'],request.get('params',{}))
            response=json.dumps({'id':request.get('id'),'result':clean(result)},allow_nan=False,separators=(',',':'))
            if len(response)>MAX_RESPONSE: raise ValueError('Visualization exceeds the 32 MiB response limit; choose a smaller dataset.')
        except Exception as exc:
            response=json.dumps({'id':request.get('id'),'error':{'message':str(exc),'type':type(exc).__name__}})
        print(response,flush=True)

if __name__=='__main__':
    import signal
    signal.signal(signal.SIGTERM,lambda *_:sys.exit(0))
    main()
