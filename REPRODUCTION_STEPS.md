# Nx Plugin Worker Isolation Hang on Windows — Reproduction & Fix

## Bug Summary

On Windows, `NX_ISOLATE_PLUGINS=true` (the default) causes Nx commands to hang indefinitely during project graph creation. This affects `postinstall`, `nx serve`, `nx build`, and any command that loads Nx plugins in isolated worker processes.

## Root Cause

`child_process.spawn()` on Windows blocks the Node.js event loop for **3–5 seconds per worker** due to:
- Windows `CreateProcessW` system call overhead
- Antivirus software (e.g. Windows Defender) scanning the spawned `node.exe`

When multiple plugin workers are spawned sequentially, the event loop is blocked for the duration of each `spawn()` call. During this time, the parent process cannot:
- Poll named-pipe IPC sockets to connect to previously spawned workers
- Process any I/O callbacks

This creates a race condition:

```
t=0.0s   spawn(worker-0)        — blocks event loop ~3s
t=3.0s   spawn(worker-0) returns
t=3.0s   spawn(worker-1)        — blocks event loop ~5s ← CRITICAL
t=5.0s   worker-0 timeout (5s)  — worker-0 exits with code 1
t=8.0s   spawn(worker-1) returns
t=8.0s   parent polls worker-0  — worker is already dead
t=8.0s+  parent polls forever   — HANG
```

The worker's 5-second connection timeout (`setErrorTimeout(5000, ...)` in `plugin-worker.ts`) expires while the parent's event loop is blocked by the second `spawn()`, so the parent never gets a chance to connect. The parent then polls the dead worker's IPC socket indefinitely (up to 10,000 attempts at 10ms intervals = 100+ seconds, but since the socket never becomes available, it just loops).

## Environment

- **OS**: Windows 10/11
- **Node.js**: 22.x LTS (also reproducible on other versions)
- **Nx**: 21.x (tested on 21.3.1, bug exists in latest `master`)
- **Antivirus**: Windows Defender (or other real-time scanning AV)
- **Project**: Any Nx workspace with 2+ plugins loaded in isolation

## Prerequisites

- A Windows machine with Windows Defender (or similar AV) real-time protection enabled
- Node.js 22.x LTS installed
- An Nx monorepo workspace with multiple plugins (e.g. `@nx/angular`, `@nx/js`, etc.)

## Steps to Reproduce

### 1. Ensure isolated plugins are enabled (default)

```powershell
# Make sure NX_ISOLATE_PLUGINS is NOT set to false
[System.Environment]::GetEnvironmentVariable("NX_ISOLATE_PLUGINS", "User")
# Should return $null or "true"
```

If it's set to `false`, remove it:
```powershell
[System.Environment]::SetEnvironmentVariable("NX_ISOLATE_PLUGINS", $null, "User")
# Restart your terminal after changing environment variables
```

### 2. Clear all caches

```powershell
Remove-Item -Recurse -Force .nx -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force node_modules/.cache -ErrorAction SilentlyContinue
```

### 3. Trigger project graph creation

Any of the following commands will trigger the hang:

```powershell
# Option A: Run postinstall
node node_modules/nx/bin/post-install

# Option B: Serve a project
npx nx serve <project-name>

# Option C: Build a project
npx nx build <project-name>

# Option D: Show the project graph
npx nx graph
```

### 4. Observe the hang

The command will appear to hang indefinitely with no output. On affected systems, it will never complete unless killed with Ctrl+C or `taskkill`.

### Important Notes on Reproducibility

This bug is **intermittent** and depends on several Windows-specific factors:

1. **Windows Defender caching**: After the first scan of `node.exe`, Defender caches the result and subsequent spawns are faster. The bug is most likely to trigger:
   - After a Node.js version change
   - After clearing Windows Defender's cache
   - After a system restart
   - On first use of a new `node.exe` binary

2. **System load**: Higher CPU/disk load increases `spawn()` blocking time, making the race condition more likely.

3. **Number of plugins**: More plugins = more sequential spawns = higher chance of the event loop being blocked long enough for earlier workers to time out.

### Reliable reproduction with instrumentation

To reliably demonstrate the timing issue, add instrumentation to `node_modules/nx/src/project-graph/plugins/isolation/plugin-pool.js` (or the equivalent `isolated-plugin.js`):

```javascript
// Before the spawn() call, add:
const spawnStart = Date.now();
console.error(`[DEBUG] spawn() starting at t=${spawnStart - globalStartTime}ms`);

// After spawn() returns, add:
const spawnEnd = Date.now();
console.error(`[DEBUG] spawn() took ${spawnEnd - spawnStart}ms`);
```

On affected Windows systems, you'll see spawn times of 3000–5000+ ms, confirming the event loop blocking.

## The Fix (3 parts)

### Files changed

- `packages/nx/src/project-graph/plugins/isolation/isolated-plugin.ts`
- `packages/nx/src/project-graph/plugins/isolation/plugin-worker.ts`

### 1. Yield event loop before each `spawn()` call

In `isolated-plugin.ts`, before the `spawn()` call in `startPluginWorker()`:

```typescript
// Yield the event loop before spawning to allow pending I/O callbacks
// (e.g. named-pipe polling for previously spawned workers) to fire.
await new Promise<void>((resolve) => setTimeout(resolve, 0));
```

**Why**: This allows the event loop to process pending I/O callbacks (like named-pipe connection polling) between spawn calls, preventing earlier workers from timing out while waiting.

### 2. Early exit detection for workers

In `isolated-plugin.ts`, in the polling `Promise` inside `startPluginWorker()`:

```typescript
let workerExited = false;
let workerExitCode: number | null = null;
const earlyExitHandler = (code: number | null) => {
  workerExited = true;
  workerExitCode = code;
};
worker.once('exit', earlyExitHandler);

const id = setInterval(async () => {
  if (workerExited) {
    clearInterval(id);
    reject(new Error(
      `Plugin worker for "${name}" exited with code ${workerExitCode} before a connection could be established.`
    ));
    return;
  }
  // ... existing polling logic ...
}, 10);
```

**Why**: Without this, if a worker dies before the parent connects, the parent polls a dead process's IPC socket for 100+ seconds before giving up. This change detects the death immediately and provides a clear error message.

### 3. Increase connection timeout on Windows

In `plugin-worker.ts`:

```typescript
const connectTimeoutMs = process.platform === 'win32' ? 30_000 : 5_000;

let connectErrorTimeout = setErrorTimeout(
  connectTimeoutMs,
  `The plugin worker for ${expectedPluginName} is exiting as it was not connected to within ${connectTimeoutLabel}.`
);
```

**Why**: The 5-second timeout is too short for Windows where each `spawn()` can block the event loop for 3–5 seconds. A 30-second timeout on Windows gives the parent process enough time to connect even when multiple workers are being spawned sequentially.

## Verification

After applying the fix:

```powershell
$env:NX_ISOLATE_PLUGINS="true"

# Clear caches
Remove-Item -Recurse -Force .nx -ErrorAction SilentlyContinue

# Run postinstall (should complete in ~10-15 seconds)
$sw = [Diagnostics.Stopwatch]::StartNew()
node node_modules/nx/bin/post-install
$sw.Stop()
Write-Host "Time: $($sw.Elapsed.TotalSeconds)s"

# Test nx serve (should start building without hanging)
npx nx serve <project-name>
```

### Consistency test

```powershell
$env:NX_ISOLATE_PLUGINS="true"
foreach ($i in 1..5) {
    Remove-Item -Recurse -Force .nx -ErrorAction SilentlyContinue
    $sw = [Diagnostics.Stopwatch]::StartNew()
    node node_modules/nx/bin/post-install 2>&1 | Out-Null
    $sw.Stop()
    Write-Host "Run $i : Exit=$LASTEXITCODE Time=$([math]::Round($sw.Elapsed.TotalSeconds,1))s"
}
```

Expected output (all runs complete successfully):
```
Run 1 : Exit=0 Time=16.7s
Run 2 : Exit=0 Time=13.4s
Run 3 : Exit=0 Time=12.8s
Run 4 : Exit=0 Time=12.6s
Run 5 : Exit=0 Time=11.6s
```

## Workaround

If the fix is not yet available, users can work around the issue by disabling plugin isolation:

```powershell
# Set permanently for the current user
[System.Environment]::SetEnvironmentVariable("NX_ISOLATE_PLUGINS", "false", "User")
```

Note: This disables process isolation for Nx plugins, which means plugins run in the main process. This is a functional workaround but removes the isolation benefits.

## Related Issues

- This may be related to other reports of Nx hanging on Windows during project graph creation
- The underlying issue is a general Node.js + Windows characteristic where `spawn()` blocks the event loop during process creation
