/**
 * Fixtures for the build/deploy HTTP API tests.
 *
 * A project document only needs `policy`/`machines` for build/deploy, so the
 * fixtures stay independent of the benchmark archive pipeline. Everything is
 * written under a temporary workspace; no SSH connection is ever opened.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { key as workspaceKey } from '../../src/build/remote_build.js';

export interface BuildProjectOptions {
  stateDir?: string;
  /** Machines rendered into the document; omitted when empty. */
  machines?: Array<{ id: string; systems: string[]; password?: string }>;
  benchmarks?: Array<Record<string, unknown>>;
}

/** Render a minimal project document accepted by `build_project`. */
export function projectText(options: BuildProjectOptions = {}): string {
  const lines = ['version: 1', 'policy:', `  state_dir: ${options.stateDir ?? './state'}`];
  const machines = options.machines ?? [];
  if (machines.length === 0) {
    lines.push('machines: []');
  } else {
    lines.push('machines:');
    for (const machine of machines) {
      lines.push(`  - id: ${machine.id}`);
      lines.push('    ssh:');
      lines.push('      host: 127.0.0.1');
      lines.push('      username: bench');
      if (machine.password !== undefined) {
        lines.push(`      password: ${JSON.stringify(machine.password)}`);
      }
      lines.push('    systems:');
      // Each system needs its own UEFI boot entry; sharing one without a
      // distinct GRUB selector is rejected by the machine validator.
      machine.systems.forEach((system, index) => {
        lines.push(`      - id: ${system}`);
        lines.push(`        boot_entry: "${String(index + 1).padStart(4, '0')}"`);
      });
    }
  }
  if (options.benchmarks === undefined) {
    lines.push('benchmarks: []');
  } else {
    const text = JSON.stringify(options.benchmarks);
    lines.push(`benchmarks: ${text}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Write the project file and the sibling source directory. */
export async function writeProject(
  workspace: string,
  name = 'project.yaml',
  options: BuildProjectOptions = {},
): Promise<string> {
  const project = path.join(workspace, name);
  await writeFile(project, projectText(options), 'utf8');
  return project;
}

export function buildDirectory(stateDir: string, project: string): string {
  return path.join(stateDir, 'build-deploy', workspaceKey(path.resolve(project)));
}

/** A software entry with Python-model defaults filled in. */
export function software(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'demo',
    source_dir: '.',
    machine: '',
    system: '',
    builder: null,
    sync_method: 'rsync',
    excludes: [],
    build_command: 'echo built',
    deploy_files: [],
    deploy_command: '',
    auto_switch: false,
    ...overrides,
  };
}

export function builder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'remote',
    ssh: {
      host: '192.0.2.10',
      username: 'build',
      password: 'secret-password',
      agent: false,
    },
    ...overrides,
  };
}

/** Create a directory tree under the workspace. */
export async function makeDirectories(root: string, names: string[]): Promise<void> {
  for (const name of names) await mkdir(path.join(root, name), { recursive: true });
}
