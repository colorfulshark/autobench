/** Connection, boot-entry and environment inspection routes (read-only). */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  resolveSshPaths,
  validateSSHConfig,
  loadConfigText,
  type SSHConfig,
} from '../../core/config/index.js';
import { ConfigurationFieldError } from '../../shared/errors.js';
import type { AppContext } from '../app.js';
import { identifyBootEntries, inspections, probeConnection } from '../services/state.js';
import { parseBody, savedBody, sendJson } from './helpers.js';

const probeSchema = z.object({
  ssh: z.unknown(),
  config_path: z.string().nullable().optional(),
  connect_timeout: z.union([z.number(), z.string()]).optional(),
});

const bootEntriesSchema = probeSchema.extend({
  // Older pages include the selected UEFI entry; discovery uses the running OS.
  boot_entry: z.string().nullable().optional(),
});

const inspectionSchema = savedBody.extend({
  kind: z.enum(['discover', 'doctor']).default('discover'),
  machine: z.string().nullable().optional(),
});

function validateSsh(value: unknown): SSHConfig {
  return validateSSHConfig(value);
}

function connectTimeout(value: unknown): number {
  if (value === undefined) return 15;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new ConfigurationFieldError(
      'Input should be greater than 0',
      ['connect_timeout'],
      'greater_than',
    );
  }
  return parsed;
}

export function registerInspectionRoutes(server: FastifyInstance, context: AppContext): void {
  const resolveProbe = (body: z.infer<typeof probeSchema>): SSHConfig => {
    const ssh = validateSsh(body.ssh);
    const base =
      body.config_path !== null && body.config_path !== undefined
        ? context.files.path(body.config_path).replace(/[/\\][^/\\]*$/, '')
        : context.files.baseDir;
    resolveSshPaths(ssh, base);
    return ssh;
  };

  server.post('/api/connections/probe', async (request, reply) => {
    const body = parseBody(probeSchema, request);
    const ssh = resolveProbe(body);
    context.remember({ ssh });
    const timeout = connectTimeout(body.connect_timeout);
    const operation = context.operations.start({
      kind: 'connection_probe',
      factory: async () => probeConnection(ssh, timeout),
    });
    await sendJson(reply, operation, 202);
  });

  server.post('/api/systems/boot-entries', async (request, reply) => {
    const body = parseBody(bootEntriesSchema, request);
    const ssh = resolveProbe(body);
    context.remember({ ssh });
    const timeout = connectTimeout(body.connect_timeout);
    const operation = context.operations.start({
      kind: 'boot_entries',
      factory: async () => {
        const result = await identifyBootEntries(ssh, timeout);
        const entries = result.entries.map((entry) => ({
          ...entry,
          label: context.clean(entry.label) as string,
        }));
        const cleaned: Record<string, unknown> = { entries };
        if (result.grub) {
          const menu = result.grub;
          const grubEntries = menu.entries
            .map((entry) => ({
              ...entry,
              label: context.clean(entry.label) as string,
              id: context.clean(entry.id) as string,
            }))
            .filter((entry) => entry.id === (context.clean(entry.id) as string));
          cleaned.grub = {
            boot_entry: menu.boot_entry,
            default_entry: grubEntries.some((entry) => entry.id === menu.default_entry)
              ? menu.default_entry
              : null,
            entries: grubEntries,
            error: menu.error === null ? null : (context.clean(menu.error) as string),
          };
        }
        return cleaned;
      },
    });
    await sendJson(reply, operation, 202);
  });

  server.post('/api/inspections', async (request, reply) => {
    const body = parseBody(inspectionSchema, request);
    const document = await context.files.load(body.path, body.revision);
    context.remember(document.document);
    const parsed = await loadConfigText(document.text, document.path, { checkSources: false });
    if (
      body.machine !== null &&
      body.machine !== undefined &&
      !parsed.machines.some((machine) => machine.id === body.machine)
    ) {
      throw new ConfigurationFieldError('未知机器 ID', ['machine'], 'value_error');
    }
    const operation = context.operations.start({
      kind: body.kind,
      factory: async () => {
        const result = await inspections(parsed, body.machine ?? null);
        return result.map((item) => {
          const cleaned = { ...item };
          cleaned.errors = context.clean(item.errors ?? []);
          const probe = (item.probe ?? {}) as Record<string, unknown>;
          if ('grub_error' in probe) probe.grub_error = context.clean(probe.grub_error);
          if ('grub' in probe) probe.grub = context.clean(probe.grub);
          cleaned.probe = probe;
          return cleaned;
        });
      },
    });
    await sendJson(reply, operation, 202);
  });
}
