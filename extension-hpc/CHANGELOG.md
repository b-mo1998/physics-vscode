# HPC — Cluster Manager

## 0.6.0

- Maintain compatibility with Physics 0.6.0. The optional Physics agent can read queue status for a shared calculation and offer to fill its CPU MPI resource form. The dashboard keeps user control of job submission and cancellation.

## 0.5.0

- Install Cluster Manager independently in regular VS Code. Existing HPC3 settings, pinned projects and command IDs carry over from HPC Connections.
- Save an existing SSH alias and starting folder as a profile. Open, edit or remove it without changing your SSH configuration.
- Start a remote terminal in the open SSH folder even when Physics — Scientific Workspaces is absent.
- Distinguish the editor connection from its HPC3 job and see how much time remains on the allocation.
- Find **Running Jobs**, **Jobs Waiting to Start**, transitional states and **Job History** separately. Read queue reasons and requested time alongside resource details.
- Keep HPC3 job controls separate from ordinary SSH workspaces. Cancelling a job rechecks the selected job and connection settings after confirmation.
- Open pinned projects on the intended SSH host, including folders that share a path with a local directory.
- Choose whether to install Physics on the SSH host for VASP job previews. The rest of Cluster Manager works independently.
