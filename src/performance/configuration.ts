/** Public task settings for historical questions and the configuration change prompt.
 * Never persist raw YAML, SSH credentials, environment values or deployment commands.
 */
import type { Config } from '../core/config/index.js';
import { connectionFor } from '../core/config/types.js';
import type { SoftwareList } from '../build/models.js';
import { scrub, sensitiveEnv } from './store.js';

export interface ConfigurationSummary {
  method: Record<string, string>;
  targets: Record<string, string>;
  software?: Record<string, string>;
}

function displayArguments(args: string[]): string {
  if (!args.length) return '无';
  if (args.some((arg) => sensitiveEnv(arg.split('=')[0]!, arg))) return '[已隐藏]';
  return args.join(' ');
}

export function configurationSummary(
  config: Config,
  software: SoftwareList | undefined,
  secrets: string[],
): ConfigurationSummary {
  const benchmark = config.benchmarks[0]!;
  const method = {
    测试方法: benchmark.id,
    测试项: benchmark.tests.join('、') || '默认',
    运行参数: displayArguments(benchmark.args),
    构建参数: displayArguments(benchmark.make_args),
    正式轮数: String(benchmark.repetitions),
    预热: benchmark.warmup ? '开启' : '关闭',
    稳定等待时间: config.policy.settle_seconds + ' 秒',
    测试源码: benchmark.source_archive,
    源码子目录: benchmark.source_subdir ?? '默认',
  };
  const targets: Record<string, string> = {};
  for (const machine of config.machines) {
    for (const system of machine.systems) {
      const ssh = connectionFor(machine, system);
      targets[machine.id + '/' + system.id] =
        ssh.host +
        ':' +
        ssh.port +
        ' · EFI ' +
        system.boot_entry +
        (system.grub_entry ? ' · GRUB ' + system.grub_entry : '');
    }
  }
  const sources = software?.software.map<[string, string]>((item) => [
    item.name,
    item.source_dir + ' · ' + (item.builder ?? '本地构建') + ' · ' + item.sync_method,
  ]);
  return scrub(
    {
      method,
      targets,
      ...(sources ? { software: Object.fromEntries(sources) } : {}),
    },
    secrets,
  ) as ConfigurationSummary;
}

export function configurationDiff(
  previous: ConfigurationSummary | undefined,
  current: ConfigurationSummary,
): string[] {
  const lines: string[] = [];
  for (const group of ['method', 'targets', 'software'] as const) {
    for (const [key, value] of Object.entries(current[group] ?? {})) {
      const old = previous?.[group]?.[key];
      if (old !== value) lines.push(key + '　' + (old ?? '无历史快照') + ' → ' + value);
    }
  }
  return lines;
}
