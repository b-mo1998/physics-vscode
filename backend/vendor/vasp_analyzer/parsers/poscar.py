"""POSCAR / CONTCAR parser.

Written by hand rather than delegating to pymatgen: the format is small and
regular, this keeps startup fast, and it lets us degrade gracefully on VASP 4
files that omit the species line (pymatgen raises there). Symmetry analysis —
the part that genuinely needs spglib — is delegated in
:mod:`vasp_analyzer.services.symmetry`.

Physics IDE 0.4 patch to VASP Analyzer 76892bc (MIT). Support independent
Cartesian scale factors and validate dimensions before allocating atom arrays.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from ..core.errors import Issue, ParseResult, Severity, safe_parser
from ..core.logging_setup import get_logger
from ..models.structure import StructureData

log = get_logger("parsers.poscar")


def _is_int_list(tokens: list[str]) -> bool:
    if not tokens:
        return False
    for token in tokens:
        try:
            int(token)
        except ValueError:
            return False
    return True


@safe_parser("POSCAR")
def parse_poscar(path: Path, source: str | None = None) -> ParseResult[StructureData]:
    path = Path(path)
    label = source or path.name
    lines = path.read_text(errors="replace").splitlines()
    if len(lines) < 7:
        return ParseResult.failure(
            "poscar_truncated",
            f"{label} is too short to describe a structure.",
            source=label,
        )

    issues: list[Issue] = []
    comment = lines[0].strip()

    scales = []
    for token in lines[1].split():
        try:
            scales.append(float(token.replace("D", "E").replace("d", "e")))
        except ValueError:
            break  # trailing comment
    if (len(scales) not in (1, 3) or not np.isfinite(scales).all() or 0 in scales
            or (len(scales) == 3 and min(scales) < 0)):
        return ParseResult.failure("poscar_scale",
            f"{label} requires one nonzero scale or three positive Cartesian scales.", source=label)
    scale = scales[0] if len(scales) == 1 else np.asarray(scales)
    vectors = np.array(
        [[float(x) for x in lines[i].split()[:3]] for i in range(2, 5)], dtype=float
    )
    if vectors.shape != (3, 3) or not np.isfinite(vectors).all() or abs(np.linalg.det(vectors)) < 1e-12:
        return ParseResult.failure("poscar_lattice",
            f"{label} requires three finite, linearly independent lattice vectors.", source=label)
    if len(scales) == 1 and scale < 0:
        # A negative scale is a target volume in Å³.
        current = abs(np.linalg.det(vectors))
        scale = (abs(scale) / current) ** (1.0 / 3.0) if current > 0 else 1.0
    lattice = vectors * scale

    species_tokens = lines[5].split()
    if _is_int_list(species_tokens):
        # VASP 4 style: no species line, counts come first.
        counts = [int(t) for t in species_tokens]
        names = [f"El{i + 1}" for i in range(len(counts))]
        cursor = 6
        issues.append(
            Issue(
                code="poscar_no_species",
                message=(
                    f"{label} uses the VASP 4 format and does not name its elements."
                ),
                detail="Element labels are placeholders; species come from POTCAR.",
                severity=Severity.WARNING,
                source=label,
            )
        )
    else:
        names = species_tokens
        counts = [int(float(t)) for t in lines[6].split()]
        cursor = 7

    if len(names) != len(counts):
        return ParseResult.failure(
            "poscar_species_mismatch",
            f"{label} lists {len(names)} elements but {len(counts)} atom counts.",
            source=label,
        )

    if any(n < 0 for n in counts) or sum(counts) > len(lines) - cursor:
        return ParseResult.failure("poscar_atom_counts",
            f"{label} has negative atom counts or too few rows for the declared counts.", source=label)
    species: list[str] = []
    for name, count in zip(names, counts):
        species.extend([name] * count)
    n_atoms = len(species)
    if n_atoms == 0:
        return ParseResult.failure(
            "poscar_no_atoms", f"{label} contains no atoms.", source=label
        )

    selective = False
    if cursor < len(lines) and lines[cursor].strip()[:1].upper() == "S":
        selective = True
        cursor += 1

    if cursor >= len(lines):
        return ParseResult.failure(
            "poscar_no_coordinates",
            f"{label} declares atoms but contains no coordinates.",
            source=label,
        )

    mode = lines[cursor].strip()[:1].upper()
    cartesian = mode in ("C", "K")
    cursor += 1

    coords = np.zeros((n_atoms, 3), dtype=float)
    flags = np.ones((n_atoms, 3), dtype=bool) if selective else None
    read = 0
    for raw in lines[cursor : cursor + n_atoms]:
        tokens = raw.split()
        if len(tokens) < 3:
            break
        coords[read] = [float(t) for t in tokens[:3]]
        if flags is not None and len(tokens) >= 6:
            flags[read] = [t.upper().startswith("T") for t in tokens[3:6]]
        read += 1

    if read < n_atoms:
        return ParseResult.failure(
            "poscar_truncated_coordinates",
            f"{label} lists {n_atoms} atoms but only {read} coordinate rows.",
            source=label,
        )

    if not np.isfinite(coords).all():
        return ParseResult.failure("poscar_coordinates",
            f"{label} contains non-finite coordinates.", source=label)
    if cartesian:
        coords = coords * scale @ np.linalg.inv(lattice)

    log.info("Parsed %s: %d atoms, %s", label, n_atoms, "".join(names))

    structure = StructureData(
        lattice=lattice,
        species=species,
        frac_coords=coords,
        comment=comment,
        source=label,
        selective_dynamics=flags,
    )
    return ParseResult.success(structure, issues)
