import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { FactoryStore } from '../db/store.ts';

export interface AllocatedRuntimePorts {
  slotId: number;
  ports: {
    PORT: number;
    VITE_PORT: number;
    API_PORT: number;
    DB_PORT: number;
  };
  env: Record<string, string>;
}

async function isPortFree(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

/**
 * Deterministic per-worktree Port & Runtime Environment Allocator backed by SQLite leases.
 * Guarantees two concurrent tasks never collide on PORT, VITE_PORT, API_PORT, DB_PORT,
 * Docker Compose project name, or DB schema — while sharing package caches cleanly.
 */
export class RuntimePortAllocator {
  private readonly store: FactoryStore;
  private readonly basePort: number;
  private readonly maxSlots: number;
  private allocChain: Promise<void> = Promise.resolve();

  constructor(store: FactoryStore, opts?: { basePort?: number; maxSlots?: number }) {
    this.store = store;
    this.basePort = opts?.basePort ?? 4400;
    this.maxSlots = opts?.maxSlots ?? 64;
  }

  public allocate(
    taskId: string,
    worktreePath: string,
    branch: string,
  ): Promise<AllocatedRuntimePorts> {
    // Serialize allocations with an in-process promise mutex to eliminate TOCTOU slot collisions
    const next = this.allocChain.then(() => this.allocateInner(taskId, worktreePath, branch));
    this.allocChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async allocateInner(
    taskId: string,
    worktreePath: string,
    branch: string,
  ): Promise<AllocatedRuntimePorts> {
    const existing = this.store.getWorktreeLease(taskId);
    if (existing) {
      return {
        slotId: existing.slotId,
        ports: existing.ports as AllocatedRuntimePorts['ports'],
        env: this.buildRuntimeEnv(existing.slotId, existing.ports as AllocatedRuntimePorts['ports']),
      };
    }

    const usedSlots = new Set(this.store.listWorktreeLeases().map((l) => l.slotId));

    for (let slot = 0; slot < this.maxSlots; slot++) {
      if (usedSlots.has(slot)) continue;
      const base = this.basePort + slot * 10;
      const ports = {
        PORT: base,
        VITE_PORT: base + 1,
        API_PORT: base + 2,
        DB_PORT: base + 3,
      };

      const checks = await Promise.all([
        isPortFree(ports.PORT),
        isPortFree(ports.VITE_PORT),
        isPortFree(ports.API_PORT),
        isPortFree(ports.DB_PORT),
      ]);

      if (checks.every(Boolean)) {
        this.store.saveWorktreeLease({
          slotId: slot,
          taskId,
          worktreePath,
          branch,
          ports,
          leasedAt: new Date().toISOString(),
        });
        return {
          slotId: slot,
          ports,
          env: this.buildRuntimeEnv(slot, ports),
        };
      }
    }

    throw new Error(`No free runtime port slots available (checked ${this.maxSlots} slots from ${this.basePort})`);
  }

  public release(taskId: string): void {
    this.store.releaseWorktreeLease(taskId);
  }

  private buildRuntimeEnv(
    slotId: number,
    ports: AllocatedRuntimePorts['ports'],
  ): Record<string, string> {
    const cacheRoot = path.join(os.homedir(), '.cache', 'software-factory');
    return {
      PORT: String(ports.PORT),
      VITE_PORT: String(ports.VITE_PORT),
      API_PORT: String(ports.API_PORT),
      DB_PORT: String(ports.DB_PORT),
      COMPOSE_PROJECT_NAME: `factory_wt_${slotId}`,
      FACTORY_DB_SCHEMA: `factory_wt_${slotId}`,
      FACTORY_SLOT_ID: String(slotId),
      // Shared package caches so parallel worktrees don't duplicate gigabytes
      npm_config_cache: path.join(cacheRoot, 'npm'),
      PNPM_STORE_DIR: path.join(cacheRoot, 'pnpm-store'),
      UV_CACHE_DIR: path.join(cacheRoot, 'uv'),
    };
  }
}
