"""Reference checks for the same RPC used by local and SSH workspaces."""
import json
import os
from pathlib import Path
import sys

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parents[1] / "backend"))
import server
import streaming
import workflows
from tests.upstream import fixtures, phonon_fixtures


def rpc(method, folder, **kwargs):
    for _ in range(500):
        result = server.dispatch(method, {"path": str(folder), **kwargs})
        if not isinstance(result, dict) or not result.get("loading"):
            return json.loads(json.dumps(server.clean(result), allow_nan=False))
        assert 0 <= result["progress"] < 1
    pytest.fail(f"{method} did not finish indexing {folder}")


def semiconductor(folder, crossing=False):
    fixtures.write_poscar(folder)
    fixtures.write_doscar(folder, e_fermi=0)
    (folder/"EIGENVAL").write_text(
        "2 2 1 1\ncell\n0\nCAR\nSi\n2 2 2\n\n0 0 0 0.5\n1 -0.5 2\n2 1.5 0\n"
        "\n0.5 0 0 0.5\n1 " + ("0.2" if crossing else "-1") + " 2\n2 1 0\n")
    (folder/"KPOINTS").write_text("path\n2\nLine-mode\nReciprocal\n0 0 0 ! G\n0.5 0 0 ! X\n")
    (folder/"OUTCAR").write_text(
        "NBANDS = 1\nNKPTS = 2 number of bands NBANDS = 2\nNIONS = 2\n"
        "Iteration     1(    1)\nfree energy TOTEN = -3.1415\n"
        "Iteration     1(    2)\nfree energy TOTEN = -3.3\n"
        "POSITION TOTAL-FORCE (eV/Angst)\n-----\n0 0 0 0.03 0.04 0\n"
        "0 0 0 .01 0 0\n-----\nFREE ENERGIE OF THE ION-ELECTRON SYSTEM\n"
        "free  energy   TOTEN  =  -3.31234 eV\n"
        "General timing and accounting informations\nElapsed time (sec): 1.25\n")


def test_comparison_reference_accepts_parallel_padding_and_preserves_provenance(tmp_path):
    folder = tmp_path/"band"
    folder.mkdir()
    semiconductor(folder)
    data = rpc("compare", tmp_path)
    assert data["directory"] == str(folder.resolve())
    assert data["energy"] == -3.31234
    assert data["energy_source"] == "OUTCAR"
    assert data["fermi"] == 0 and data["fermi_source"] == "DOSCAR"
    assert data["convergence"] == [{"step": 1, "F": -3.31234}]
    assert data["max_force"] == pytest.approx(.05)
    assert data["elapsed_s"] == 1.25
    assert data["gap"] == 1.5
    assert data["bands"]["energies"] == [[[-.5, 1.5], [-1, 1]]]
    assert data["bands"]["x"][-1] == pytest.approx(np.pi / fixtures.SILICON_LATTICE)
    assert len(data["dos"]["total"][0]) == 60
    assert not data["notices"]
    assert not (folder/".physics-ide").exists()
    assert not (tmp_path/".physics-ide").exists()
    assert rpc("load", folder, page="bands")["gap"]["vbm_kpoint"] == 0
    assert rpc("load", folder, page="bands")["gap"]["cbm_kpoint"] == 1


def test_crossing_and_partial_bands_have_no_reported_gap(tmp_path):
    semiconductor(tmp_path, crossing=True)
    a = rpc("compare", tmp_path)
    assert a["gap"] is None
    semiconductor(tmp_path)
    file = tmp_path/"EIGENVAL"
    file.write_text(file.read_text().rsplit("\n2 1 0", 1)[0])
    b = rpc("compare", tmp_path)
    assert b["gap"] is None
    assert a["bands"]["path_hash"] != b["bands"]["path_hash"]
    assert any("incomplete" in n for n in b["notices"])


def test_lattice_change_prevents_false_band_overlay(tmp_path):
    semiconductor(tmp_path)
    first = rpc("compare", tmp_path)
    poscar = tmp_path/"POSCAR"
    poscar.write_text(poscar.read_text().replace("1.0000000000000000", "1.05"))
    second = rpc("compare", tmp_path)
    assert first["bands"]["path_hash"] != second["bands"]["path_hash"]


def test_unrelated_eigenvalues_and_output_are_excluded(tmp_path):
    semiconductor(tmp_path)
    fixtures.write_poscar(tmp_path, atoms=4)
    data = rpc("compare", tmp_path)
    assert data["bands"] is data["dos"] is data["energy"] is data["max_force"] is None
    assert data["elapsed_s"] is data["gap"] is data["fermi"] is None
    assert any("EIGENVAL" in n for n in data["notices"])


def test_missing_and_corrupt_energy_rows_do_not_hide_bands(tmp_path):
    semiconductor(tmp_path)
    dos = tmp_path/"DOSCAR"
    dos.write_text("\n".join(dos.read_text().splitlines()[:6])+"\n")
    assert rpc("load", tmp_path, page="bands")["dos"] is None
    assert rpc("compare", tmp_path)["bands"] is not None
    dos.unlink()
    assert rpc("compare", tmp_path)["gap"] is None


def test_charge_first_grid_preserves_electron_count_and_never_scans_huge_tail(tmp_path):
    chg = fixtures.write_volumetric(tmp_path, electrons=8, augmentation=True)
    # Sparse extension emulates a large augmentation or spin tail, without
    # requiring hundreds of MiB of physical disk space in every test run.
    with chg.open("ab") as f:
        f.truncate(600 * 1024**2)
    data = rpc("load", tmp_path, page="charge")
    assert data["integration"]["integral"] == pytest.approx(8)
    assert np.mean(data["average"]["y"]) * data["structure"]["volume"] == pytest.approx(8)
    assert streaming.reader(chg, streaming.Grid).offset < 1024**2


def test_bad_grid_dimensions_cannot_allocate_unbounded_temp_file(tmp_path):
    path = fixtures.write_volumetric(tmp_path)
    path.write_text(path.read_text().replace("    4    5    6", " 1000000 1000000 1000000"))
    with pytest.raises(ValueError, match="truncated"):
        streaming.Grid(path)


def test_discovery_never_counts_a_huge_trajectory_or_projected_dos(tmp_path):
    xdat = fixtures.write_xdatcar(tmp_path, n_frames=2)
    dos = fixtures.write_doscar(tmp_path, n_points=8, n_spin=2)
    for path in (xdat, dos):
        with path.open("ab") as f:
            f.truncate(600 * 1024**2)
    assert "md_trajectory" in rpc("discover", tmp_path)["capabilities"]["available"]
    data = rpc("compare", tmp_path)
    assert data["bands"] is None and data["gap"] is None
    assert np.shape(data["dos"]["total"]) == (2, 8)
    assert data["dos"]["total"][1][5] > 0


@pytest.mark.parametrize("ibrion,dt,axis", [(0, 2, "ps"), (2, None, "step")])
def test_trajectory_timing_distinguishes_relaxation_and_md(tmp_path, ibrion, dt, axis):
    fixtures.write_xdatcar(tmp_path, n_frames=3)
    fixtures.write_incar(tmp_path, POTIM="2", IBRION=str(ibrion), NBLOCK="4")
    (tmp_path/"OSZICAR").write_text(" 1 F= -2\n 2 F= -4\n")
    data = rpc("load", tmp_path, page="md", frame=2)
    assert data["time_unit"] == axis and data["timestep"] == dt
    assert data["frame_time"] == (.016 if dt else 9)
    assert data["times"] == ([0, .002] if dt else [1, 2])
    assert not (tmp_path/".physics-ide").exists()


def test_broken_trajectory_terminates_instead_of_polling_forever(tmp_path):
    (tmp_path/"XDATCAR").write_text("missing frame\n")
    with pytest.raises(ValueError, match="complete XDATCAR"):
        rpc("load", tmp_path, page="md")


def test_crystal_symmetry_diamond_and_coordinate_roundtrip(tmp_path):
    points = np.array([[0,0,0], [.5,.5,0], [.5,0,.5], [0,.5,.5]])
    sites = np.vstack((points, points+.25))
    text = "diamond\n1\n5.43 0 0\n0 5.43 0\n0 0 5.43\nSi\n8\nDirect\n"
    (tmp_path/"POSCAR").write_text(text+"".join(" ".join(map(str,row))+"\n" for row in sites))
    data = rpc("load", tmp_path, page="structure")
    assert data["space_group_number"] == 227
    np.testing.assert_allclose(data["cart_coords"], sites*5.43)


def test_neb_profile_and_incomplete_barrier(tmp_path):
    fixtures.case_neb(tmp_path)
    data = rpc("load", tmp_path, page="neb", frame=2)
    assert data["barrier"] == pytest.approx(2)
    np.testing.assert_allclose(data["reaction_coordinate"], [0,.25,.5,.75,1])
    (tmp_path/"02"/"OUTCAR").unlink()
    assert rpc("load", tmp_path, page="neb")["barrier"] is None


def test_harmonic_reference_has_three_acoustic_modes_and_periodic_animation(tmp_path):
    phonon_fixtures.write_band_yaml(tmp_path)
    data = rpc("load", tmp_path, page="phonons", q=1, branch=5)
    assert data["n_branches"] == 6
    assert max(abs(f) for f in data["frequencies"][0][:3]) < 1e-6
    assert min(data["frequencies"][0][3:]) > 0
    frames = np.asarray(data["frames"])
    assert frames.shape == (32, 2, 3)
    np.testing.assert_allclose(frames.mean(axis=0), data["structure"]["cart_coords"], atol=1e-8)


def test_monitor_uses_only_matching_job_logs_and_explains_failures(tmp_path):
    (tmp_path/"slurm-44.err").write_text("Detected 1 oom_kill_event\n")
    (tmp_path/"slurm-43.err").write_text("DUE TO TIME LIMIT\n")
    (tmp_path/"OUTCAR").write_text(" BRMIX: very serious problems\n")
    report = rpc("monitor", tmp_path, scheduler={"state":"FAILED", "job_id":"44"})
    text = " ".join(report["notices"])
    assert report["status"] == "needs attention"
    assert "mixing" in text and "MaxRSS" in text and "slurm-44.err" in text
    assert "slurm-43.err" not in text


def test_fixed_iterations_are_not_reported_as_failed_convergence(tmp_path):
    fixtures.write_incar(tmp_path, IBRION="2", NSW="1", NELM="1", EDIFF="0", EDIFFG="0")
    (tmp_path/"OSZICAR").write_text("DAV: 1 -1 -2 0\n 1 F= -1\n")
    (tmp_path/"OUTCAR").write_text("General timing and accounting information\n")
    assert rpc("monitor", tmp_path)["status"] == "finished"
    fixtures.write_incar(tmp_path, IBRION="2", NSW="1", NELM="1")
    notes = rpc("monitor", tmp_path)["notices"]
    assert "NELM" in " ".join(notes) and "EDIFFG" in " ".join(notes)


def test_validation_checks_mesh_moments_restarts_and_preserves_line_endings(tmp_path):
    fixtures.write_poscar(tmp_path)
    fixtures.write_kpoints_mesh(tmp_path, mesh=(2,0,2))
    (tmp_path/"WAVECAR").touch()
    text = "NSW=10\r\nIBRION=-1\r\nISTART=1\r\nISPIN=2\r\nMAGMOM=3*2.0\r\nEDIFF=0\r\n"
    (tmp_path/"INCAR").write_bytes(text.encode())
    issues={item["code"] for item in rpc("validate", tmp_path)["issues"]}
    assert {"KPOINTS_grid", "MAGMOM_count", "ISTART_restart"} <= issues
    assert "EDIFF_range" not in issues
    diff=rpc("propose", tmp_path, codes=["IBRION_static"])
    assert diff["before"] == text
    assert diff["after"] == text.replace("NSW=10","NSW = 0")
    assert (tmp_path/"INCAR").read_bytes() == text.encode()


@pytest.mark.skipif(not os.environ.get("PHYSICS_REFERENCE_DIR"), reason="supply a read-only VASP Analyzer fixture root")
def test_reference_graphene_and_silicon():
    """Optional real-file checks. No input file is copied or modified."""
    root=Path(os.environ["PHYSICS_REFERENCE_DIR"])
    for name, gap, ef, seconds, n in (("Graphene", .028751,-2.16490846,102.057,2),
                                       ("Silicon", .734288,5.73984098,393.037,216)):
        data=rpc("compare",root/name)
        assert data["gap"] == pytest.approx(gap)
        assert data["fermi"] == pytest.approx(ef)
        assert data["elapsed_s"] == pytest.approx(seconds)
        assert len(data["convergence"]) == 1
        assert data["atoms"] == n
        assert data["bands"]["line_mode"]
        grid=rpc("load",root/name,page="charge")
        assert grid["integration"]["integral"] == pytest.approx(4*n,abs=.002)
    assert rpc("load",root/"Graphene",page="neb")["barrier"] == pytest.approx(9.8771)
    assert rpc("load",root/"Graphene",page="phonons")["n_qpoints"] == 153
    md=rpc("compare",root/"Graphene"/"md")
    assert len(md["convergence"]) == 1000
    assert md["energy"] == pytest.approx(-457.72398)


def test_three_cartesian_scales_are_applied_per_component(tmp_path):
    text="axes\n2 3 4\n1 0 0\n.25 1 0\n0 0 1\nSi\n1\nCartesian\n.5 .5 .5\n"
    (tmp_path/"POSCAR").write_text(text)
    structure=rpc("load",tmp_path,page="structure")
    np.testing.assert_allclose(structure["lattice"], [[2,0,0],[.5,3,0],[0,0,4]])
    np.testing.assert_allclose(structure["cart_coords"], [[1,1.5,2]])
    assert structure["volume"] == pytest.approx(24)
    with pytest.raises(ValueError,match="scale"):
        server.text_structure(text.replace("2 3 4","2 -3 4"))


def test_neb_inputs_require_consistent_images_and_fingerprint_changes(tmp_path):
    fixtures.case_neb(tmp_path)
    fixtures.write_kpoints_mesh(tmp_path)
    (tmp_path/"POTCAR").write_text("VRHFIN = C: s2p2\n")
    assert rpc("validate",tmp_path)["errors"] == 0
    old=rpc("input_fingerprint",tmp_path)
    pos=tmp_path/"02"/"POSCAR"
    pos.write_text(pos.read_text().replace("\n   C\n","\n   H\n"))
    assert rpc("input_fingerprint",tmp_path)["02/POSCAR"] != old["02/POSCAR"]
    issues={item["code"] for item in rpc("validate",tmp_path)["issues"]}
    assert "IMAGES_species_02" in issues
    pos.unlink()
    assert any(i["code"]=="IMAGES_missing_02" for i in rpc("validate",tmp_path)["issues"])


def test_phonon_parser_streams_text_without_full_file_read(tmp_path, monkeypatch):
    from vasp_analyzer.parsers.phonopy import parse_band_yaml
    path=phonon_fixtures.write_band_yaml(tmp_path)
    def reject(*args,**kwargs):
        raise AssertionError("YAML must be streamed")
    monkeypatch.setattr(Path,"read_text",reject)
    parsed=parse_band_yaml(path, want_eigenvectors=False)
    assert parsed.ok and len(parsed.value.bands)==11
    assert parsed.value.bands[0].eigenvectors is None


def test_fingerprint_skips_unrelated_projects_and_keeps_late_inputs(tmp_path, monkeypatch):
    (tmp_path/"archive").mkdir()
    (tmp_path/"archive"/"POSCAR").touch()
    for i in range(405):
        (tmp_path/f"000-log-{i}").touch()
    actual = os.scandir
    visited = []
    def tracked(path):
        visited.append(Path(path))
        return actual(path)
    with monkeypatch.context() as m:
        m.setattr(os, "scandir", tracked)
        assert server.fingerprint(tmp_path) == ()
        assert visited == [tmp_path]
        (tmp_path/"POSCAR").touch()
        assert server.fingerprint(tmp_path)


@pytest.mark.parametrize("alias,source", [
    ("Band","INCAR"), ("BANDS","PARCHG.123"), ("structure","custom_band.dat"),
    ("Md","xdatcar"), ("NEB","nebef.dat"), ("neb/123","CONTCAR"), ("0","OUTCAR"),
])
def test_fingerprint_follows_data_aliases_and_replaced_files(tmp_path, alias, source):
    root = tmp_path/"project"
    dest = tmp_path/"data"
    dest.mkdir()
    link = root/alias
    link.parent.mkdir(parents=True)
    link.symlink_to(dest, target_is_directory=True)
    baseline = server.fingerprint(root)
    path = dest/source
    path.write_text("abc")
    old = server.fingerprint(root)
    assert old != baseline
    stamp = path.stat().st_mtime_ns
    replacement = tmp_path/"new"
    replacement.write_text("xyz")
    os.utime(replacement, ns=(stamp, stamp))
    replacement.replace(path)
    assert server.fingerprint(root) != old
    path.unlink()
    assert server.fingerprint(root) == baseline


def test_phonon_cache_follows_nested_symlink_and_supplementary_dos(tmp_path):
    root = tmp_path/"project"
    results = tmp_path/"outputs"
    results.mkdir()
    phonon_fixtures.write_band_yaml(results)
    (root/"phonons").mkdir(parents=True)
    (root/"phonons"/"dispersion").symlink_to(results, target_is_directory=True)
    assert rpc("load", root, page="phonons")["dos"] is None
    (results/"separate").mkdir()
    dos = phonon_fixtures.write_total_dos(results/"separate")
    assert rpc("load", root, page="phonons")["dos"]
    dos.unlink()
    assert rpc("load", root, page="phonons")["dos"] is None
