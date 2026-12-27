import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FactoryStore,
  ProcessSupervisor,
  QuotaRelayRunner,
  WorktreeManager,
  detectInstalledClis,
  startDaemonServer,
} from '../../daemon/src/index.ts';
import {
  TaskSpecSchema,
  type AgentBenchEntry,
  type DriverKind,
} from '../../schemas/src/index.ts';

function readPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL('../../../package.json', import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return parsed.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === '::1' || h === 'localhost';
}

function printHelp(): void {
  const version = readPackageVersion();
  console.log(`Facto CLI (v${version})

Usage:
  facto up [options]                        Boot the Facto Daemon + Live Web Control Room
    --port <1-65535>                        HTTP port (default: 4310)
    --host <addr>                           Bind address (default: 127.0.0.1)
    --token <secret>                        Pairing token (auto-generated for non-loopback; or FACTO_AUTH_TOKEN)
    --repo <path>                           Target git repository (default: cwd)
  facto doctor [--json]                     Detect installed agent CLIs (claude, codex, opencode, gemini, agy) & git/node
  facto init [repoPath]                     Initialize .factory/ SQLite WAL store, PATH snapshot, and crash recovery
  facto status [repoPath]                   Show active tasks, leased worktrees/ports, and any orphan worktrees
  facto worktrees [repoPath] [--prune]      Inspect (and optionally prune) orphaned git worktrees
  facto run "<prompt>" [options]            Execute a task inside an isolated worktree across detected CLI bench
    --paths <glob1,glob2>                   Comma-separated allowed_paths globs (default: **)
    --task-id <id>                          Explicit task ID (default: SF-<timestamp>)
    --repo <path>                           Target git repository (default: cwd)
  facto --version                           Print CLI version
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function parsePortFlag(raw: string | undefined): number {
  if (raw === undefined) return 4310;
  if (!/^\d+$/.test(raw)) {
    console.error(`Invalid --port value "${raw}". Must be an integer between 1 and 65535.`);
    process.exit(1);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`Invalid --port value "${raw}". Must be an integer between 1 and 65535.`);
    process.exit(1);
  }
  return port;
}

function extractPositionalArgs(args: string[], valueFlags: Set<string>): string[] {
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (valueFlags.has(arg)) {
      i++; // skip flag's value
      continue;
    }
    if (arg.startsWith('--')) continue;
    positionals.push(arg);
  }
  return positionals;
}

function cmdDoctor(args: string[]): void {
  const results = detectInstalledClis();
  if (args.includes('--json')) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  console.log('Facto — Environment & CLI Doctor\n');
  for (const cli of results) {
    const icon = cli.found ? '[OK]  ' : '[MISS]';
    const ver = cli.version ? ` (${cli.version})` : '';
    const loc = cli.resolvedPath ? ` -> ${cli.resolvedPath}` : '';
    console.log(`${icon} ${cli.name.padEnd(20)} ${cli.protocol.padEnd(36)}${ver}${loc}`);
  }

  const agentCount = results.filter((r) => r.driver !== 'runtime' && r.found).length;
  console.log(`\nDetected ${agentCount} coding agent CLI(s) ready for Facto.`);
}

async function cmdInit(repoRoot: string): Promise<void> {
  const factoryDir = path.join(repoRoot, '.factory');
  fs.mkdirSync(factoryDir, { recursive: true });

  // Protect runtime artifacts from ever polluting git status
  const gitignorePath = path.join(factoryDir, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(
      gitignorePath,
      'factory.db*\nworktrees/\nhandoffs/\nruntime/\nenv-snapshot.json\n',
      'utf8',
    );
  }

  // Snapshot login-shell PATH so background daemons never fail to find installed CLIs
  const detected = detectInstalledClis();
  fs.writeFileSync(
    path.join(factoryDir, 'env-snapshot.json'),
    `${JSON.stringify({ capturedAt: new Date().toISOString(), PATH: process.env.PATH ?? '', detected }, null, 2)}\n`,
    'utf8',
  );

  const store = new FactoryStore(path.join(factoryDir, 'factory.db'));
  const supervisor = new ProcessSupervisor(store);
  const recovery = await supervisor.reconcileOrphansOnBoot();
  store.close();

  console.log(`Initialized Facto in ${factoryDir}`);
  console.log(`SQLite WAL state store: ${path.join(factoryDir, 'factory.db')}`);
  console.log(
    `Crash recovery check: ${recovery.reapedPids.length} orphan process(es) reaped, ${recovery.pausedTaskIds.length} task(s) marked recoverable.`,
  );
}

function cmdStatus(repoRoot: string): void {
  const dbPath = path.join(repoRoot, '.factory', 'factory.db');
  if (!fs.existsSync(dbPath)) {
    console.log('Not initialized in this directory. Run `facto init` first.');
    return;
  }
  const store = new FactoryStore(dbPath);
  const worktrees = new WorktreeManager(repoRoot, store);
  const tasks = store.listTasks();
  const leases = store.listWorktreeLeases();
  const orphans = worktrees.listOrphans();
  store.close();

  console.log(`Facto Status (${repoRoot})\n`);
  console.log(`Tasks: ${tasks.length}`);
  for (const t of tasks.slice(0, 10)) {
    console.log(
      `  - ${t.id} [${t.status}] stage=${t.currentStageId} tokens=${t.spentTokens} usd=$${t.spentUsd.toFixed(3)} :: ${t.title}`,
    );
  }
  console.log(`\nActive Worktree Leases: ${leases.length}`);
  for (const l of leases) {
    console.log(`  - slot=${l.slotId} task=${l.taskId} branch=${l.branch} PORT=${l.ports.PORT}`);
  }
  console.log(`\nOrphan Worktrees: ${orphans.length}`);
  for (const o of orphans) {
    console.log(`  - ${o.taskId} (${o.worktreePath})`);
  }
}

function cmdWorktrees(repoRoot: string, args: string[]): void {
  const dbPath = path.join(repoRoot, '.factory', 'factory.db');
  if (!fs.existsSync(dbPath)) {
    console.log('Not initialized in this directory. Run `facto init` first.');
    return;
  }
  const prune = args.includes('--prune');
  const store = new FactoryStore(dbPath);
  const worktrees = new WorktreeManager(repoRoot, store);
  const leases = store.listWorktreeLeases();
  const orphans = worktrees.listOrphans();

  try {
    console.log(`Facto Worktrees (${repoRoot})\n`);
    console.log(`Active Leases: ${leases.length}`);
    for (const l of leases) {
      console.log(`  - slot=${l.slotId} task=${l.taskId} branch=${l.branch} PORT=${l.ports.PORT}`);
    }

    console.log(`\nOrphan Worktrees: ${orphans.length}`);
    if (!prune) {
      for (const o of orphans) {
        console.log(`  - ${o.taskId} (${o.worktreePath}${o.branch ? ` · ${o.branch}` : ''})`);
      }
      if (orphans.length > 0) {
        console.log('\nRun `facto worktrees --prune` to remove orphaned worktrees.');
      }
      return;
    }

    let prunedCount = 0;
    for (const o of orphans) {
      try {
        worktrees.cleanup(o.taskId, { force: true });
        console.log(`  [PRUNED] ${o.taskId} (${o.worktreePath})`);
        prunedCount++;
      } catch (err) {
        console.error(
          `  [ERROR]  ${o.taskId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    console.log(`\nPruned ${prunedCount} orphan worktree(s).`);
  } finally {
    store.close();
  }
}

async function cmdRun(args: string[]): Promise<void> {
  const valueFlags = new Set(['--repo', '--paths', '--task-id']);
  const positionals = extractPositionalArgs(args, valueFlags);
  const repoRoot = path.resolve(getFlagValue(args, '--repo') ?? process.cwd());
  const prompt = positionals[0];
  if (!prompt) {
    console.error('Usage: facto run "<prompt>" [--paths src/**] [--task-id SF-101] [--repo <path>]');
    process.exit(1);
  }

  const pathsRaw = getFlagValue(args, '--paths');
  const allowedPaths = pathsRaw ? pathsRaw.split(',').map((s) => s.trim()).filter(Boolean) : ['**'];
  const taskId = getFlagValue(args, '--task-id') ?? `SF-${Date.now().toString(36).toUpperCase()}`;

  const installed = detectInstalledClis().filter((c) => c.driver !== 'runtime' && c.found && c.resolvedPath);
  if (installed.length === 0) {
    console.error('No supported coding agent CLIs found on PATH. Run `facto doctor` to inspect.');
    process.exit(1);
  }

  const bench: AgentBenchEntry[] = installed.map((c) => ({
    id: c.id,
    driver: c.driver as DriverKind,
    binary: c.resolvedPath!,
    args: c.id === 'gemini' ? ['--acp'] : c.driver === 'acp-native' ? ['acp'] : [],
    failoverOn: ['hard_429', 'stuck_loop', 'crash'],
  }));

  const dbPath = path.join(repoRoot, '.factory', 'factory.db');
  const store = new FactoryStore(dbPath);
  const supervisor = new ProcessSupervisor(store);
  await supervisor.reconcileOrphansOnBoot();
  const worktrees = new WorktreeManager(repoRoot, store);
  const runner = new QuotaRelayRunner(store, supervisor, worktrees);

  const now = new Date().toISOString();
  const task = TaskSpecSchema.parse({
    id: taskId,
    projectId: path.basename(repoRoot),
    title: prompt.slice(0, 80),
    goal: prompt,
    allowedPaths,
    createdAt: now,
    updatedAt: now,
  });

  console.log(`Launching ${task.id} across bench [${bench.map((b) => `${b.id}:${b.driver}`).join(' -> ')}]`);
  try {
    const res = await runner.run({
      task,
      stageId: 'build',
      bench,
      initialPrompt: prompt,
      onEvent(ev) {
        if (ev.payload.type === 'message.assistant.completed') {
          console.log(`[${ev.actor.agentName}] ${ev.payload.text}`);
        } else if (ev.payload.type === 'handoff.created') {
          console.log(`[Quota Relay] ${ev.payload.reason} -> handed off to ${ev.payload.toDriver} @ ${ev.payload.checkpointCommit.slice(0, 8)}`);
        }
      },
    });
    console.log(`\nResult: ${res.status} | commit: ${res.finalCommit.slice(0, 8)} | worktree: ${res.worktree.worktreePath}`);
  } finally {
    await supervisor.stopAll();
    store.close();
  }
}

async function main(): Promise<void> {
  const [, , cmd, ...rest] = process.argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printHelp();
    return;
  }
  if (cmd === '--version' || cmd === '-v') {
    console.log(readPackageVersion());
    return;
  }

  const repoRoot = path.resolve(rest[0] && !rest[0].startsWith('--') ? rest[0] : process.cwd());

  switch (cmd) {
    case 'up':
    case 'serve': {
      const port = parsePortFlag(getFlagValue(rest, '--port'));
      const host = getFlagValue(rest, '--host') ?? '127.0.0.1';
      const tokenOpt = getFlagValue(rest, '--token') ?? process.env.FACTO_AUTH_TOKEN;
      const targetRepo = path.resolve(getFlagValue(rest, '--repo') ?? process.cwd());
      const running = await startDaemonServer({
        repoRoot: targetRepo,
        host,
        port,
        authToken: tokenOpt,
      });
      console.log(`Facto Daemon + Control Room live at ${running.url}`);
      if (running.authToken) {
        const displayHost =
          host === '0.0.0.0'
            ? '<your-host>'
            : host.includes(':') && !host.startsWith('[')
              ? `[${host}]`
              : host;
        if (!isLoopbackHost(host)) {
          console.log(`Pairing auth enabled (non-loopback bind):`);
          console.log(`  Pairing URL: http://${displayHost}:${running.port}/?token=${running.authToken}`);
        } else {
          console.log(`Pairing auth enabled:`);
          console.log(`  Pairing URL: ${running.url}/?token=${running.authToken}`);
        }
        console.log(`  Token:       ${running.authToken}`);
      }
      console.log(`SQLite WAL store: ${running.store.dbPath}`);
      process.on('SIGINT', () => {
        void running.close().then(() => process.exit(0));
      });
      process.on('SIGTERM', () => {
        void running.close().then(() => process.exit(0));
      });
      await new Promise(() => {});
      return;
    }
    case 'doctor':
      cmdDoctor(rest);
      return;
    case 'init':
      await cmdInit(repoRoot);
      return;
    case 'status':
      cmdStatus(repoRoot);
      return;
    case 'worktrees':
      cmdWorktrees(repoRoot, rest);
      return;
    case 'run':
      await cmdRun(rest);
      return;
    default:
      console.error(`Unknown command: "${cmd}"\n`);
      printHelp();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
