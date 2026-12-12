"""Cheap adapter around the pinned VASP Analyzer discovery helpers.

The desktop core counts every MD step at startup. Here discovery needs only
to decide whether an animation/series is available. Exact counts come from
the incremental readers and never delay opening an unrelated page.
"""
from __future__ import annotations

from pathlib import Path
import re

import numpy as np
from vasp_analyzer.core.errors import Issue
from vasp_analyzer.models.calculation import Calculation
from vasp_analyzer.models.files import FileStatus
from vasp_analyzer.services import discovery as core
from vasp_analyzer.services.validation import validate_consistency
from vasp_analyzer.parsers.doscar import peek_doscar_header
from vasp_analyzer.parsers.oszicar import _RE_STEP

_MAX_PEEK = 4 * 1024**2


def _steps(path: Path, frames: bool) -> int:
    count = 0
    try:
        with path.open("rb") as source:
            while source.tell() < _MAX_PEEK:
                row = source.readline(64 * 1024)
                if not row:
                    break
                if frames:
                    if re.match(rb"\s*(?:direct|cartesian)\s+configuration\s*=", row, re.I):
                        count += 1
                        if count == 2:
                            break
                elif _RE_STEP.match(row.decode(errors="replace")):
                    return 1
    except OSError:
        return 0
    return count


def _check_headers(index, context, issues):
    out = context.get("outcar")
    if out is not None:
        # VASP can round up NBANDS to suit the process layout. The initial
        # INCAR echo is only the requested count. Use the actual runtime row.
        with index.path_for("outcar").open("rb") as f:
            head = f.read(512 * 1024)
        dims = re.search(rb"\bNKPTS\s*=\s*(\d+)[^\n]*\bNBANDS\s*=\s*(\d+)", head)
        if dims:
            out.n_kpoints, out.n_bands = map(int, dims.groups())
    structure = context.get("structure")
    eigen = context.get("eigenval_header")
    if eigen and structure and eigen.n_ions and eigen.n_ions != structure.n_atoms:
        index.get("eigenval").status = FileStatus.INCONSISTENT
        context.pop("eigenval_header")
        issues.append(Issue("eigenval_inconsistent",
                            f"EIGENVAL has {eigen.n_ions} ions but the structure has {structure.n_atoms}. "
                            "Select files from the same calculation to enable bands.", source="EIGENVAL"))
    if index.has("doscar"):
        header = peek_doscar_header(index.path_for("doscar"))
        if header and (not np.isfinite(header.e_fermi) or header.n_points <= 0):
            index.get("doscar").status = FileStatus.MALFORMED
            issues.append(Issue("doscar_malformed", "DOSCAR has an invalid energy grid or Fermi level. "
                                "Check whether VASP finished writing it.", source="DOSCAR"))
        elif header and not structure and eigen and header.n_ions and eigen.n_ions != header.n_ions:
            index.get("doscar").status = FileStatus.INCONSISTENT
            issues.append(Issue("doscar_inconsistent", "DOSCAR and EIGENVAL have different ion counts. "
                                "DOSCAR and its Fermi level were ignored.", source="DOSCAR"))


def discover_with_layout(opened, layout):
    issues = []
    index = core.scan_directory(layout.electronic)
    for role in ("poscar", "contcar", "incar", "kpoints", "w90_win"):
        entry = index.get(role)
        if entry.usable and entry.size > 32 * 1024**2:
            entry.status = FileStatus.MALFORMED
            issues.append(Issue("input_oversize", f"{entry.name} is larger than 32 MiB. "
                                "Verify the file type and inspect it separately.", source=entry.name))

    metadata, context = core._collect_metadata(index, issues)
    _check_headers(index, context, issues)
    if any(i.code == "eigenval_inconsistent" for i in issues):
        metadata.n_bands = metadata.n_kpoints = metadata.n_electrons = None
    consistency = validate_consistency(index, context, issues)
    core._apply_outcar_metadata(metadata, context, consistency.outcar_trusted)
    metadata.e_fermi = consistency.fermi_candidate

    md = core.scan_directory(layout.md)
    context["md_index"] = md
    if md.has("xdatcar"):
        context["xdatcar_frames"] = _steps(md.path_for("xdatcar"), True)
    if md.has("oszicar"):
        context["oszicar_steps"] = _steps(md.path_for("oszicar"), False)
    context.update(core._collect_neb_context(layout.neb))
    capabilities = core._determine_capabilities(index, context, consistency)
    return Calculation(
        directory=layout.electronic, index=index, capabilities=capabilities, metadata=metadata,
        issues=issues, opened_directory=opened if opened != layout.electronic else None,
        md_directory=layout.md, md_index=md, neb_directory=layout.neb,
        neb_index=context["neb_index"], volumetric_sources=context.get("volumetric_sources") or [],
    )
