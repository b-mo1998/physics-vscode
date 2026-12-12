import sys,json,subprocess
from pathlib import Path
import numpy as np
import pytest
sys.path.insert(0,str(Path(__file__).parents[1]/'backend'))
import server
sys.path.insert(0,str(Path(__file__).parent))
from upstream import fixtures

def test_backend_does_not_import_qt():
    result=subprocess.run([sys.executable,'backend/server.py'],input=json.dumps({'id':1,'method':'health'})+'\n',text=True,capture_output=True,check=True)
    response=json.loads(result.stdout)
    assert response['result']['qt_loaded'] is False

def test_single_eigenval_has_no_invented_fermi_or_path(tmp_path):
    fixtures.write_eigenval(tmp_path,n_kpoints=5,n_bands=4)
    b=server.load_page(str(tmp_path),'bands')
    assert b['fermi'] is None and b['gap'] is None
    assert not b['line_mode'] and b['x_title']=='k-point index'

def test_missing_data_fails_with_reason(tmp_path):
    d=server.discover(str(tmp_path))
    assert 'bands' not in d['capabilities']['available']
    with pytest.raises(ValueError):server.load_page(str(tmp_path),'bands')

POSCAR='''mixed species\n1\n3 0 0\n1 4 0\n0 0 5\nSi O\n1 1\nSelective dynamics\nDirect\n0.1 0.2 0.3 F T F\n0.4 0.5 0.6 T T T\n'''

def test_editor_add_roundtrip_keeps_species_and_flags():
    edited=server.edit(POSCAR,'add',symbol='Si',coords=[.7,.8,.9])
    s=server.text_structure(edited['text'])
    assert s.species==['Si','Si','O']
    np.testing.assert_allclose(s.frac_coords,[[.1,.2,.3],[.7,.8,.9],[.4,.5,.6]])
    assert s.selective_dynamics[0].tolist()==[False,True,False]
    assert edited['species']==s.species

def test_cartesian_move_in_nonorthogonal_cell():
    d=server.edit(POSCAR,'move',indices=[0],coords=[.8,.8,1.5],cartesian=True)
    np.testing.assert_allclose(d['cart_coords'][0],[.8,.8,1.5])

def test_editor_rejects_invalid_coordinates_and_indices():
    for coords in ([float('nan'),0,0],[0,0]):
        with pytest.raises(ValueError):server.edit(POSCAR,'move',indices=[0],coords=coords)
    with pytest.raises(ValueError):server.edit(POSCAR,'delete',indices=[-1])
    with pytest.raises(ValueError):server.edit(POSCAR,'delete',indices=[0,1])
    with pytest.raises(ValueError):server.edit(POSCAR,'supercell',repeats=[1000,1,1])

def test_supercell_preserves_flags_and_volume():
    d=server.edit(POSCAR,'supercell',repeats=[2,1,1])
    assert d['n_atoms']==4 and d['volume']==pytest.approx(120)
    assert sum(flags==[False,True,False] for flags in d['selective_dynamics'])==2

def test_cache_invalidates_on_file_edit(tmp_path):
    p=tmp_path/'POSCAR';p.write_text(POSCAR)
    a=server.load_page(str(tmp_path),'structure')
    p.write_text(POSCAR.replace('3 0 0','6 0 0'))
    b=server.load_page(str(tmp_path),'structure')
    assert b['volume']==pytest.approx(a['volume']*2)

def test_cif_explicit_atoms_are_p1():
    out=server.edit(POSCAR,'export',format='cif')['text']
    assert "'P 1'" in out

def test_rpc_survives_malformed_request():
    p=subprocess.run([sys.executable,'backend/server.py'],input='bad json\n'+json.dumps({'id':2,'method':'health'})+'\n',text=True,capture_output=True,check=True)
    a,b=map(json.loads,p.stdout.splitlines())
    assert 'error' in a and b['id']==2 and b['result']['version']=='0.6.1'
