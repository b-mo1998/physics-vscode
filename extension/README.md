# Physics — Scientific Workspaces

Open a VASP run in desktop VS Code. Inspect the crystal, compare results, validate your inputs and follow convergence in the same window. Physics works independently with local files or a Remote SSH workspace. Reading existing results requires no VASP license key, AI account or cluster manager.

## Your first calculation

1. In VS Code 1.109 or later, choose **Extensions → … → Install from VSIX…** and select `physics-science-0.6.0.vsix`. For remote work, install it in the **SSH** window too.
2. Open a project you trust. Select the **atom icon → Setup & Help**. If the icon is hidden, run **Physics: Setup and Help** from the Command Palette.
3. Verify the computer and Python environment. If setup is needed, select **Set up Python…** to create a private environment, or **Choose Python → Choose interpreter** for an existing one.
4. Select **Try Graphene Example**. Rotate the unit cell and open **Bands & DOS**. The two model bands meet at K. This example uses an analytical model with a 2.7 eV hopping parameter, an energy zero at the crossing and no submission inputs.
5. Select **Open Calculation Folder** and choose the directory for one run. Use **Open File** to inspect a single file. The **Files and Folders** section lists your VS Code workspace. Click a name to open it or the arrow to browse. From Explorer, right-click and choose **Open in Physics**.

## Which folder will a tool use?

Under **Research Tools**, check **Calculation** and hover for the full path. **Browse All Tools** shows the full path and explains each tool. Select a different Physics tab to change the target. Running `cd` in a terminal leaves that selection unchanged. With no calculation selected, a tool will ask for a folder.

Use **Pinned Calculations → Pin a Folder…** for a favorite. **Recent Calculations** appears after opening a run. Open a pin to inspect it without changing the workspace.

| What you want to see | What to open |
| --- | --- |
| Unit cell, bonds and symmetry | **Structure** with POSCAR or CONTCAR. Faded atoms are periodic images. |
| Coordinates and constraints | **Atom editor** for POSCAR, CONTCAR or a .vasp file. Review the document before saving. |
| Electronic states | **Bands & DOS** with EIGENVAL, KPOINTS or DOSCAR. Matching PROCAR enables projected bands and supported spin textures. Compatible Wannier90 files enable overlays. |
| Isosurfaces, sections and planar averages | **Charge** with CHGCAR, CHG, ELFCAR or LOCPOT. Check the field type and units. |
| Atomic trajectories | **Dynamics** with XDATCAR. Additional thermodynamic traces depend on accompanying outputs. |
| Reaction barrier | **NEB path** on the parent of the numbered image folders. |
| Lattice vibrations | **Phonons** with Phonopy band.yaml. Mode animation requires eigenvectors. |
| Inputs and outputs | **Files** shows which files were found and lets you inspect them. |

## Work with a run

- **Compare Calculations** accepts up to six folders. Check composition, k-point paths and energy references. A sampled gap depends on the available k-points. Plot exports include PNG, SVG, image-based PDF and CSV.
- **Validate Inputs** checks supported file combinations and settings. Review proposed INCAR edits before applying them. Use the editor to undo or save.
- **Monitor Convergence** follows OSZICAR and OUTCAR while visible. A finished job can still require scientific review.
- **Preview Slurm Job** generates a CPU MPI script. Enter your own account, partition, module names and executable in the form or remote `physics.job.*` settings. Test the script and review inputs before confirming submission on a Linux SSH host.
- **Calculation History** tracks observed input changes, notes, results and job receipts. Opening a calculation can create `.physics-ide/` in that folder. History needs write access. POTCAR contributes a hash only.

## Let an agent work with a calculation

1. Open a calculation and select **Agent tools** beside **Run history**. If you are new to Physics MCP, choose **Set up MCP connector…**. Install the connector, choose **Copy JSON** and merge the physics entry into your client’s MCP settings on the same host. Restart the client. This requires Node.js 18+ and a client that supports local stdio servers. Each assistant has its own account and usage limits.
2. Choose **Share this calculation → Start sharing**. Read the target and permission summary. Keep the selected calculation visible for figures. Sharing is off by default and ends after an hour, when you close the tab or when you click **Sharing** in the status bar.

> Use only the Physics MCP tools. Call get_current_calculation and get_view, check the plot against its underlying values and explain the energy reference. Offer a note with add_research_note. Do not edit inputs or run jobs.

MCP clients on your account and host can read the shared data, including plots, permitted inputs and research notes. Results may reach your provider. Use only permitted data. The connector excludes POTCAR content, general commands, job submission and cancellation. It can change the view. Physics asks you to confirm each note, input edit and job draft. VS Code Auto Save may persist approved edits. File and shell access in the agent itself are separate. To avoid direct changes, restrict those permissions in your client.

## Python and remote access

Setup runs where your files live. Use 64-bit Python 3.12–3.14 with venv and pip. Python 3.13 is recommended. After confirmation the installer downloads binary wheels into a new environment and selects it after a successful health check. For restricted clusters, use an existing environment with the packages listed in `backend/requirements.txt`. Check **Setup & Help → Run diagnostics** if analysis fails. Large grids and trajectory indexes need temporary disk space on the calculation host.

Use the separate **HPC — Cluster Manager** locally for SSH profiles and HPC3 job controls. Optional MCP clients use their own accounts. No AI API is included.

The first-party extension and VASP Analyzer core are MIT licensed. See `LICENSE`, `backend/vendor/VASP-ANALYZER-LICENSE` and `dist/THIRD-PARTY-NOTICES.txt`.
