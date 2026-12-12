# HPC — Cluster Manager

Open a project over SSH in regular VS Code, start a terminal in its folder, and pin it for next time. On UCI’s HPC3, you can also reuse an editor session, check the Slurm queue, and cancel a job after reviewing it.

## Start in VS Code

1. In **desktop VS Code 1.109 or later**, open a local window. Select **Extensions → … → Install from VSIX…** and choose `physics-hpc-0.6.0.vsix`. Cluster Manager runs on your computer.
2. For remote folders, install or enable Microsoft **Remote - SSH** and make sure OpenSSH is available on your computer.
3. Select the **HPC** icon with two stacked servers on the left. If the icon is hidden, run **HPC: Open Cluster Dashboard** from the Command Palette.

Choose the connection that fits your cluster.

| Destination | Where to start |
| --- | --- |
| UCI HPC3 | Select **Set up HPC3…** on first use, then **Connect to HPC3** on future visits. |
| An existing SSH host | Select **SSH Cluster Profiles… → Add SSH cluster profile…**. Enter your SSH alias and an absolute remote folder path. Click the saved host under **Saved SSH Clusters** to open it. |
| A one-time SSH connection | Select **SSH Cluster Profiles… → Browse SSH hosts…**. |

Saved profiles open ordinary SSH workspaces. Cluster Manager’s editor allocations and job controls are specific to HPC3. You can use SSH, pins and the HPC3 queue without installing Python or the Physics extension.

## Connect to HPC3

You need an HPC3 account and an established key-based SSH login that can run without interactive prompts. Complete the cluster’s login setup and verify its host key before connecting. Enter the **path** to your local private key. Never paste the key itself.

- **Default project folder** opens the same remote folder each time. Leave it blank to resume the last HPC3 project or start in your home folder on first use.
- **Slurm account** and **Editor session length** apply when requesting a new editor job. You can leave the account blank if you only reuse existing sessions.
- **Submit allocation** requests time for VS Code on a compute node. Your VASP calculation is a separate job. If an editor job is already waiting, let it start and connect again. Stopping the connection attempt leaves submitted jobs in place.

The connector checks a generated SSH configuration before selecting it in VS Code. This file includes your previous SSH configuration. Your original file stays intact.

## Work in the remote window

Check the folder in Explorer and review workspace trust for the project you opened. Select **Open Remote Terminal**. Run `pwd` to verify the directory. Use **Pinned projects → Pin current folder** or **+ Add project** on the dashboard to save a shortcut.

A running **Editor session** can coexist with **Disconnected** in a local window. Click **Connect to HPC3** to open the workspace. If Explorer stalls, expand **Connection checks**, click **Refresh** and read the first failed check. **Open home folder** lets you try the home filesystem while keeping your project default. Save edits before reconnecting.

## Read the HPC3 queue

- **Running jobs** shows work in progress, including the editor session. CPU and GPU figures describe scheduler resources. They do not measure live utilization.
- **Jobs waiting to start** shows requested time and the reason Slurm gives for the wait. The requested time is the job’s maximum runtime.
- **Other job states** appears for jobs starting, finishing or suspended.
- **Job history** shows up to 20 finished jobs from the last 24 hours. Slurm accounting can lag behind the queue.

Expand a job for details. For a current job, choose **View Slurm details** for its full record. **Cancel job…** asks for confirmation. Cancelling the editor job disconnects VS Code.

## Optional VASP job previews

Install **Physics — Scientific Workspaces** on the SSH host from the remote window. Open the calculation with **Physics: Open Calculation Folder**, save your inputs, then select **HPC → Preview VASP Job…**. Review the input checks, resources and generated script. Use **Test modules and Slurm without submitting** before **Submit reviewed job…**. Submission requires a separate confirmation.
