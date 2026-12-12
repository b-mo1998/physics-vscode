"""Auditable calculation workflows. No shell execution or automatic input edits."""
from __future__ import annotations
import hashlib, json, re, sqlite3, stat, time
from pathlib import Path
from collections import deque
from contextlib import closing
import numpy as np
from vasp_analyzer.parsers.poscar import parse_poscar
from vasp_analyzer.parsers.kpoints import parse_kpoints
from vasp_analyzer.parsers.chgcar import peek_volumetric_structure

NUMBER = r'[-+]?(?:\d+\.?\d*|\.\d+)(?:[EeDd][-+]?\d+)?'
def number(s): return float(s.replace('D','E').replace('d','e'))
def root(path):
    p=Path(path).resolve()
    if not p.is_dir(): raise ValueError('Calculation folder does not exist.')
    return p

def small_text(p):
    if not p.exists(): return ''
    if p.stat().st_size>4*1024**2: raise ValueError(f'{p.name} exceeds the 4 MiB input editor limit.')
    # Preserve CRLF so the hash matches the text held by the native editor.
    with p.open(encoding='utf-8-sig', errors='replace', newline='') as source:
        return source.read()

def digest(text): return hashlib.sha256(text.encode()).hexdigest()

def incar(text):
    tags={}; duplicates=[]; malformed=[]
    for line,raw in enumerate(text.splitlines(),1):
        for statement in re.split('[#!]',raw,maxsplit=1)[0].split(';'):
            if not statement.strip(): continue
            if '=' not in statement: malformed.append(line); continue
            k,v=statement.split('=',1); k=k.strip().upper(); v=v.strip()
            if not k or not v: malformed.append(line)
            if k in tags: duplicates.append(k)
            tags[k]=v
    return tags,sorted(set(duplicates)),sorted(set(malformed))

def neb_images(tags, folder):
    """Only treat IMAGES as an NEB path when NEB markers are present."""
    if not ('SPRING' in tags or 'LCLIMB' in tags or (folder/'00').is_dir()):
        return []
    try:
        count=int(tags.get('IMAGES','0'))
    except ValueError:
        return []
    if not 1 <= count <= 998:
        return []
    return [f'{i:02d}' for i in range(count+2)]

def validate(path, inspect_potcar=True):
    p=root(path); text=small_text(p/'INCAR'); tags,duplicates,malformed=incar(text); issues=[]
    def add(code,message,severity='warning',edits=None):
        ref=code.removeprefix('missing_').split('_')[0]
        issues.append({'code':code,'message':message,'severity':severity,'edits':edits or {},'source':'https://vasp.at/wiki/'+ref})
    def val(k,default=None):
        try:
            value=number(tags[k].split()[0]); return value if np.isfinite(value) else default
        except (KeyError,ValueError,IndexError): return default
    def yes(k): return tags.get(k,'').strip('.').upper() in ('T','TRUE')
    images=neb_images(tags,p)
    # Agent requests must neither open POTCAR nor follow links to library files.
    for name in (('INCAR','POSCAR','POTCAR') if inspect_potcar else ('INCAR','POSCAR')):
        if images and (name=='POSCAR' or (name=='POTCAR' and all(
                (p/image/name).is_file() and (p/image/name).stat().st_size for image in images[1:-1]))):
            continue
        if not (p/name).is_file() or not (p/name).stat().st_size: add('missing_'+name,f'{name} is missing or empty. Supply the intended calculation input.','error')
    if not (p/'KPOINTS').is_file() and 'KSPACING' not in tags:
        add('KPOINTS_missing','No KPOINTS or explicit KSPACING. VASP uses its default spacing. Check the intended k-point density before submitting.')
    if (p/'KPOINTS').is_file() and 'KSPACING' in tags:
        add('KSPACING_ignored','KPOINTS takes precedence over KSPACING. Confirm that this file describes the intended sampling.')
    for k in duplicates: add(k+'_duplicate',f'{k} occurs more than once. Resolve the conflicting assignments explicitly.','error')
    if malformed: add('INCAR_syntax','Unparsed INCAR statements on lines '+', '.join(map(str,malformed))+'. Review their syntax.','error')
    for k in ('ENCUT','EDIFF','SIGMA','POTIM','KSPACING','EDIFFG'):
        if k not in tags: continue
        if val(k) is None:
            add(k+'_range',f'{k} must be a finite number. Check its INCAR value.','error')
        elif k!='EDIFFG' and (val(k)<0 or (k in ('ENCUT','KSPACING') and val(k)==0)):
            add(k+'_range',f'{k} must be '+('positive.' if k in ('ENCUT','KSPACING') else 'nonnegative.'),'error')
    for k in ('NSW','NELM','NBANDS','ISPIN','ICHARG','ISTART','IBRION','ISMEAR','LORBIT','NCORE','KPAR','NBLOCK','IMAGES'):
        if k in tags and (val(k) is None or val(k)!=int(val(k))): add(k+'_integer',f'{k} must be an integer.','error')
    for k in ('NSW','NELM','NBANDS','NCORE','KPAR','NBLOCK'):
        if k in tags and val(k) is not None and val(k)<(0 if k=='NSW' else 1): add(k+'_range',f'{k} is outside its allowed positive range.','error')
    if 'ENMAX' in tags and 'ENCUT' not in tags and val('ENMAX') is not None:
        add('ENCUT_ENMAX','ENMAX describes a pseudopotential cutoff; the INCAR control is ENCUT. Review and set ENCUT explicitly instead of relying on this ENMAX assignment.',edits={'ENCUT':tags['ENMAX']})
    if val('ISPIN',1) not in (1,2):
        add('ISPIN_range','Choose ISPIN=1 or ISPIN=2 according to the intended spin treatment.','error')
    if val('NSW',0)>0 and val('IBRION')==-1: add('IBRION_static','NSW requests ionic steps but IBRION=-1 disables ionic updates. If this is a static run, set NSW=0; otherwise choose the intended ionic algorithm.',edits={'NSW':'0'})
    if val('NSW',0)>0 and val('IBRION',0)==0 and val('POTIM',0)<=0:
        add('POTIM_missing','Molecular dynamics requires a positive POTIM in fs. For structural relaxation choose the intended IBRION explicitly.','error')
    restart_dirs=[p/image for image in images[1:-1]] or [p]
    if val('ICHARG',2) in (1,11) and any(not (d/'CHGCAR').is_file() or not (d/'CHGCAR').stat().st_size for d in restart_dirs):
        add('ICHARG_restart','ICHARG reads CHGCAR, but CHGCAR is absent or empty. Supply a compatible density.','error')
    if val('ISTART',0)>0 and any(not (d/'WAVECAR').is_file() or not (d/'WAVECAR').stat().st_size for d in restart_dirs):
        add('ISTART_restart','ISTART requests a wavefunction restart but WAVECAR is absent or empty. For an intentional fresh start, set ISTART=0.',edits={'ISTART':'0'})
    if (yes('LSORBIT') or yes('LNONCOLLINEAR')) and val('ISPIN',1)==2: add('ISPIN_noncollinear','Noncollinear/SOC calculations use spinors. Review ISPIN=2; use ISPIN=1 with the noncollinear executable.',edits={'ISPIN':'1'})
    s=None
    if images:
        for image in images:
            source=p/image/'POSCAR'
            if not source.is_file() or not source.stat().st_size:
                add(f'IMAGES_missing_{image}',f'{image}/POSCAR is missing or empty. Supply both endpoints and every movable image.','error')
                continue
            r=parse_poscar(source)
            if not r.ok:
                add(f'IMAGES_parse_{image}',f'Check {image}/POSCAR. '+' '.join(i.message for i in r.issues),'error')
            elif s is None:
                s=r.value
            elif s.species!=r.value.species:
                add(f'IMAGES_species_{image}',f'{image}/POSCAR differs in atom count or species order. Match every image to the first structure.','error')
            elif not np.allclose(s.lattice,r.value.lattice,rtol=1e-5,atol=1e-5):
                add(f'IMAGES_cell_{image}',f'{image}/POSCAR has a different cell. Check whether your NEB implementation permits changing the lattice.')
        override_names=('INCAR','POTCAR','KPOINTS') if inspect_potcar else ('INCAR','KPOINTS')
        if any((p/image/name).is_file() for image in images[1:-1] for name in override_names):
            add('IMAGES_overrides','The numbered folders contain input overrides. Review their INCAR, KPOINTS and POTCAR settings separately from the shared inputs.')
    elif (p/'POSCAR').is_file():
        r=parse_poscar(p/'POSCAR')
        if r.ok:
            s=r.value
            if not np.isfinite(s.lattice).all() or s.volume<1e-12 or not np.isfinite(s.frac_coords).all():
                add('POSCAR_geometry','POSCAR has nonfinite coordinates or a singular lattice. Check the scale, lattice vectors and positions.','error')
                s=None
        else: add('POSCAR_parse','POSCAR could not be parsed: '+'; '.join(i.message for i in r.issues),'error')
    if s and 'MAGMOM' in tags and (val('ISPIN')==2 or yes('LSORBIT') or yes('LNONCOLLINEAR')):
        expected=s.n_atoms*(3 if yes('LSORBIT') or yes('LNONCOLLINEAR') else 1)
        total=0
        for item in tags['MAGMOM'].split():
            match=re.fullmatch(r'(?:(\d+)\*)?'+NUMBER,item)
            if not match:
                add('MAGMOM_format','Could not verify MAGMOM. Check numerical values and repetition syntax such as 2*1.0.')
                break
            total+=int(match[1] or '1')
        else:
            if total!=expected:
                add('MAGMOM_count',f'MAGMOM expands to {total} values for {s.n_atoms} atoms. This spin setup expects {expected} values in POSCAR order.','error')
    if (p/'KPOINTS').is_file():
        r=parse_kpoints(p/'KPOINTS')
        lines=small_text(p/'KPOINTS').splitlines()
        if not r.ok:
            add('KPOINTS_parse','KPOINTS could not be parsed: '+'; '.join(i.message for i in r.issues),'error')
        elif r.value.is_line_mode:
            coords=r.value.path_coords
            if r.value.n_divisions<2 or not coords or len(coords)%2 or not np.isfinite(coords).all():
                add('KPOINTS_segments','Line-mode KPOINTS needs at least two points per segment and pairs of finite start and end coordinates.','error')
        elif r.value.mode in ('gamma','monkhorst') and (not r.value.mesh or min(r.value.mesh)<1):
            add('KPOINTS_grid','Specify three positive mesh sizes in KPOINTS, for example 6 6 1 for a slab. Verify the mesh by convergence testing.','error')
        elif r.value.mode=='explicit' and len([row for row in lines[3:] if row.strip()])<r.value.n_explicit:
            add('KPOINTS_count','KPOINTS contains fewer rows than the number declared on line 2. Check for truncation.','error')
        if len(lines)>2 and lines[2].strip().lower().startswith('l') and val('ICHARG',2)<10:
            add('ICHARG_path','A line-mode path normally requires a previously converged fixed charge density (ICHARG=11). Verify your method, especially for hybrid functionals; no automatic change is proposed.')
    if inspect_potcar and s and (p/'POTCAR').is_file():
        elements=[]; enmax=[]
        with (p/'POTCAR').open(errors='replace') as f:
            for line in f:
                m=re.search(r'VRHFIN\s*=\s*([A-Z][a-z]?)\s*:',line)
                if m: elements.append(m[1])
                m=re.search(r'ENMAX\s*=\s*('+NUMBER+')',line)
                if m: enmax.append(number(m[1]))
        expected=[el for i,el in enumerate(s.species) if i==0 or s.species[i-1]!=el]
        if expected and expected[0]=='El1':
            add('POSCAR_species','This POSCAR omits species labels. Verify that counts follow the POTCAR element order.')
        elif elements and elements!=expected: add('POTCAR_species',f'POTCAR species order {elements} differs from POSCAR {expected}. Replace the pseudopotentials with the correct sequence.','error')
        if not elements: add('POTCAR_headers','POTCAR element headers were not recognized; species compatibility is unverified.')
        if enmax and val('ENCUT') is not None and val('ENCUT')<max(enmax): add('ENCUT_low',f'ENCUT is below the largest POTCAR ENMAX ({max(enmax):g} eV). Review convergence requirements.',edits={'ENCUT':f'{max(enmax):g}'})
    if s and not images and val('ICHARG',2) in (1,11) and (p/'CHGCAR').is_file() and (p/'CHGCAR').stat().st_size:
        old=peek_volumetric_structure(p/'CHGCAR')
        if old is None or old.species!=s.species:
            add('CHGCAR_structure','CHGCAR has no readable structure or its species order differs from POSCAR. Select a compatible restart.','error')
        elif val('ICHARG')==11 and (not np.allclose(old.lattice,s.lattice,rtol=1e-5,atol=1e-5) or not np.allclose((old.frac_coords-s.frac_coords+0.5)%1-0.5,0,atol=1e-4)):
            add('CHGCAR_mismatch','Fixed-density CHGCAR does not match POSCAR species, cell or positions. Verify that these inputs belong to the same calculation.','error')
    return {'issues':issues,'errors':sum(i['severity']=='error' for i in issues),'warnings':sum(i['severity']=='warning' for i in issues),'incar_hash':digest(text),'tags':tags,'checked_at':time.time()}

def proposal(path,codes):
    report=validate(path); selected=[i for i in report['issues'] if i['code'] in codes]; edits={k:v for i in selected for k,v in i['edits'].items()}
    if not edits: raise ValueError('Select a warning with a proposed edit.')
    before=small_text(root(path)/'INCAR'); lines=[]
    for raw in before.splitlines():
        # Preserve comments and unrelated semicolon assignments.
        parts=re.split('([#!].*)',raw,maxsplit=1); statements=parts[0].split(';')
        for i,statement in enumerate(statements):
            if '=' in statement and statement.split('=',1)[0].strip().upper() in edits:
                key=statement.split('=',1)[0].strip().upper(); statements[i]=f'{key} = {edits[key]}'
        lines.append(';'.join(statements)+''.join(parts[1:]))
    present=incar(before)[0]
    lines.extend(f'{k} = {v}' for k,v in edits.items() if k not in present)
    eol='\r\n' if '\r\n' in before else '\n'
    return {'before':before,'after':eol.join(lines)+eol,'hash':digest(before),'edits':edits,'explanations':[i['message'] for i in selected]}

def _history_path(p, *, create=False):
    directory = root(p) / '.physics-ide'
    if directory.is_symlink():
        raise ValueError('History directory must not be a symlink.')
    if create:
        directory.mkdir(mode=0o700, exist_ok=True)
    # SQLite may open auxiliary files in the same directory as the database.
    for suffix in ('', '-wal', '-shm', '-journal'):
        file = directory / ('history.sqlite3' + suffix)
        try:
            info = file.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('History files must be regular files without links.')
    return directory / 'history.sqlite3'


def connection(p):
    db=sqlite3.connect(_history_path(p, create=True),timeout=10)
    db.execute('PRAGMA trusted_schema=OFF')
    db.execute('CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, timestamp REAL, kind TEXT, payload TEXT)')
    return db

def inputs(path):
    p=root(path); result={}
    images=neb_images(incar(small_text(p/'INCAR'))[0],p)
    names=['INCAR','POSCAR','CONTCAR','KPOINTS']
    names.extend(f'{image}/{name}' for image in images for name in ('POSCAR','INCAR','KPOINTS'))
    for name in names:
        if (p/name).is_file():
            text=small_text(p/name); result[name]={'sha256':digest(text),'text':text}
    # POTCAR may be licensed: preserve fingerprint only, never its contents.
    for name in ['POTCAR']+[f'{image}/POTCAR' for image in images]:
        pot=p/name
        if not pot.is_file(): continue
        h=hashlib.sha256()
        with pot.open('rb') as f:
            for chunk in iter(lambda:f.read(1024**2),b''): h.update(chunk)
        result[name]={'sha256':h.hexdigest(),'bytes':pot.stat().st_size}
    return result

def research_notes(path, payload):
    """Page research notes without creating or scanning job and input payloads."""
    limit = payload.get('limit', 2)
    before = payload.get('before_id')
    if type(limit) is not int or not 1 <= limit <= 4:
        raise ValueError('Choose between 1 and 4 notes.')
    if before is not None and (type(before) is not int or not 1 <= before < 2**53):
        raise ValueError('Choose a positive note ID.')
    dbfile = _history_path(path)
    if not dbfile.exists():
        return {'notes': [], 'next_before_id': None}
    with closing(sqlite3.connect(dbfile.as_uri() + '?mode=ro', uri=True, timeout=5)) as db:
        db.execute('PRAGMA trusted_schema=OFF')
        rows = db.execute(
            "SELECT id, timestamp, CASE WHEN length(payload)<=1048576 THEN payload END FROM events WHERE kind='note' "
            "AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?",
            (before, before, limit + 1),
        ).fetchall()
    notes = []
    for event_id, timestamp, data in rows[:limit]:
        text = json.loads(data).get('text') if data else None
        if not isinstance(text, str):
            raise ValueError('History contains an invalid note.')
        notes.append({'id': event_id, 'timestamp': timestamp, 'text': text[:16000]})
    return {'notes': notes, 'next_before_id': notes[-1]['id'] if len(rows) > limit else None}


def history(path,action='list',payload=None):
    payload=payload or {}
    if action=='research_notes': return research_notes(path,payload)
    if action=='list' and not _history_path(path).exists(): return []
    with connection(path) as db:
        if action=='detail':
            event=db.execute('SELECT payload FROM events WHERE id=?',(int(payload['id']),)).fetchone()
            if not event: raise ValueError('History event not found.')
            return json.loads(event[0])
        if action=='snapshot':
            current=inputs(path); row=db.execute("SELECT payload FROM events WHERE kind='inputs' ORDER BY id DESC LIMIT 1").fetchone()
            if not row or json.loads(row[0]).get('files')!=current:
                db.execute('INSERT INTO events(timestamp,kind,payload) VALUES(?,?,?)',(time.time(),'inputs',json.dumps({'files':current,'reason':str(payload.get('reason','Input files changed'))[:1000]})))
        elif action in ('note','job','result','input_edit'):
            if len(json.dumps(payload))>1024**2: raise ValueError('History event too large.')
            if action=='note': payload={'text':str(payload.get('text','')).strip()[:16000]}
            if action=='job' and not re.fullmatch(r'\d+',str(payload.get('job_id',''))): raise ValueError('Invalid Slurm job ID.')
            if action=='result':
                row=db.execute("SELECT payload FROM events WHERE kind='result' ORDER BY id DESC LIMIT 1").fetchone()
                if row and json.loads(row[0])==payload: return True
            db.execute('INSERT INTO events(timestamp,kind,payload) VALUES(?,?,?)',(time.time(),action,json.dumps(payload)))
        elif action!='list': raise ValueError('Unknown history operation.')
        if action!='list': return True
        result=[]
        for i,t,k,v in db.execute('SELECT id,timestamp,kind,payload FROM events ORDER BY id DESC LIMIT 300'):
            data=json.loads(v)
            if k=='inputs':
                for file in data['files'].values():
                    if len(file.get('text',''))>4000: file['text']=file['text'][:4000]+'\n… Preview limited to 4,000 characters. Open the full event to read the complete snapshot.'
            result.append({'id':i,'timestamp':t,'kind':k,'payload':data})
        return result

# Incremental readers retain bounded plot histories. Incomplete lines are retried.
_READERS = {}
_FAILURES = (
    (r"out[- ]of[- ]memory|oom[_ -]?kill|cannot allocate memory|std::bad_alloc|oom_kill_event",
     "Memory was exhausted. Check Slurm MaxRSS against the requested memory and review rank count before retrying."),
    (r"time limit|DUE TO TIMEOUT",
     "The time limit was reached. Check the last complete ionic step and restart files before requesting more time."),
    (r"ZBRENT: fatal",
     "VASP could not bracket an ionic step. Inspect recent forces and geometry and review the ionic step size before restarting."),
    (r"BRMIX: very serious",
     "Charge mixing is unstable. Check the starting density, spin settings and whether CHGCAR matches this structure."),
    (r"electronic self-consistency was not achieved",
     "Electronic convergence failed. Inspect the SCF energy changes and charge residuals before adjusting NELM or mixing."),
    (r"EDDDAV:|ZHEGV failed|Error EDDDAV|ERROR FEXCP",
     "An electronic solver failed. Check for overlapping atoms and incompatible restart files, then inspect earlier OUTCAR warnings."),
    (r"VERY BAD NEWS|\bERROR:|internal error|segmentation fault",
     "A calculation error was reported. Read the surrounding lines and the scheduler log before restarting."),
)
_FAILURES = tuple((re.compile(pattern, re.I), hint) for pattern, hint in _FAILURES)
_SCHEDULER = {
    "TIMEOUT": "Wall time expired. Check the final complete step and restart files before requesting more time.",
    "OUT_OF_MEMORY": "Memory exceeded the allocation. Check Slurm MaxRSS and review memory and MPI ranks before retrying.",
    "CANCELLED": "The job was cancelled. Check scheduler accounting and the most recent complete step.",
    "NODE_FAIL": "A node failed. Check restart files and cluster status before retrying.",
    "BOOT_FAIL": "A node failed to boot. Check cluster status before resubmitting.",
    "DEADLINE": "The job deadline passed. Review the requested start time and time limit.",
    "FAILED": "Inspect the exit code, scheduler output and final OUTCAR messages for the cause.",
}
_ENERGY = re.compile(r"free\s+energy\s+TOTEN\s*=\s*(" + NUMBER + ")")
_ELAPSED = re.compile(r"Elapsed time \(sec\):\s*(" + NUMBER + ")")
_IONIC = re.compile(r"\s*(\d+)\s+(?:T=|F=)")
_VALUES = re.compile(r"\b(F|E0|E|T|EK)\s*=\s*(" + NUMBER + ")")
_ELECTRONIC = re.compile(r"\s*(DAV|RMM|CG|DMP|RMM-DIIS)\s*:\s*(\d+)\s+(" + NUMBER + r")\s+(" + NUMBER + ")")
_ITERATION = re.compile(r"Iteration\s+(\d+)\s*\(\s*(\d+)\s*\)")


def _failure(line, source):
    for regex, hint in _FAILURES:
        if regex.search(line):
            return f"{source} · {line.strip()[:160]} — {hint}"
    return None


def _log_errors(folder, scheduler):
    """Read only the tail of logs matching this exact scheduled job."""
    job = str((scheduler or {}).get("job_id", ""))
    if not re.fullmatch(r"\d+(?:_\d+)?", job):
        return []
    alerts = []
    for name in (f"slurm-{job}.out", f"slurm-{job}.err", f"error-{job}.txt", f"output-{job}.txt"):
        path = folder / name
        if not path.is_file() or path.is_symlink():
            continue
        try:
            with path.open("rb") as f:
                f.seek(max(0, path.stat().st_size - 65536))
                lines = f.read(65536).decode(errors="replace").splitlines()
        except OSError:
            continue
        for line in reversed(lines):
            issue = _failure(line, name)
            if issue:
                alerts.append(issue)
                break
    return alerts


class Tail:
    def __init__(self):
        self.offset = self.step = self.energy_step = self.last_iteration = 0
        self.identity = self.force = self.elapsed = self.nions = None
        self.prefix = self.anchor = b""
        self.rows = deque(maxlen=4000)
        self.electronic = deque(maxlen=4000)
        self.forces = deque(maxlen=4000)
        self.done = self.converged = self.in_scf = False
        self.errors = []

    def update(self, p, kind):
        if not p.is_file():
            self.__init__()
            return {"progress": 1, "exists": False}
        st = p.stat()
        with p.open("rb") as f:
            prefix = f.read(min(256, self.offset or st.st_size))
            ident = (st.st_dev, st.st_ino)
            f.seek(max(0, self.offset - len(self.anchor)))
            rewritten = bool(self.anchor and f.read(len(self.anchor)) != self.anchor)
            if (rewritten or self.identity != ident or st.st_size < self.offset
                    or (self.prefix and not prefix.startswith(self.prefix))):
                self.__init__()
            self.identity = ident
            f.seek(self.offset)
            deadline = time.monotonic() + .5
            partial = False
            while time.monotonic() < deadline:
                line = f.readline(1024**2)
                if not line:
                    break
                if not line.endswith(b"\n"):
                    if len(line) == 1024**2:
                        raise ValueError(f"{p.name} has a line longer than 1 MiB. Verify this is a VASP text output.")
                    partial = True
                    break
                self.consume(line.decode(errors="replace"), kind)
                self.offset = f.tell()
            f.seek(0)
            self.prefix = f.read(min(256, self.offset))
            f.seek(max(0, self.offset - 128))
            self.anchor = f.read(min(128, self.offset))
        return {"progress": min(1, self.offset/st.st_size) if st.st_size else 1,
                "exists": True, "mtime": st.st_mtime, "bytes_read": self.offset,
                "bytes": st.st_size, "partial": partial}

    def consume(self, line, kind):
        if kind == "oszicar":
            m = _IONIC.match(line)
            if m:
                self.step = int(m[1])
                vals = {key: number(v) for key, v in _VALUES.findall(line)}
                self.rows.append({"step": self.step, **vals, "electronic_iterations": self.last_iteration})
                self.last_iteration = 0
                return
            m = _ELECTRONIC.match(line)
            if m:
                self.last_iteration = int(m[2])
                self.electronic.append({"ionic_step": self.step+1, "iteration": int(m[2]),
                                        "energy": number(m[3]), "delta": number(m[4])})
            return

        if self.force is not None:
            fields = line.split()
            if len(fields) == 6:
                try:
                    xyz = [number(x) for x in fields[3:]]
                    length = float(np.linalg.norm(xyz))
                    if np.isfinite(length):
                        self.force.append(length)
                        return
                except ValueError:
                    pass
            if self.force:
                self.step += 1
                if self.nions is None or len(self.force) == self.nions:
                    self.forces.append({"step": self.step, "maximum": max(self.force)})
                elif len(self.errors) < 20:
                    self.errors.append(f"OUTCAR · incomplete forces at step {self.step}. Verify all {self.nions} ions were written.")
                self.force = None
        if "TOTAL-FORCE (eV/Angst)" in line:
            self.force = []
            self.in_scf = False
            return
        if "NIONS" in line:
            match = re.search(r"\bNIONS\s*=\s*(\d+)", line)
            if match:
                self.nions = int(match[1])
        if "Iteration" in line and _ITERATION.search(line):
            self.in_scf = True
        if "FREE ENERGIE OF THE ION-ELECTRON SYSTEM" in line:
            self.in_scf = False
        # Electronic iterations also report TOTEN. Counting them as ionic
        # energies makes even a one-step static calculation look like a run.
        if "TOTEN" in line and not self.in_scf:
            energy = _ENERGY.search(line)
            if energy:
                self.energy_step += 1
                self.rows.append({"step": self.energy_step, "F": number(energy[1])})
        if "General timing and accounting information" in line:
            self.done = True
        if "Elapsed time" in line:
            match = _ELAPSED.search(line)
            if match:
                self.elapsed = number(match[1])
        if "reached required accuracy" in line:
            self.converged = True
        if len(self.errors) < 20 and any(token in line.lower() for token in
                                        ("error", "fatal", "failed", "very", "memory", "oom", "edddav",
                                         "consi", "time limit", "segmentation fault")):
            issue = _failure(line, "OUTCAR")
            if issue and issue not in self.errors:
                self.errors.append(issue)


def monitor(path, scheduler=None, *, record=True, trust_outcar=True):
    p = root(path)
    key = str(p)
    if key not in _READERS:
        if len(_READERS) >= 12:
            _READERS.pop(next(iter(_READERS)))
        _READERS[key] = (Tail(), Tail())
    osz, out = _READERS[key]
    a = osz.update(p/"OSZICAR", "oszicar")
    if trust_outcar:
        b = out.update(p/"OUTCAR", "outcar")
    else:
        out = Tail()
        b = {"exists": False, "progress": 1}
    state = ((scheduler or {}).get("state", "").split() or [""])[0].split("+")[0]
    complete = out.done
    attention = list(out.errors) + _log_errors(p, scheduler)
    tags = incar(small_text(p/"INCAR"))[0]
    def integer(name, default):
        try:
            return int(tags.get(name, default))
        except ValueError:
            return default
    nelm = integer("NELM", 60)
    def fixed_count(tag):
        try:
            return number(tags.get(tag, "1")) == 0
        except ValueError:
            return False
    if osz.rows and nelm > 0 and osz.rows[-1]["electronic_iterations"] >= nelm and not fixed_count("EDIFF"):
        attention.append(f"OSZICAR · last ionic step reached NELM={nelm}. Check the final SCF change against EDIFF and review mixing if the residual oscillates.")
    if complete and integer("NSW", 0) > 0 and integer("IBRION", 0) in (1, 2, 3) and not out.converged and not fixed_count("EDIFFG"):
        attention.append("Relaxation ended without the ionic accuracy message. Check EDIFFG, final forces and NSW before trusting the geometry.")
    if state in _SCHEDULER:
        attention.append(f"Slurm · {state}. {_SCHEDULER[state]}")
    if state == "COMPLETED" and not complete and (b["progress"] >= 1 or b.get("partial")):
        attention.append("Slurm completed but the VASP footer is missing. Check OUTCAR and the job log for early termination or a different output directory.")
    if state == "RUNNING" and not a["exists"] and not b["exists"]:
        attention.append("Neither OUTCAR nor OSZICAR is present yet. Confirm the job working directory and startup log if this persists.")
    status = ("needs attention" if attention else "running" if state in ("RUNNING", "COMPLETING")
              else "queued" if state in ("PENDING", "CONFIGURING") else "finished" if complete else "unknown")
    latest = max(a.get("mtime", 0), b.get("mtime", 0))
    rows = osz.rows or out.rows
    result = {
        "status": status, "scheduler": scheduler, "energy": list(rows),
        "energy_source": "OSZICAR" if osz.rows else "OUTCAR" if out.rows else None,
        "electronic": list(osz.electronic), "forces": list(out.forces),
        "ionic_converged": out.converged, "completion_footer": complete,
        "elapsed_s": out.elapsed, "notices": attention, "sources": {"OSZICAR": a, "OUTCAR": b},
        "updated_at": time.time(), "last_file_activity": latest or None,
        "recent_activity": bool(latest and time.time()-latest < 120), "plot_limit": 4000,
    }
    if complete and record and a["progress"] >= 1 and b["progress"] >= 1:
        try:
            history(path, "result", {"status": status, "energy": dict(rows[-1]) if rows else None,
                    "max_force": out.forces[-1]["maximum"] if out.forces else None,
                    "ionic_converged": out.converged, "source_mtime": latest})
        except (ValueError, OSError, sqlite3.Error) as exc:
            attention.append(f"Read-only monitor · result could not be recorded in History ({exc}). Check folder permissions.")
    return result
