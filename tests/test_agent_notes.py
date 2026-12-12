"""The agent can read notes without pulling input snapshots or changing history."""

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parents[1] / 'backend'))
import server


def history(root, action='research_notes', **payload):
    return server.dispatch('history', {'path': str(root), 'action': action, 'payload': payload})


def test_notes_are_read_only_and_do_not_leak_other_records(tmp_path):
    folder = tmp_path / 'Run #2 α'
    folder.mkdir()
    assert history(folder) == {'notes': [], 'next_before_id': None}
    assert list(folder.iterdir()) == []
    history(folder, 'note', text='ΔE = 1 eV')
    history(folder, 'job', job_id='54321', text='private')
    history(folder, 'note', text='second note')
    history(folder, 'input_edit', text='private')
    file = folder / '.physics-ide' / 'history.sqlite3'
    stamp = file.stat().st_mtime_ns
    page = history(folder, limit=1)
    assert len(page['notes']) == 1
    assert page['notes'][0]['text'] == 'second note'
    assert set(page['notes'][0]) == {'id', 'timestamp', 'text'}
    assert file.stat().st_mtime_ns == stamp
    history(folder, 'note', text='newer note')
    stamp2 = file.stat().st_mtime_ns
    page = history(folder, limit=1, before_id=page['next_before_id'])
    assert page['next_before_id'] is None
    assert [n['text'] for n in page['notes']] == ['ΔE = 1 eV']
    assert 'private' not in str(history(folder, limit=4))
    assert file.stat().st_mtime_ns == stamp2


@pytest.mark.parametrize('option', [{'limit': 5}, {'limit': 0}, {'before_id': -1}, {'before_id': True}])
def test_notes_bound_requests(tmp_path, option):
    with pytest.raises(ValueError):
        history(tmp_path, **option)
    assert list(tmp_path.iterdir()) == []


def test_notes_refuse_linked_database(tmp_path):
    outside = tmp_path / 'outside'
    outside.mkdir()
    history(outside, 'note', text='unshared')
    try:
        (tmp_path / '.physics-ide').symlink_to(outside / '.physics-ide', target_is_directory=True)
    except OSError:
        pytest.skip('Host lacks symlink privileges')
    with pytest.raises(ValueError):
        history(tmp_path)


def test_agent_validation_cannot_open_potcar(tmp_path, monkeypatch):
    (tmp_path / 'POSCAR').write_text('C\n1\n2 0 0\n0 2 0\n0 0 3\nC\n1\nDirect\n0 0 0\n')
    (tmp_path / 'INCAR').write_text('ENCUT = 120\n')
    (tmp_path / 'POTCAR').write_text('VRHFIN = C: s2p2\nENMAX = 400;\nprivate')
    report = server.dispatch('validate', {'path': str(tmp_path)})
    assert any(i['code'] == 'ENCUT_low' for i in report['issues'])
    original = Path.stat

    def guard(path, *args, **kwargs):
        assert path.name != 'POTCAR'
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, 'stat', guard)
    result = server.dispatch('validate', {'path': str(tmp_path), 'inspect_potcar': False})
    assert not any(i['code'] == 'ENCUT_low' for i in result['issues'])
    assert 'private' not in str(result)


@pytest.mark.parametrize('suffix', ['', '-wal', '-shm', '-journal'])
def test_history_refuses_linked_sqlite_files(tmp_path, suffix):
    private = tmp_path / 'private'
    private.write_text('outside')
    directory = tmp_path / '.physics-ide'
    directory.mkdir()
    try:
        os.link(private, directory / ('history.sqlite3' + suffix))
    except OSError:
        pytest.skip('Host lacks hardlink privileges')
    with pytest.raises(ValueError):
        history(tmp_path, 'note', text='New note')
    with pytest.raises(ValueError):
        history(tmp_path)
    assert private.read_text() == 'outside'
