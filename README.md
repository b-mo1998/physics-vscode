# Physics for VS Code

Explore VASP calculations, inspect crystal structures and track convergence from your editor. Start with **Physics** to try the built-in graphene example.

Created by [Brandon Momanyi](https://github.com/b-mo1998) · [MIT license](LICENSE) · [Releases](https://github.com/b-mo1998/physics-vscode/releases)

## 1. Download Physics

[**Download Physics for VS Code · 0.6.1**](https://github.com/b-mo1998/physics-vscode/releases/download/v0.6.1/physics-science-0.6.1.vsix)

Save the `.vsix` installer. You can use Physics locally or in a Remote SSH window.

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

![Two graphene model bands meeting at K at zero electron volts](docs/images/graphene-bands.png)


**Ready for your own files?** Select **Open Calculation Folder** and choose a single run. Use **Open File** for an individual structure. For multiple runs, open **Research Tools → Compare Calculations**.

| Task | View | Files to look for |
| --- | --- | --- |
| Inspect or edit atoms | Structure or Atom editor | POSCAR or CONTCAR |
| Plot electronic states | Bands & DOS | EIGENVAL, KPOINTS, DOSCAR and optional PROCAR |
| Inspect electron density | Charge | CHGCAR |
| Follow a relaxation | Live monitor | OSZICAR and OUTCAR |
| Record an observation | Run history → Research notes | A writable calculation folder |

[Physics guide · projections, trajectories, phonons, input checks and optional tools](extension/README.md)

## 4. Open a remote calculation

1. Install [Remote - SSH](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-ssh) on your computer.
2. Run **Remote-SSH: Connect to Host…** from the Command Palette. Choose a configured host and open your calculation folder.
3. Install Physics in the SSH window. Under **Setup & Help**, choose Python on the remote computer. Select **Open Calculation Folder** to explore the run.

## Troubleshooting

| Symptom | First check |
| --- | --- |
| The sidebar icon is missing | Open the Command Palette and run **Physics: Setup and Help**. Check that the extension is enabled in this window. |
| Python setup fails | Open **Setup & Help → Run diagnostics**. Check the host and interpreter. On restricted clusters, use a prepared environment with [these packages](backend/requirements.txt). |
| A plot is empty | Open the folder for one calculation and check **Files** for missing or incompatible outputs. |

Tested with macOS and Linux over SSH. Native Windows and Linux desktop verification remains open.

[Build from source](docs/BUILD.md) · [Report an issue](https://github.com/b-mo1998/physics-vscode/issues)
