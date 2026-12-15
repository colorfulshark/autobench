/**
 * Commander-based CLI with the same commands, arguments and exit codes as the
 * previous Typer application.
 */

import { Command, Option } from 'commander';
import { homedir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../core/config/index.js';
import { Store } from '../core/storage/store.js';
import {
  createRun,
  executeRun,
  inspections,
  runStatus,
  validateConfig,
} from '../server/services/state.js';
import { AutoBenchError } from '../shared/errors.js';
import { VERSION } from '../version.js';

const DEFAULT_STATE = '~/.local/state/autobench';

function expandState(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2));
  return value;
}

/** Map any expected failure to the CLI's single error line and exit code 1. */
async function guarded(operation: () => Promise<void> | void): Promise<number> {
  try {
    await operation();
    return 0;
  } catch (error) {
    if (error instanceof AutoBenchError || error instanceof Error) {
      process.stderr.write(`Error: ${error.message}\n`);
      return 1;
    }
    process.stderr.write(`Error: ${String(error)}\n`);
    return 1;
  }
}

function interrupted(): never {
  process.stderr.write(
    'Controller stopped. Remote jobs continue; use resume with the printed run ID.\n',
  );
  process.exit(130);
}

export async function main(argv: string[] = process.argv): Promise<void> {
  const program = new Command();
  program
    .name('autobench')
    .description('Resumable Linux benchmarks over SSH and UEFI.')
    .showHelpAfterError()
    .exitOverride();

  program
    .command('version')
    .description('Print the installed version.')
    .action(() => {
      process.stdout.write(`${VERSION}\n`);
    });

  program
    .command('validate')
    .description('Validate YAML, source archive/checksum and local key paths.')
    .argument('<config>', 'YAML configuration file')
    .action(async (config: string) => {
      process.exitCode = await guarded(async () => {
        const parsed = validateConfig(await loadConfig(config));
        process.stdout.write(
          `Valid: ${parsed.machines.length} machines, ${parsed.benchmarks.length} benchmarks\n`,
        );
        for (const benchmark of parsed.benchmarks) {
          process.stdout.write(
            `${benchmark.id}: SHA256 ${benchmark.source_sha256}; source ${benchmark.source_subdir}\n`,
          );
        }
        process.stdout.write(
          'UnixBench may overwrite LANG internally. ' +
            'UB_RESULTDIR, UB_BINDIR and MAKE are managed by AutoBench.\n',
        );
      });
    });

  for (const command of ['discover', 'doctor'] as const) {
    program
      .command(command)
      .description(
        command === 'discover'
          ? 'Read current UEFI/GRUB entries and prerequisites without rebooting.'
          : 'Check current OS requirements and show merged environment overrides.',
      )
      .argument('<config>', 'YAML configuration file')
      .option('--machine <id>', 'only inspect this machine')
      .action(async (config: string, options: { machine?: string }) => {
        process.exitCode = await guarded(async () => {
          const parsed = await loadConfig(config, { checkSources: false });
          const result = await inspections(parsed, options.machine ?? null);
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          if (result.some((item) => Array.isArray(item.errors) && item.errors.length > 0)) {
            process.exitCode = 1;
          }
        });
      });
  }

  program
    .command('run')
    .description('Freeze a configuration, create a run, and execute its matrix.')
    .argument('<config>', 'YAML configuration file')
    .action(async (config: string) => {
      process.exitCode = await guarded(async () => {
        const parsed = await loadConfig(config);
        const runId = createRun(parsed);
        process.stdout.write(`Run ID: ${runId}\nState: ${parsed.policy.state_dir}\n`);
        const outcome = await executeRun(runId, parsed.policy.state_dir, {
          report: (message) => process.stdout.write(`${message}\n`),
        });
        process.stdout.write(`Run ${runId}: ${outcome}\n`);
        if (outcome !== 'succeeded') process.exitCode = 1;
      });
    });

  const operate = async (
    runId: string,
    stateDir: string,
    options: { fetchOnly?: boolean; cancel?: boolean },
  ): Promise<void> => {
    process.exitCode = await guarded(async () => {
      const outcome = await executeRun(runId, expandState(stateDir), {
        ...options,
        report: (message) => process.stdout.write(`${message}\n`),
      });
      if (outcome === 'cancel_requested') return;
      process.stdout.write(`Run ${runId}: ${outcome}\n`);
      const cancelled = options.cancel === true && outcome === 'cancelled';
      if (outcome !== 'succeeded' && !cancelled) process.exitCode = 1;
    });
  };

  program
    .command('resume')
    .description('Reconcile existing jobs and continue using the frozen configuration.')
    .argument('<run_id>')
    .option('--state-dir <path>', 'local state directory', DEFAULT_STATE)
    .action((runId: string, options: { stateDir: string }) => operate(runId, options.stateDir, {}));

  program
    .command('fetch')
    .description('Collect sealed results only; never submit a benchmark or switch an OS.')
    .argument('<run_id>')
    .option('--state-dir <path>', 'local state directory', DEFAULT_STATE)
    .action((runId: string, options: { stateDir: string }) =>
      operate(runId, options.stateDir, { fetchOnly: true }),
    );

  program
    .command('cancel')
    .description('Persist cancellation, stop reachable job trees, and recover artifacts.')
    .argument('<run_id>')
    .option('--state-dir <path>', 'local state directory', DEFAULT_STATE)
    .action((runId: string, options: { stateDir: string }) =>
      operate(runId, options.stateDir, { cancel: true }),
    );

  program
    .command('status')
    .description('Read local status without contacting or changing remote machines.')
    .argument('<run_id>')
    .option('--state-dir <path>', 'local state directory', DEFAULT_STATE)
    .action(async (runId: string, options: { stateDir: string }) => {
      process.exitCode = await guarded(() => {
        const store = new Store(expandState(options.stateDir));
        try {
          process.stdout.write(`${JSON.stringify(runStatus(store, runId), null, 2)}\n`);
        } finally {
          store.close();
        }
      });
    });

  program
    .command('web')
    .description('Start the web UI for configuration, diagnostics and run management.')
    .option('--config <path>', 'YAML file to open initially')
    .option('--state-dir <path>', 'local state directory', DEFAULT_STATE)
    .addOption(
      new Option('--host <address>', 'IPv4 or IPv6 address to listen on').default('127.0.0.1'),
    )
    .addOption(
      new Option('--port <number>', 'TCP port to listen on').default('8765').argParser((value) => {
        const port = Number(value);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`invalid port: ${value}`);
        }
        return port;
      }),
    )
    .option('--open-browser', 'open the local UI in a browser')
    .action(
      async (options: {
        config?: string;
        stateDir: string;
        host: string;
        port: number;
        openBrowser?: boolean;
      }) => {
        process.exitCode = await guarded(async () => {
          const { startServer } = await import('../server/app.js');
          await startServer({
            config: options.config ?? null,
            stateDir: expandState(options.stateDir),
            host: options.host,
            port: options.port,
            openBrowser: options.openBrowser ?? false,
          });
        });
      },
    );

  try {
    await program.parseAsync(argv);
  } catch (error) {
    if ((error as { code?: string }).code === 'commander.helpDisplayed') return;
    interrupted();
  }
}
