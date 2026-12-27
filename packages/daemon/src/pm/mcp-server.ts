import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { buildRepoMap } from '../context/repo-map.ts';
import { FactoryStore } from '../db/store.ts';
import { PmRouter } from './pm-router.ts';

export interface McpServerContext {
  repoRoot: string;
  projectId: string;
  taskId: string;
  stageId: string;
  store: FactoryStore;
  onSuspendForHuman?: (taskId: string) => Promise<void>;
}

/**
 * Local Factory MCP Server (JSON-RPC 2.0 over stdio):
 * Exposes `repo_map`, `memory_query`, and `ask_pm` uniformly to Claude Code, Codex,
 * OpenCode, Gemini CLI, and Antigravity via MCP server injection.
 */
export class FactoryMcpServer {
  private readonly ctx: McpServerContext;
  private readonly pmRouter: PmRouter;

  constructor(ctx: McpServerContext) {
    this.ctx = ctx;
    this.pmRouter = new PmRouter(ctx.store);
  }

  public async handleRpcMessage(msg: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const id = msg.id;
    const method = String(msg.method ?? '');
    const params = (msg.params ?? {}) as Record<string, unknown>;

    // JSON-RPC 2.0 notifications never receive a response
    if (!hasId || method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'software-factory-mcp', version: '0.1.0' },
        },
      };
    }

    if (method === 'ping') {
      return {
        jsonrpc: '2.0',
        id,
        result: {},
      };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            {
              name: 'repo_map',
              description: 'Returns a compact, ranked symbol map of the repository to avoid blind file grepping.',
              inputSchema: {
                type: 'object',
                properties: {
                  maxTokens: { type: 'number' },
                  focusPaths: { type: 'array', items: { type: 'string' } },
                },
              },
            },
            {
              name: 'memory_query',
              description: 'Queries verified active Product, Architecture, Taste, and Incident memory rules for this project.',
              inputSchema: {
                type: 'object',
                required: ['query'],
                properties: {
                  query: { type: 'string' },
                  limit: { type: 'number' },
                },
              },
            },
            {
              name: 'ask_pm',
              description: 'Ask the Product Manager a product/UX ambiguity question (strictly non-technical). Auto-answers from Product Memory or escalates cleanly to the human.',
              inputSchema: {
                type: 'object',
                required: ['question'],
                properties: {
                  question: { type: 'string' },
                  reversibility: {
                    type: 'string',
                    enum: ['easily_reversible', 'costly_to_reverse', 'irreversible_user_impact'],
                  },
                  blocking: { type: 'boolean' },
                },
              },
            },
          ],
        },
      };
    }

    if (method === 'tools/call') {
      const name = String(params.name ?? '');
      const args = (params.arguments ?? {}) as Record<string, unknown>;

      try {
        if (name === 'repo_map') {
          const res = buildRepoMap(this.ctx.repoRoot, this.ctx.store, {
            projectId: this.ctx.projectId,
            maxTokens: typeof args.maxTokens === 'number' ? args.maxTokens : 1800,
            focusPaths: Array.isArray(args.focusPaths) ? args.focusPaths.map(String) : undefined,
          });
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: res.rendered }] },
          };
        }

        if (name === 'memory_query') {
          const hits = this.ctx.store.searchActiveMemories(
            String(args.query ?? ''),
            this.ctx.projectId,
            typeof args.limit === 'number' ? args.limit : 8,
          );
          const text =
            hits.length > 0
              ? hits.map((m) => `[${m.id}|${m.tier}|${m.scopeGlobs.join(',')}] ${m.text}`).join('\n')
              : 'No active memories matched that query.';
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text }] },
          };
        }

        if (name === 'ask_pm') {
          const res = await this.pmRouter.askPm(
            {
              taskId: this.ctx.taskId,
              projectId: this.ctx.projectId,
              stageId: this.ctx.stageId,
              question: String(args.question ?? ''),
              reversibility: args.reversibility as 'easily_reversible' | 'costly_to_reverse' | 'irreversible_user_impact' | undefined,
              blocking: typeof args.blocking === 'boolean' ? args.blocking : true,
            },
            { onSuspendForHuman: this.ctx.onSuspendForHuman },
          );
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(res) }] },
          };
        }

        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown Factory MCP tool: ${name}` },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unsupported MCP method: ${method}` },
    };
  }

  public serveStdio(): void {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    // Serialize line processing so JSON-RPC responses are always emitted in order
    let chain: Promise<void> = Promise.resolve();

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      chain = chain.then(async () => {
        let parsed: Record<string, unknown>;
        try {
          const val: unknown = JSON.parse(trimmed);
          if (!val || typeof val !== 'object' || Array.isArray(val)) {
            process.stdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32600, message: 'Invalid Request: expected JSON object' },
              })}\n`,
            );
            return;
          }
          parsed = val as Record<string, unknown>;
        } catch (err) {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: err instanceof Error ? err.message : String(err) },
            })}\n`,
          );
          return;
        }

        const hasId = Object.prototype.hasOwnProperty.call(parsed, 'id') && parsed.id !== undefined;
        try {
          const reply = await this.handleRpcMessage(parsed);
          if (reply && hasId) {
            process.stdout.write(`${JSON.stringify(reply)}\n`);
          }
        } catch (err) {
          if (hasId) {
            process.stdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
              })}\n`,
            );
          }
        }
      });
    });
  }
}

function parseCliFlag(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : undefined;
}

const isMainEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isMainEntry) {
  const argv = process.argv.slice(2);
  const repoRoot = path.resolve(parseCliFlag(argv, '--repo') ?? process.cwd());
  const dbPath = parseCliFlag(argv, '--db') ?? path.join(repoRoot, '.factory', 'factory.db');
  const store = new FactoryStore(dbPath);
  const projects = store.listProjects();
  const projectId = parseCliFlag(argv, '--project') ?? projects[0]?.id ?? path.basename(repoRoot);
  const taskId = parseCliFlag(argv, '--task') ?? 'mcp-stdio';
  const stageId = parseCliFlag(argv, '--stage') ?? 'build';

  const server = new FactoryMcpServer({
    repoRoot,
    projectId,
    taskId,
    stageId,
    store,
  });

  const shutdown = () => {
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  server.serveStdio();
}
