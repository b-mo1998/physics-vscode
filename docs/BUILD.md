# Build the VS Code extensions

For normal installation, use the [ready-made downloads](../README.md#1-download-an-extension).

## From source

Use Node.js 22 with npm. From the root of this repository, run the following commands.

```sh
npm ci
npm run typecheck
npm test
npm run package:extensions
```

Both VSIX files are written to `build/extensions/`. Install them individually through **Extensions → … → Install from VSIX…**. The tests need permission to create local sockets.

## Scientific tests

Use a separate Python 3.13 virtual environment. On macOS or Linux, run the following from the repository root.

```sh
python3.13 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
PYTHONPATH=backend/vendor:tests QT_QPA_PLATFORM=offscreen .venv/bin/python -m pytest tests -q -rs
```

Some reference tests require external datasets and may skip. Normal extension use only requires the [runtime packages](../backend/requirements.txt).

## Project layout

- [Physics](../extension/) contains the workspace extension, calculation viewer and optional MCP connector.
- [HPC](../extension-hpc/) contains the local SSH and HPC3 controls.
- [Backend](../backend/) contains the scientific readers and analysis logic.

The build stages a headless subset of the scientific backend and includes the applicable library notices. Keep calculation data, credentials, licensed pseudopotentials and local SSH settings out of commits and issue reports.
