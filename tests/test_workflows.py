import sys, time,json
from pathlib import Path
import numpy as np
import pytest
sys.path.insert(0,str(Path(__file__).parents[1]/'backend'))
import server,workflows,streaming,projections
from upstream import fixtures
from vasp_analyzer.parsers.chgcar import parse_volumetric
from vasp_analyzer.parsers.xdatcar import parse_xdatcar
from vasp_analyzer.parsers.eigenval import parse_eigenval
from vasp_analyzer.parsers.procar import parse_procar
from vasp_analyzer.models.bands import BandData

@pytest.fixture
def calc(tmp_path):
    fixtures.write_poscar(tmp_path,atoms=2)
    (tmp_path/'INCAR').write_text('ENCUT = 200\nIBRION = -1 ; NSW = 10 # static\n')
    (tmp_path/'KPOINTS').write_text('mesh\n0\nGamma\n2 2 2\n0 0 0\n')
    (tmp_path/'POTCAR').write_text('VRHFIN = Si: s2p2\nENMAX = 300;\nlicensed bytes\n')
    return tmp_path

def test_validation_proposal_preserves_unrelated_semicolon_and_comment(calc):
    d=workflows.validate(calc)
    assert d['errors']==0
    codes=[i['code'] for i in d['issues']]
    assert 'IBRION_static' in codes and 'ENCUT_low' in codes
    result=workflows.proposal(calc,['IBRION_static'])
    assert 'IBRION = -1 ;NSW = 0# static' in result['after']
    assert 'ENCUT = 200' in result['after']
    assert (calc/'INCAR').read_text()==result['before']

def test_validation_missing_and_wrong_species(calc):
    (calc/'POTCAR').write_text('VRHFIN = C: s2p2\n')
    (calc/'INCAR').write_text('ICHARG=11\nENCUT=nan\nENCUT=400\n')
    d=workflows.validate(calc);codes={i['code'] for i in d['issues']}
    assert {'POTCAR_species','ICHARG_restart','ENCUT_duplicate'}<=codes
    assert d['errors']==3

def test_validation_invalid_numeric_does_not_crash(calc):
    (calc/'INCAR').write_text('NELM=nan\nENCUT=inf\nNSW=-2\n')
    d=workflows.validate(calc)
    assert d['errors']>=2

def test_history_deduplicates_inputs_and_preserves_full_snapshots(calc):
    workflows.history(calc,'snapshot');workflows.history(calc,'snapshot')
    assert len(workflows.history(calc))==1
    (calc/'INCAR').write_text('ENCUT=400\n'+'# note\n'*1000)
    workflows.history(calc,'snapshot');workflows.history(calc,'note',{'text':'Changed cutoff for convergence study'})
    events=workflows.history(calc);assert len(events)==3
    snap=workflows.history(calc,'detail',{'id':events[1]['id']})
    assert snap['files']['INCAR']['text']==(calc/'INCAR').read_text()
    assert 'text' not in snap['files']['POTCAR']
    assert snap['files']['POTCAR']['sha256']

def test_live_monitor_partial_append_and_truncation(calc):
    p=calc/'OSZICAR';p.write_text('DAV: 1 -10.0 -1.0 0 4\n 1 F= -10 E0= -10\nDAV: 2 -10.2')
    a=workflows.monitor(calc,{'state':'RUNNING','job_id':'42'})
    assert a['status']=='running' and len(a['energy'])==1 and len(a['electronic'])==1
    with p.open('a') as f:f.write(' -0.2 0 4\n 2 F= -10.2 E0= -10.2\n')
    b=workflows.monitor(calc);assert len(b['energy'])==2 and len(b['electronic'])==2
    assert b['status']=='unknown' and b['recent_activity']
    p.write_text(' 1 F= -20 E0= -20\n');c=workflows.monitor(calc)
    assert len(c['energy'])==1 and c['energy'][0]['F']==-20

def test_force_blocks_completion_and_scheduler_failure(calc):
    (calc/'OUTCAR').write_text('TOTAL-FORCE (eV/Angst)\n---\n0 0 0 3 4 0\n0 0 0 0 0 1\n---\nreached required accuracy\nGeneral timing and accounting informations\n')
    d=workflows.monitor(calc);assert d['status']=='finished' and d['forces'][0]['maximum']==5
    assert d['ionic_converged']
    d=workflows.monitor(calc,{'state':'TIMEOUT'});assert d['status']=='needs attention'
    assert len([e for e in workflows.history(calc) if e['kind']=='result'])==2

@pytest.mark.parametrize('variable',[False,True])
def test_random_access_trajectory_matches_original(tmp_path,variable):
    p=fixtures.write_xdatcar(tmp_path,n_frames=9,variable_cell=variable,drift=.04)
    full=parse_xdatcar(p).value;d=streaming.reader(p,streaming.Trajectory)
    while d.scan()<1:pass
    assert d.n_frames==9
    for i in (8,0,5):
        s,step=d.frame(i);np.testing.assert_allclose(s.lattice,full.lattices[i]);np.testing.assert_allclose(s.frac_coords,full.frac_coords[i]);assert step==i+1

def test_trajectory_live_append_partial_and_replace(tmp_path):
    p=fixtures.write_xdatcar(tmp_path,n_frames=2,n_atoms=2);d=streaming.reader(p,streaming.Trajectory);d.scan();assert d.n_frames==2
    with p.open('a') as f:f.write('Direct configuration= 3\n.1 .2 .3\n')
    streaming.reader(p,streaming.Trajectory).scan();assert d.n_frames==2 and d.partial
    with p.open('a') as f:f.write('.4 .5 .6\n')
    streaming.reader(p,streaming.Trajectory).scan();assert d.n_frames==3
    np.testing.assert_allclose(d.frame(2)[0].frac_coords,[[.1,.2,.3],[.4,.5,.6]])
    fixtures.write_xdatcar(tmp_path,n_frames=1,n_atoms=2);new=streaming.reader(p,streaming.Trajectory);new.scan();assert new.n_frames==1

@pytest.mark.parametrize('name,factor',[('CHGCAR',24),('ELFCAR',1),('LOCPOT',1)])
def test_streamed_grid_order_normalization_and_augmentation(tmp_path,name,factor):
    p=tmp_path/name;p.write_text('grid\n1\n2 0 0\n1 3 0\n0 0 4\nSi\n1\nDirect\n0 0 0\n\n2 3 4\n'+' '.join(str(i) for i in range(24))+'\naugmentation occupancies 1 6\n0 0 0 0 0 0\n')
    g=streaming.reader(p,streaming.Grid)
    while g.scan()<1:pass
    expected=np.arange(24).reshape((2,3,4),order='F')/factor
    np.testing.assert_allclose(g.field().values,expected)
    np.testing.assert_allclose(g.field().values,parse_volumetric(p).value.fields[0].values)
    assert g.sum==pytest.approx(expected.sum())

def test_grid_bad_partial_not_silently_zero_filled(tmp_path):
    p=tmp_path/'CHGCAR';p.write_text('grid\n1\n2 0 0\n0 3 0\n0 0 4\nSi\n1\nDirect\n0 0 0\n\n2 2 2\n1 2\n')
    g=streaming.Grid(p)
    with pytest.raises(ValueError,match='truncated'):g.scan()
    g.close()

@pytest.mark.parametrize('spin',[1,2])
def test_streamed_eigenvalues_match_original(tmp_path,spin):
    p=fixtures.write_eigenval(tmp_path,n_spin=spin,truncate_after=7)
    b,issues=streaming.eigenval(p);old=parse_eigenval(p).value
    np.testing.assert_allclose(b.energies,old.energies);np.testing.assert_allclose(b.occupations,old.occupations)
    assert b.n_kpoints==7 and issues

@pytest.mark.parametrize('nc',[False,True])
def test_projections_selected_atoms_orbitals_and_spin_match_full_reader(tmp_path,nc):
    p=(fixtures.write_procar_noncollinear if nc else fixtures.write_procar)(tmp_path,n_kpoints=4,n_bands=4,n_ions=2)
    s=server.text_structure(fixtures.write_poscar(tmp_path,atoms=2).read_text())
    b=BandData(np.zeros((4,3)),np.ones(4),np.tile(np.arange(4)-3.,(1,4,1)),np.ones((1,4,4)),4,n_ions=2)
    d=projections.project(p,b,s,{'atoms':[0],'orbitals':['s']})
    while d.get('loading'):d=projections.project(p,b,s,{'atoms':[0],'orbitals':['s']})
    old=parse_procar(p).value
    np.testing.assert_allclose(d['weights'][0],old.atom_weight([0],orbitals=['s']))
    if nc:np.testing.assert_allclose(np.array(d['spin'])[...,2],old.spin_projection(2,['s']))
    else:assert d['spin'] is None
    b.energies+=1
    with pytest.raises(ValueError,match='energies differ'):projections.project(p,b,s,{})

def test_large_trajectory_reads_initial_frame_without_whole_file(tmp_path):
    p=fixtures.write_xdatcar(tmp_path,n_frames=1,n_atoms=2)
    # Valid blank-line padding takes the file beyond the former 512 MiB cap.
    with p.open('ab') as f:
        block=b'\n'*1024**2
        for _ in range(513):f.write(block)
    d=streaming.reader(p,streaming.Trajectory);progress=d.scan(.02)
    assert p.stat().st_size>512*1024**2 and d.n_frames==1 and progress<.1
    assert d.frame(0)[0].n_atoms==2


def test_cartesian_trajectory_applies_header_scale(tmp_path):
    p=tmp_path/'XDATCAR'
    p.write_text('scaled\n2.5\n2 0 0\n0 2 0\n0 0 2\nSi\n1\nCartesian configuration= 1\n1 0.5 0\n')
    reader=streaming.reader(p,streaming.Trajectory);reader.scan()
    s,_=reader.frame(0)
    np.testing.assert_allclose(s.frac_coords,[[.5,.25,0]])
    np.testing.assert_allclose(s.lattice,np.eye(3)*5)


def test_streamed_slices_match_full_geometry_and_bound_large_planes(tmp_path):
    from vasp_analyzer.models.volumetric import VolumetricField,FieldKind
    from vasp_analyzer.services.volumetric import slice_geometry
    lattice=np.array([[2.,0,0],[1,3,0],[.5,.2,4]])
    from vasp_analyzer.models.structure import StructureData
    structure=StructureData(lattice=lattice,species=['Si'],frac_coords=np.zeros((1,3)))
    field=VolumetricField(structure=structure,kind=FieldKind.CHARGE,values=np.arange(60.).reshape(3,4,5))
    for axis in range(3):
        actual,reduced=streaming.slice_view(field,axis,.4);expected=slice_geometry(field,axis,.4)
        assert not reduced
        np.testing.assert_allclose(actual.values,expected.values)
        np.testing.assert_allclose(actual.x_edges,expected.x_edges)
        np.testing.assert_allclose(actual.y_edges,expected.y_edges)
    field.values=np.zeros((801,901,2))
    actual,reduced=streaming.slice_view(field,2,.4)
    assert reduced and max(actual.values.shape)<=400
    assert actual.x_edges.shape==tuple(n+1 for n in actual.values.shape)
    assert actual.x_edges[-1,-1]==pytest.approx(3.)


def test_outcar_energy_without_oszicar(calc):
    (calc/'OUTCAR').write_text(' free  energy   TOTEN  =       -42.125 eV\nGeneral timing and accounting informations\n')
    d=workflows.monitor(calc)
    assert d['status']=='finished' and d['energy'][0]['F']==-42.125
