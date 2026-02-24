/**
 * Reproduction test for the Windows plugin worker isolation hang.
 *
 * This script directly exercises the IsolatedPlugin.spawnAndConnect()
 * mechanism from the nx-fork source to demonstrate:
 *   - master branch:  workers time out while the event loop is blocked by spawn()
 *   - fix branch:     worker monitors parent-process liveness instead of using a
 *                     fixed wall-clock timeout
 *
 * Usage (from nx-fork root):
 *   node test-workspace/reproduce.js
 *
 * The test injects an artificial synchronous spawn delay (busy-wait) to
 * reliably simulate what Windows Defender does when scanning node.exe on
 * first use, without requiring a cold Windows restart.
 */

'use strict';

const path = require('path');

// --- 1. Inject artificial spawn delay BEFORE loading isolated-plugin ---------
// Each spawn() call will busy-wait synchronously for SPAWN_BLOCK_MS.
// This simulates what CreateProcessW + Windows Defender scanning does on Windows.
// On unfixed master: the event loop is blocked for N*SPAWN_BLOCK_MS, causing
// earlier workers' connection timeouts to expire before the parent can poll.
const SPAWN_BLOCK_MS = 2000;  // 2s per spawn — as seen in the real bug

const cp = require('child_process');
const _origSpawn = cp.spawn;
let spawnCallCount = 0;
cp.spawn = function (...args) {
  const n = ++spawnCallCount;
  const start = Date.now();
  // Synchronous busy-wait — identical in effect to CreateProcessW blocking the event loop
  while (Date.now() - start < SPAWN_BLOCK_MS) { /* spin */ }
  const result = _origSpawn.apply(this, args);
  console.log(`  [spawn #${n}] blocked ${Date.now() - start}ms → pid ${result.pid}`);
  return result;
};

// --- 2. Resolve paths -------------------------------------------------------
const DIST_NX = path.join(__dirname, '..', 'dist', 'packages', 'nx');
const WS_ROOT = __dirname;
const PLUGINS = ['a', 'b', 'c', 'd', 'e'].map(l => ({
  name:       `test-plugin-${l}`,
  pluginPath: path.join(WS_ROOT, 'plugins', `plugin-${l}.js`),
}));

// --- 3. Load the fork's compiled IsolatedPlugin ----------------------------
let IsolatedPlugin;
try {
  ({ IsolatedPlugin } = require(path.join(DIST_NX, 'src/project-graph/plugins/isolation/isolated-plugin.js')));
} catch (err) {
  console.error('Failed to load IsolatedPlugin:', err.message);
  process.exit(1);
}

// --- 4. Show which fixes are present in the compiled code -------------------
const fs = require('fs');
const pluginSrc = fs.readFileSync(path.join(DIST_NX, 'src/project-graph/plugins/isolation/isolated-plugin.js'), 'utf8');
const workerSrc = fs.readFileSync(path.join(DIST_NX, 'src/project-graph/plugins/isolation/plugin-worker.js'),  'utf8');

const hasYield       = pluginSrc.includes('Yield the event loop') || pluginSrc.includes('setTimeout(resolve, 0)');
const hasEarlyExit   = pluginSrc.includes('workerExited');
const hasParentAlive = workerSrc.includes('connectParentCheck') || workerSrc.includes('process.kill(parentPid, 0)');

console.log('\n============================================================');
console.log('  Nx Windows Plugin Worker Isolation — Reproduction Test');
console.log('============================================================');
console.log(`  Fix #1 — yield before spawn (proven unnecessary):  ${hasYield       ? '✓ PRESENT' : '✗ ABSENT'}`);
console.log(`  Fix #2 — early exit detection (good improvement):  ${hasEarlyExit   ? '✓ PRESENT (fixed)' : '✗ ABSENT  (unfixed)'}`);
console.log(`  Fix #3 — parent-alive monitoring (core fix):       ${hasParentAlive ? '✓ PRESENT (fixed)' : '✗ ABSENT  (unfixed)'}`);
console.log('------------------------------------------------------------');
console.log(`  Simulating slow spawn: each spawn() busy-waits ${SPAWN_BLOCK_MS}ms`);
console.log(`  With 5 workers × ${SPAWN_BLOCK_MS}ms = ${5*SPAWN_BLOCK_MS}ms total event loop blocking`);
console.log(`  → Unfixed: worker #1 times out at 5s while event loop is still blocked by spawning`);
console.log(`  → Fixed:   workers wait as long as parent is alive, never expire due to spawning delays`);
console.log('------------------------------------------------------------\n');

// --- 5. Run the test --------------------------------------------------------
async function run() {
  const start = Date.now();

  // Safeguard: if everything gets stuck for > 70s, force-exit
  const hangTimer = setTimeout(() => {
    console.error(`\n*** OVERALL HANG after 70s — process would hang indefinitely on unfixed code ***\n`);
    process.exit(1);
  }, 70_000);

  const results = await Promise.allSettled(
    PLUGINS.map(({ name, pluginPath }, i) => {
      const instance = new IsolatedPlugin(
        pluginPath, WS_ROOT, name, pluginPath, false, i
      );
      return instance.spawnAndConnect()
        .then(() => {
          const t = ((Date.now() - start) / 1000).toFixed(1);
          console.log(`  ✓ Worker ${i + 1} (${name}) connected  t=${t}s`);
          instance.shutdown();
        })
        .catch(err => {
          const t = ((Date.now() - start) / 1000).toFixed(1);
          const msg = err?.message ?? String(err);
          console.error(`  ✗ Worker ${i + 1} (${name}) FAILED   t=${t}s  ${msg}`);
          throw err;
        });
    })
  );

  clearTimeout(hangTimer);
  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  const passed  = results.filter(r => r.status === 'fulfilled').length;
  const failed  = results.length - passed;

  console.log('\n------------------------------------------------------------');
  if (failed === 0) {
    console.log(`  RESULT: ALL ${passed}/${PLUGINS.length} workers passed in ${elapsed}s`);
    console.log('  ✓ FIX IS WORKING\n');
    process.exit(0);
  } else {
    console.log(`  RESULT: ${passed}/${PLUGINS.length} passed, ${failed} FAILED in ${elapsed}s`);
    console.log('  ✗ BUG REPRODUCED — workers timed out while event loop was blocked\n');
    process.exit(1);
  }
}

run();
