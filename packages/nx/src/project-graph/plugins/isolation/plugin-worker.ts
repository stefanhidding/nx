import { performance } from 'node:perf_hooks';

performance.mark(`plugin worker ${process.pid} code loading -- start`);

import { consumeMessagesFromSocket } from '../../../utils/consume-messages-from-socket';
import { logger } from '../../../utils/logger';
import { createSerializableError } from '../../../utils/serializable-error';
import type { LoadedNxPlugin } from '../loaded-nx-plugin';
import { consumeMessage, isPluginWorkerMessage } from './messaging';

import { unlinkSync } from 'fs';
import { createServer } from 'net';

type Environment = Pick<
  NodeJS.ProcessEnv,
  'NX_PERF_LOGGING' | 'NX_PLUGIN_NO_TIMEOUTS'
>;

const environment: Environment = process.env as Environment;

if (environment.NX_PERF_LOGGING === 'true') {
  require('../../../utils/perf-logging');
}

performance.mark(`plugin worker ${process.pid} code loading -- end`);
performance.measure(
  `plugin worker ${process.pid} code loading`,
  `plugin worker ${process.pid} code loading -- start`,
  `plugin worker ${process.pid} code loading -- end`
);

global.NX_GRAPH_CREATION = true;
global.NX_PLUGIN_WORKER = true;
let plugin: LoadedNxPlugin;

const socketPath = process.argv[2];
const expectedPluginName = process.argv[3];
// The parent passes its own PID so the worker can detect abandonment reliably.
const parentPid = process.argv[4]
  ? parseInt(process.argv[4], 10)
  : process.ppid;

// Instead of a fixed wall-clock timeout, we monitor whether the parent process
// is still alive. A wall-clock timeout fails on Windows when spawn() blocks the
// parent's event loop (due to CreateProcessW / antivirus scanning): the parent
// is alive but cannot connect yet. As long as the parent is alive, we keep
// waiting; we only exit once the parent is genuinely gone.
let connectParentCheck: ReturnType<typeof setInterval> | undefined;
if (environment.NX_PLUGIN_NO_TIMEOUTS !== 'true') {
  connectParentCheck = setInterval(() => {
    try {
      // Signal 0 only checks process existence — no signal is actually sent.
      process.kill(parentPid, 0);
    } catch {
      // Parent is gone — we were abandoned.
      logger.error(
        `The plugin worker for ${expectedPluginName} is exiting because the parent process (${parentPid}) is no longer alive.`
      );
      process.exit(1);
    }
  }, 500);
  // unref() so this interval does not prevent the process from exiting
  // naturally when all other work is done.
  connectParentCheck.unref();
}

const server = createServer((socket) => {
  if (connectParentCheck !== undefined) {
    clearInterval(connectParentCheck);
    connectParentCheck = undefined;
  }
  logger.verbose(
    `[plugin-worker] "${expectedPluginName}" (pid: ${process.pid}) connected`
  );
  // This handles cases where the host process was killed
  // after the worker connected but before the worker was
  // instructed to load the plugin.
  let loadErrorTimeout = setErrorTimeout(
    10_000,
    `Plugin Worker for ${expectedPluginName} is exiting as it did not receive a load message within 10 seconds of connecting. ` +
      'This likely indicates that the host process was terminated before the worker could be instructed to load the plugin. ' +
      'If you are seeing this issue, please report it to the Nx team at https://github.com/nrwl/nx/issues.'
  );
  socket.on(
    'data',
    consumeMessagesFromSocket((raw) => {
      const message = JSON.parse(raw.toString());
      if (!isPluginWorkerMessage(message)) {
        return;
      }
      return consumeMessage(socket, message, {
        load: async ({
          plugin: pluginConfiguration,
          root,
          name,
          pluginPath,
          shouldRegisterTSTranspiler,
        }) => {
          loadErrorTimeout?.clear();
          process.chdir(root);
          try {
            const { loadResolvedNxPluginAsync } = await import(
              '../load-resolved-plugin'
            );

            // Register the ts-transpiler if we are pointing to a
            // plain ts file that's not part of a plugin project
            if (shouldRegisterTSTranspiler) {
              (
                require('../transpiler') as typeof import('../transpiler')
              ).registerPluginTSTranspiler();
            }
            plugin = await loadResolvedNxPluginAsync(
              pluginConfiguration,
              pluginPath,
              name
            );
            logger.verbose(
              `[plugin-worker] "${name}" (pid: ${process.pid}) loaded successfully`
            );
            return {
              name: plugin.name,
              include: plugin.include,
              exclude: plugin.exclude,
              createNodesPattern: plugin.createNodes?.[0],
              hasCreateDependencies:
                'createDependencies' in plugin && !!plugin.createDependencies,
              hasProcessProjectGraph:
                'processProjectGraph' in plugin && !!plugin.processProjectGraph,
              hasCreateMetadata:
                'createMetadata' in plugin && !!plugin.createMetadata,
              hasPreTasksExecution:
                'preTasksExecution' in plugin && !!plugin.preTasksExecution,
              hasPostTasksExecution:
                'postTasksExecution' in plugin && !!plugin.postTasksExecution,
              success: true,
            };
          } catch (e) {
            return {
              success: false,
              error: createSerializableError(e),
            };
          }
        },
        createNodes: async function createNodes({ configFiles, context }) {
          try {
            const result = await plugin.createNodes[1](configFiles, context);
            return { result, success: true };
          } catch (e) {
            return {
              success: false,
              error: createSerializableError(e),
            };
          }
        },
        createDependencies: async function createDependencies({ context }) {
          try {
            const result = await plugin.createDependencies(context);
            return { dependencies: result, success: true };
          } catch (e) {
            return {
              success: false,
              error: createSerializableError(e),
            };
          }
        },
        createMetadata: async function createMetadata({ graph, context }) {
          try {
            const result = await plugin.createMetadata(graph, context);
            return { metadata: result, success: true };
          } catch (e) {
            return {
              success: false,
              error: createSerializableError(e),
            };
          }
        },
        preTasksExecution: async ({ context }) => {
          try {
            const mutations = await plugin.preTasksExecution?.(context);
            return { success: true, mutations };
          } catch (e) {
            return {
              success: false,
              error: createSerializableError(e),
            };
          }
        },
        postTasksExecution: async ({ context }) => {
          try {
            await plugin.postTasksExecution?.(context);
            return { success: true };
          } catch (e) {
            return {
              success: false,
              error: createSerializableError(e),
            };
          }
        },
      });
    })
  );

  // There should only ever be one host -> worker connection
  // since the worker is spawned per host process. As such,
  // we can safely close the worker when the host disconnects.
  socket.on('end', () => {
    // Destroys the socket once it's fully closed.
    socket.destroySoon();
    // Stops accepting new connections, but existing connections are
    // not closed immediately.
    server.close(() => {
      try {
        unlinkSync(socketPath);
      } catch (e) {}
      process.exit(0);
    });
  });
});

server.listen(socketPath);
logger.verbose(
  `[plugin-worker] "${expectedPluginName}" (pid: ${process.pid}) listening on ${socketPath}`
);

function setErrorTimeout(
  timeoutMs: number,
  errorMessage: string
): { clear: () => void } | undefined {
  if (environment.NX_PLUGIN_NO_TIMEOUTS === 'true') {
    return;
  }
  let cleared = false;
  const timeout = setTimeout(() => {
    if (!cleared) {
      console.error(errorMessage);
      process.exit(1);
    }
  }, timeoutMs).unref();
  return {
    clear: () => {
      cleared = true;
      clearTimeout(timeout);
    },
  };
}

const exitHandler = (exitCode: number) => () => {
  server.close();
  try {
    unlinkSync(socketPath);
  } catch (e) {}
  process.exit(exitCode);
};

const events = ['SIGINT', 'SIGTERM', 'SIGQUIT', 'exit'];

events.forEach((event) => process.once(event, exitHandler(0)));
process.once('uncaughtException', exitHandler(1));
process.once('unhandledRejection', exitHandler(1));
