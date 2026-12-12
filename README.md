# Physics for VS Code

Explore VASP calculations, inspect crystal structures and follow jobs from your editor. Start with **Physics** to try the built-in graphene example. Add **HPC** when you need a remote workspace.

Created by [Brandon Momanyi](https://github.com/b-mo1998) · [MIT license](LICENSE) · [Releases](https://github.com/b-mo1998/physics-vscode/releases)

## 1. Download an extension

| I want to… | Download | Install on |
| --- | --- | --- |
| Open VASP files, plot bands or check convergence | [Physics — Scientific Workspaces](https://github.com/b-mo1998/physics-vscode/releases/download/v0.6.0/physics-science-0.6.0.vsix) | The computer with your calculation files |
| Connect over SSH, pin folders or check UCI HPC3 jobs | [HPC — Cluster Manager](https://github.com/b-mo1998/physics-vscode/releases/download/v0.6.0/physics-hpc-0.6.0.vsix) | Your local computer |

Each download is a ready-to-install `.vsix` file. You can use either extension on its own. For remote analysis, install HPC locally and Physics in your SSH window.

## 2. Install in desktop VS Code

1. Open **VS Code 1.109 or later**. Click **Extensions** in the left toolbar.
2. Click **…** at the top of the Extensions panel → **Install from VSIX…**.
3. Select the downloaded file. Reload the window if prompted.

You can also open the Command Palette with **⇧⌘P** on Mac or **Ctrl+Shift+P** on Windows and Linux and search for **Install from VSIX**.

## 3. Try Physics with graphene

You can try the example without a cluster account or VASP installation.

1. Open a folder you trust. Select the **atom icon → Setup & Help**.
2. If Python is missing, install [Python 3.13](https://www.python.org/downloads/). Select **Set up Python…** to prepare the scientific packages. The first setup needs internet access. You can also select an existing environment.
3. Choose **Try Graphene Example**. Drag the structure to rotate it and scroll to zoom. Faded atoms show neighboring cells.
4. Open **Bands & DOS**. The model’s two bands meet at **K**. Select **Export ↗ → PNG** to save the plot.

![Graphene in the Physics viewer with Try Graphene Example in the left sidebar](docs/images/structure.png)

<details>
<summary>Check your result against the graphene band plot</summary>

![Two graphene model bands meeting at K at zero electron volts](docs/images/graphene-bands.png)

</details>

**Ready for your own files?** Select **Open Calculation Folder** and choose a single run. Use **Open File** for an individual structure. For multiple runs, open **Research Tools → Compare Calculations**.

| Task | View | Files to look for |
| --- | --- | --- |
| Inspect or edit atoms | Structure or Atom editor | POSCAR or CONTCAR |
| Plot electronic states | Bands & DOS | EIGENVAL, KPOINTS, DOSCAR and optional PROCAR |
| Inspect electron density | Charge | CHGCAR |
| Follow a relaxation | Live monitor | OSZICAR and OUTCAR |
| Record an observation | Run history → Research notes | A writable calculation folder |

[Physics guide · projections, trajectories, phonons, input checks and optional tools](extension/README.md)

## 4. Connect to a cluster with HPC

Install [Remote - SSH](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-ssh) and make sure OpenSSH works on your computer. Click the **stacked servers icon** in the left toolbar.

- **Existing SSH host** — Choose **SSH Cluster Profiles… → Add SSH cluster profile…**, enter an SSH alias and an absolute remote folder, then select the saved host.
- **UCI HPC3** — Start with a working key-based login. Choose **Set up HPC3…**, enter your username, key file path and default project folder, then select **Connect to HPC3**. A new editor allocation requires your confirmation. Never paste a private key into a field.

When the remote window opens, choose **Open Remote Terminal**. Run `hostname` and `pwd` to check the host and folder. To analyze data there, repeat the Physics installation and Python setup in that SSH window.

<details>
<summary>See the HPC3 dashboard and understand the job list</summary>

![HPC3 dashboard showing a simulated editor session and a running calculation](docs/images/queue-example.png)

The **Editor session** keeps your workspace available. Cancelling it disconnects the editor. **Running jobs** shows resources and time remaining. **Jobs waiting to start** shows the scheduler’s reason for the wait. The example above uses simulated jobs.

</details>

[HPC guide · connection settings, pinned projects and Slurm jobs](extension-hpc/README.md)

## Troubleshooting

| Symptom | First check |
| --- | --- |
| The sidebar icon is missing | Open the Command Palette and run **Physics: Setup and Help** or **HPC: Open Cluster Dashboard**. Check that the extension is enabled in this window. |
| Python setup fails | Open **Setup & Help → Run diagnostics**. Check the host and interpreter. On restricted clusters, use a prepared environment with [these packages](backend/requirements.txt). |
| A plot is empty | Open the folder for one calculation and check **Files** for missing or incompatible outputs. |
| The editor job is running but Explorer is empty | Open **HPC → Dashboard → Connection checks**. Refresh and review the first failed check. |

Tested with macOS and Linux over SSH. Native Windows and Linux desktop verification remains open. The HPC3 scheduler controls are specific to UCI.

[Build from source](docs/BUILD.md) · [Report an issue](https://github.com/b-mo1998/physics-vscode/issues)
