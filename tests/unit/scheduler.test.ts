import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfigText, type Config } from '../../src/core/config/index.js';
import { Store } from '../../src/core/storage/store.js';
import { Scheduler, SystemSwitcher, inspectMachine } from '../../src/core/scheduler/index.js';
import type { ClientFactory } from '../../src/core/scheduler/switcher.js';
import { RemoteClient } from '../../src/ssh/client.js';
import * as remote from '../../src/ssh/remote.js';
import { ConnectionLost, RemoteError, UncertainSubmission } from '../../src/shared/errors.js';
import { fixtureConfigDocument } from '../helpers/config-fixtures.js';
import { probeFrom } from '../helpers/build-fixtures.js';

// Persist the fake remote independently from the controller. Reopening SQLite
// must be sufficient to resume even when the original Scheduler is gone.
type Manifest = Record<string, unknown>;
class World {
  current = '0001';
  boot = 'boot1';
  kernel = 'os1';
  wrongBoot = false;
  pending = false;
  missing = false;
  uncertain = false;
  lostStart = false;
  failDownload = false;
  dropDownload = false;
  outcome = 'succeeded';
  phases: string[] = [];
  active = new Set<string>();
  maxActive = 0;
  events: string[] = [];
  staged = new Map<string, Manifest>();
  starts: string[] = [];
  stopAt = '';
  abort = new AbortController();
  observe = (event: string) => {
    this.events.push(event);
    if (event === this.stopAt) this.abort.abort();
  };
  factory: ClientFactory = (machine, system, policy) => {
    const client = new RemoteClient({ machine, system, policy }, '');
    client.connection = async () => {
      throw Error('SSH disabled in scheduler tests');
    };
    client.probe = async (requirements = [], options = {}) => {
      this.observe('probe');
      const result = probeFrom({
        bootId: this.boot,
        efiCurrent: this.current,
        entries: { '0001': { active: true }, '0002': { active: true } },
      });
      result.commands = Object.fromEntries(requirements.map((k) => [k, k]));
      if (options.grub && this.current === '0001') {
        const entries = ['os1', 'os2', 'alias'].map((id) => ({
          id,
          selectors: [[id]],
          signature: 'sig-' + id,
          selectable: true,
          matches_boot: id === this.kernel || (id === 'alias' && this.kernel === 'os2'),
        }));
        result.grub = {
          boot_entry: this.current,
          identity: ['fs', '/grub/env'],
          one_shot: true,
          entries,
          next_entry: this.pending ? 'other' : null,
        };
      }
      return result;
    };
    client.call = async (action, payload = {}): Promise<Manifest> => {
      const id = String(payload.job_id);
      this.observe(action);
      if (action === 'switch') {
        this.boot += '-new';
        if (!this.wrongBoot) {
          this.current = String(payload.boot_entry);
          this.kernel = (payload.grub as { id: string } | undefined)?.id ?? 'os1';
        }
        throw new UncertainSubmission('lost reboot reply');
      }
      if (action === 'start') {
        this.starts.push(id);
        this.active.add(id);
        this.maxActive = Math.max(this.maxActive, this.active.size);
        if (this.lostStart) throw new ConnectionLost('lost start reply');
        return {};
      }
      if (action === 'ack') {
        this.active.delete(id);
        return {};
      }
      if (action === 'cancel') this.outcome = 'cancelled';
      if (!this.staged.has(id) || this.missing) return { phase: 'absent' };
      if (!this.active.has(id) && action !== 'cancel') return { phase: 'staged' };
      if (this.uncertain) return { phase: 'uncertain' };
      const status = this.phases.shift();
      if (status) return { phase: 'active', state: { status, ready_at: 123 } };
      const inventory = { schema_version: 1, files: [] };
      return {
        phase: 'terminal',
        state: { status: this.outcome },
        inventory,
        common: { directory: 'common', inventory },
      };
    };
    return client;
  };
  install() {
    vi.spyOn(remote, 'stageJob').mockImplementation(async (_, options) => {
      this.staged.set(options.jobId, structuredClone(options.manifest));
      this.observe('stage');
    });
    vi.spyOn(remote, 'downloadArtifacts').mockImplementation(async (_, from, _files, to) => {
      const common = from === 'common';
      this.observe(common ? 'common' : 'round');
      if (common && this.failDownload) throw new RemoteError('shared download failed');
      if (this.dropDownload) {
        this.dropDownload = false;
        throw new ConnectionLost('drop');
      }
      mkdirSync(to, { recursive: true });
    });
  }
}
let root: string, config: Config, store: Store, w: World;
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'ab-schedule-'));
  config = await loadConfigText(
    JSON.stringify(fixtureConfigDocument()),
    path.join(root, 'bench.yaml'),
    { checkSources: false },
  );
  config.policy.boot_timeout = 2;
  config.policy.reconnect_timeout = 0.02;
  store = new Store(config.policy.state_dir);
  w = new World();
  w.install();
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(root, { recursive: true, force: true });
});
function create(single = true) {
  if (single) config.machines[0]!.systems.splice(1);
  return store.create(config);
}
function run(runId: string, fetchOnly = false) {
  return new Scheduler({ store, runId, clientFactory: w.factory, signal: w.abort.signal }).execute({
    fetchOnly,
  });
}
function resume(id: string, fetchOnly = false) {
  store.close();
  store = new Store(config.policy.state_dir);
  w.stopAt = '';
  w.abort = new AbortController();
  return run(id, fetchOnly);
}
function sharedGrub() {
  for (const sys of config.machines[0]!.systems) {
    sys.boot_entry = '0001';
    sys.grub_entry = sys.id;
  }
  config.benchmarks[0]!.repetitions = 2;
}
it.each(['0001', '0002', null])('matches only the configured BootCurrent (%s)', (current) => {
  const probe = probeFrom({ bootId: 'x', efiCurrent: current, entries: {} });
  const sys = config.machines[0]!.systems[0]!;
  expect(SystemSwitcher.isTarget(probe, sys)).toBe(current === '0001');
  probe.efi.next = '0001';
  expect(SystemSwitcher.switchedTarget(probe, sys, {})).toBe(false);
  delete probe.efi.next;
  expect(SystemSwitcher.switchedTarget(probe, sys, {})).toBe(current === '0001');
});
it('releases a parallel slot after a lock conflict and finishes the other host', async () => {
  config.policy.parallel_machines = 1;
  config.machines.push({ ...structuredClone(config.machines[0]!), id: 'host2' });
  config.machines[1]!.systems.splice(1);
  const id = create();
  const lock = await store.machineLock('host1');
  try {
    expect(await run(id)).toBe('paused');
    expect(store.jobs(id).map((j) => j.status)).toEqual(['pending', 'succeeded']);
    const runLock = await store.runLock(id);
    await runLock.release();
  } finally {
    await lock.release();
  }
}, 3000);
it('executes different hosts concurrently and each host serially', async () => {
  config.machines[0]!.systems.splice(1);
  config.machines.push({ ...structuredClone(config.machines[0]!), id: 'host2' });
  config.benchmarks[0]!.repetitions = 2;
  const id = create();
  const original = w.factory;
  const busy = new Set<string>();
  let overlap = false;
  let release!: () => void;
  const barrier = new Promise<void>((r) => {
    release = r;
  });
  w.factory = (m, s, p) => {
    const c = original(m, s, p),
      call = c.call.bind(c);
    c.call = async (a, v, o) => {
      const result = await call(a, v, o);
      if (a === 'start') {
        if (busy.has(m.id)) overlap = true;
        busy.add(m.id);
        if (busy.size === 2) release();
        await barrier;
      }
      if (a === 'ack') busy.delete(m.id);
      return result;
    };
    return c;
  };
  expect(await run(id)).toBe('succeeded');
  expect(overlap).toBe(false);
  expect(w.maxActive).toBe(2);
  expect(new Set(store.jobs(id).map((j) => j.details.output)).size).toBe(4);
}, 4000);
it('freezes settings, shares one build per group, warms once and initializes once per boot', async () => {
  for (const sys of config.machines[0]!.systems) sys.init_command = 'echo ' + sys.id;
  config.benchmarks[0]!.repetitions = 2;
  config.benchmarks.push({ ...config.benchmarks[0]!, id: 'second' });
  const id = create(false);
  w.stopAt = 'ack';
  expect(await run(id)).toBe('paused');
  config.benchmarks[0]!.env.SHARED = 'changed';
  expect(await resume(id)).toBe('succeeded');
  const manifests = [...w.staged.values()];
  expect(manifests.filter((m) => m.init_command).map((m) => m.init_command)).toEqual([
    'echo os1',
    'echo os2',
  ]);
  expect(manifests.filter((m) => m.warmup)).toHaveLength(4);
  expect(new Set(manifests.map((m) => m.build_id)).size).toBe(4);
  expect(manifests[1]!.benchmark_env).toMatchObject({ SHARED: 'benchmark' });
  expect(w.starts).toHaveLength(8);
  for (const j of store.jobs(id)) {
    const dir = path.join(
      root,
      'output',
      id,
      j.machine,
      j.system,
      j.benchmark,
      'round-' + String(j.repetition).padStart(3, '0'),
    );
    expect(j.details.output).toBe(dir);
    expect(existsSync(dir)).toBe(true);
  }
});
it('runs initialization again after a new boot', async () => {
  config.machines[0]!.systems[0]!.init_command = 'init';
  config.benchmarks.push({ ...config.benchmarks[0]!, id: 'next' });
  w.stopAt = 'ack';
  const id = create();
  await run(id);
  w.boot = 'boot2';
  expect(await resume(id)).toBe('succeeded');
  expect([...w.staged.values()].map((m) => m.init_command)).toEqual(['init', 'init']);
});
it('loads legacy frozen defaults without retroactively enabling warmup', async () => {
  const id = create();
  const old = JSON.parse(store.run(id).config) as {
    benchmarks: [Manifest];
    machines: [{ systems: [Manifest] }];
  };
  delete old.benchmarks[0].warmup;
  delete old.machines[0].systems[0].init_command;
  store.db.prepare('UPDATE runs SET config=? WHERE id=?').run(JSON.stringify(old), id);
  expect(store.config(id).machines[0]!.systems[0]!.init_command).toBe('');
  expect(await run(id)).toBe('succeeded');
  expect([...w.staged.values()][0]!.warmup).toBe(false);
});
it('does not truncate round numbers above 999', async () => {
  const id = create();
  store.db.prepare('UPDATE jobs SET repetition=1000 WHERE run_id=?').run(id);
  expect(await run(id)).toBe('succeeded');
  expect(store.jobs(id)[0]!.details.output).toMatch(/round-1000$/);
});
it('reconciles lost start and interrupted download before switching systems', async () => {
  const id = create(false);
  w.lostStart = w.dropDownload = true;
  expect(await run(id)).toBe('succeeded');
  expect(new Set(w.starts).size).toBe(2);
  expect(w.starts).toHaveLength(2);
  expect(w.events.filter((e) => ['common', 'round', 'ack', 'switch'].includes(e))).toEqual([
    'common',
    'common',
    'round',
    'ack',
    'switch',
    'common',
    'round',
    'ack',
  ]);
});
it.each(['probe', 'stage', 'start', 'switch', 'status'])(
  'stops on %s and reopens without duplicating work',
  async (stop) => {
    if (stop === 'probe' || stop === 'switch') w.current = '0002';
    w.stopAt = stop;
    const id = create();
    expect(await run(id)).toBe('paused');
    if (stop === 'probe') expect(w.events).not.toContain('switch');
    if (stop !== 'start') expect(w.starts).toHaveLength(0);
    expect(await resume(id)).toBe('succeeded');
    expect(w.starts).toHaveLength(1);
    expect(w.events.filter((e) => e === 'switch')).toHaveLength(
      ['probe', 'switch'].includes(stop) ? 1 : 0,
    );
    expect(store.jobs(id)[0]!.details.reason).toBeNull();
  },
);
it('rejects a changed boot between staging and submission', async () => {
  w.stopAt = 'stage';
  const id = create();
  await run(id);
  w.boot = 'different';
  expect(await resume(id)).toBe('paused');
  expect(w.starts).toHaveLength(0);
});
it.each(['uncertain', 'missing', 'staged'] as const)(
  'never replays a recorded submission when evidence is %s',
  async (condition) => {
    const id = create();
    w.stopAt = 'start';
    await run(id);
    if (condition === 'staged') w.active.clear();
    else w[condition] = true;
    expect(await resume(id)).toBe('paused');
    expect(w.starts).toHaveLength(1);
  },
);
it.each(['failed', 'interrupted'])('archives %s and blocks later systems', async (outcome) => {
  const id = create(false);
  w.outcome = outcome;
  w.phases = ['building', 'stabilizing', 'warming_up'];
  expect(await run(id)).toBe('failed');
  expect(store.jobs(id).map((j) => j.status)).toEqual([outcome, 'blocked']);
  expect(store.jobs(id)[0]!.details.archived).toBe(true);
  expect(w.events).not.toContain('switch');
  const events = store
    .events(id)
    .map((e) => e.message)
    .join(' ');
  expect(events).toMatch(/building.*stabilizing.*预热中/);
  expect(await resume(id)).toBe('failed');
  expect(w.starts).toHaveLength(1);
});
it('does not acknowledge an incomplete shared download', async () => {
  const id = create(false);
  w.failDownload = true;
  expect(await run(id)).toBe('paused');
  expect(w.events).not.toContain('ack');
  expect(w.events).not.toContain('switch');
  w.failDownload = false;
  expect(await resume(id, true)).toBe('paused');
  expect(w.events).toContain('ack');
  expect(w.starts).toHaveLength(1);
  expect(w.events).not.toContain('switch');
});
it('fetch only collects completed artifacts even after cancellation was requested', async () => {
  const id = create(false);
  expect(await run(id, true)).toBe('paused');
  expect(w.events).toEqual([]);
  w.stopAt = 'start';
  await run(id);
  store.requestCancel(id);
  expect(await resume(id, true)).toBe('paused');
  expect(store.jobs(id)[0]!.details.output).toMatch(/os1\/ub\/round-001$/);
  expect(w.events).not.toContain('cancel');
  expect(w.events).not.toContain('switch');
});
it.each([true, false])('applies persisted cancellation, submitted=%s', async (submitted) => {
  const id = create();
  if (submitted) {
    w.stopAt = 'start';
    await run(id);
  }
  store.requestCancel(id);
  expect(await resume(id)).toBe('cancelled');
  expect(w.events.includes('cancel')).toBe(submitted);
  expect(Boolean(store.jobs(id)[0]!.details.archived)).toBe(submitted);
});
it.each(['ok', 'resume', 'pending', 'wrong'])(
  'reconciles shared GRUB menu proof across probes: %s',
  async (mode) => {
    sharedGrub();
    w.pending = mode === 'pending';
    w.wrongBoot = mode === 'wrong';
    if (mode === 'resume') w.stopAt = 'switch';
    const id = create(false);
    let result = await run(id);
    if (mode === 'resume') {
      expect(result).toBe('paused');
      result = await resume(id);
    }
    const valid = mode === 'ok' || mode === 'resume';
    expect(result).toBe(valid ? 'succeeded' : 'failed');
    expect(w.starts).toHaveLength(valid ? 4 : 2);
    expect(w.events.filter((e) => e === 'switch')).toHaveLength(mode === 'pending' ? 0 : 1);
    if (valid) expect([...w.staged.values()].at(-1)?.grub_entry).toBe('os2');
  },
);
it.each([true, false])('checks EFI before discovering GRUB, wrong boot=%s', async (wrong) => {
  sharedGrub();
  w.current = '0009';
  w.wrongBoot = wrong;
  const id = create(false);
  const check = await inspectMachine(config, config.machines[0]!, w.factory);
  expect(check.warnings).toHaveLength(3);
  expect(w.events).not.toContain('switch');
  expect(await run(id)).toBe(wrong ? 'failed' : 'succeeded');
  expect(w.starts).toHaveLength(wrong ? 0 : 4);
  expect(w.events.filter((e) => e === 'switch')).toHaveLength(wrong ? 1 : 2);
});

it('handles a cancellation persisted while probing without sending a switch', async () => {
  const id = create();
  w.current = '0002';
  const original = w.observe;
  w.observe = (event) => {
    original(event);
    if (event === 'probe') store.requestCancel(id);
  };
  expect(await run(id)).toBe('cancelled');
  expect(w.events).toEqual(['probe']);
});
it('interrupts the retry delay without retrying a failed probe', async () => {
  config.policy.reconnect_timeout = 60;
  const id = create();
  w.observe = (event) => {
    w.events.push(event);
    setImmediate(() => w.abort.abort());
    throw new ConnectionLost('offline');
  };
  expect(await run(id)).toBe('paused');
  expect(w.events).toEqual(['probe']);
});
it('rejects an invalid compiler before contacting another OS', async () => {
  w.current = '0002';
  config.benchmarks[0]!.make_args = ['CC='];
  await expect(run(create())).rejects.toThrow('CC cannot be empty');
  expect(w.events).toEqual([]);
});
it('rejects explicit null for a required string in a frozen document', async () => {
  const id = create();
  const old = JSON.parse(store.run(id).config) as {
    benchmarks: [Manifest];
    machines: [{ systems: [Manifest] }];
  };
  old.machines[0].systems[0].init_command = null;
  store.db.prepare('UPDATE runs SET config=? WHERE id=?').run(JSON.stringify(old), id);
  await expect(Promise.resolve().then(() => store.config(id))).rejects.toMatchObject({
    path: ['machines', 0, 'systems', 0, 'init_command'],
    code: 'string_type',
  });
});
