import { describe, it, expect, afterEach, vi } from 'vitest';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { GodotConnection, type GodotConnectionOptions } from '../../connection/websocket.js';
import { getServerVersion } from '../../version.js';

vi.mock('../../utils/logger.js', () => ({
  logger: {
    debug: vi.fn(), info: vi.fn(), notice: vi.fn(), warning: vi.fn(),
    warningRateLimited: vi.fn(), error: vi.fn(), critical: vi.fn(),
  },
}));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Plays the addon: one client at a time, the rest get a 4001 close.
class FakeBridge {
  holder: WsSocket | null = null;
  accepted = 0;
  rejected = 0;
  commands: string[] = [];
  clientIds: unknown[] = [];
  answer: (command: string) => { delayMs?: number; drop?: boolean } = () => ({});

  constructor(readonly wss: WebSocketServer) {
    wss.on('connection', (socket) => {
      if (this.holder) {
        this.rejected++;
        socket.close(4001, 'Another client is already connected');
        return;
      }
      this.holder = socket;
      this.accepted++;
      socket.on('close', () => {
        if (this.holder === socket) this.holder = null;
      });
      socket.on('message', async (raw) => {
        const msg = JSON.parse(raw.toString()) as { id: string; command: string; params?: Record<string, unknown> };
        if (msg.command !== 'mcp_handshake') this.commands.push(msg.command);
        else this.clientIds.push(msg.params?.client_id);
        const { delayMs = 0, drop = false } = msg.command === 'mcp_handshake' ? {} : this.answer(msg.command);
        if (drop) return socket.terminate();
        if (delayMs) await sleep(delayMs);
        const result = msg.command === 'mcp_handshake'
          ? { addon_version: getServerVersion(), project_path: '/p', godot_version: '4.7.2' }
          : { command: msg.command };
        socket.send(JSON.stringify({ id: msg.id, status: 'success', result }));
      });
    });
  }

  get port(): number {
    return (this.wss.address() as AddressInfo).port;
  }
}

async function startBridge(port = 0): Promise<FakeBridge> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port });
  await once(wss, 'listening');
  return new FakeBridge(wss);
}

describe('on-demand connection', () => {
  const clients: GodotConnection[] = [];
  const bridges: FakeBridge[] = [];

  async function bridgeUp(port?: number): Promise<FakeBridge> {
    const bridge = await startBridge(port);
    bridges.push(bridge);
    return bridge;
  }

  function client(port: number, options: GodotConnectionOptions = {}): GodotConnection {
    const c = new GodotConnection({ host: '127.0.0.1', port, idleReleaseMs: 100, acquireTimeoutMs: 3000, ...options });
    clients.push(c);
    return c;
  }

  afterEach(async () => {
    clients.splice(0).forEach((c) => c.disconnect());
    for (const bridge of bridges.splice(0)) {
      bridge.wss.clients.forEach((socket) => socket.terminate());
      await new Promise((resolve) => bridge.wss.close(resolve));
    }
  });

  it('connects for the first command and lets go when idle', async () => {
    const bridge = await bridgeUp();
    const c = client(bridge.port);
    expect(bridge.accepted).toBe(0);

    await c.sendCommand('a');
    expect(bridge.holder).not.toBeNull();
    await vi.waitFor(() => expect(bridge.holder).toBeNull());
    expect(c.isConnected).toBe(false);
    // Still known, for tools that only want to say which project this is.
    expect(c.projectPath).toBe('/p');
  });

  it('keeps one connection for commands that follow each other closely', async () => {
    const bridge = await bridgeUp();
    const c = client(bridge.port, { idleReleaseMs: 300 });
    for (let i = 0; i < 5; i++) {
      await c.sendCommand('a');
      await sleep(20);
    }
    expect(bridge.accepted).toBe(1);
  });

  it('does not release under a command that outlasts the idle period', async () => {
    const bridge = await bridgeUp();
    bridge.answer = () => ({ delayMs: 400 });
    const c = client(bridge.port);
    await expect(c.sendCommand('slow')).resolves.toEqual({ command: 'slow' });
    expect(bridge.accepted).toBe(1);
  });

  it('shares one connection attempt between parallel commands', async () => {
    const bridge = await bridgeUp();
    const c = client(bridge.port);
    await Promise.all(['a', 'b', 'c'].map((name) => c.sendCommand(name)));
    expect(bridge.accepted).toBe(1);
    expect(bridge.rejected).toBe(0);
  });

  it('waits for its turn instead of failing when another client is connected', async () => {
    const bridge = await bridgeUp();
    const first = client(bridge.port, { idleReleaseMs: 500 });
    const second = client(bridge.port);
    await first.sendCommand('first');
    await expect(second.sendCommand('second')).resolves.toEqual({ command: 'second' });
    expect(bridge.rejected).toBeGreaterThan(0);
  });

  it('serves several clients that all want the bridge at once', async () => {
    const bridge = await bridgeUp();
    const all = Array.from({ length: 4 }, () => client(bridge.port, { idleReleaseMs: 50, acquireTimeoutMs: 8000 }));
    const results = await Promise.all(all.map(async (c, i) => {
      await c.sendCommand(`${i}-1`);
      await sleep(150);
      return c.sendCommand(`${i}-2`);
    }));
    expect(results).toHaveLength(4);
    expect([...bridge.commands].sort()).toEqual(all.flatMap((_, i) => [`${i}-1`, `${i}-2`]));
  }, 15000);

  it('gives up after the acquire timeout and says who is in the way', async () => {
    const bridge = await bridgeUp();
    const holder = client(bridge.port, { idleReleaseMs: 0 });
    await holder.connect();
    const c = client(bridge.port, { acquireTimeoutMs: 700 });
    const start = Date.now();
    await expect(c.sendCommand('a')).rejects.toThrow(/Another client is already connected/);
    expect(Date.now() - start).toBeLessThan(2000);
    expect(bridge.commands).toEqual([]);
  });

  it('fails at once when nothing listens', async () => {
    const bridge = await bridgeUp();
    const port = bridge.port;
    await new Promise((resolve) => bridge.wss.close(resolve));
    const c = client(port, { acquireTimeoutMs: 20000 });
    await expect(c.sendCommand('a')).rejects.toThrow(/Cannot reach Godot/);
  });

  it('waits for the editor to come back after restarting it', async () => {
    const bridge = await bridgeUp();
    const port = bridge.port;
    const c = client(port, { idleReleaseMs: 50 });
    await c.sendCommand('restart_editor');
    bridge.wss.clients.forEach((socket) => socket.terminate());
    await new Promise((resolve) => bridge.wss.close(resolve));

    const pending = c.sendCommand('after');
    await sleep(500);
    await bridgeUp(port);
    await expect(pending).resolves.toEqual({ command: 'after' });
  });

  it('never resends a command whose connection dropped, and recovers on the next', async () => {
    const bridge = await bridgeUp();
    bridge.answer = (command) => ({ drop: command === 'risky' });
    const c = client(bridge.port);
    await expect(c.sendCommand('risky')).rejects.toThrow(/Connection closed/);
    await sleep(300);
    expect(bridge.commands).toEqual(['risky']);
    await expect(c.sendCommand('next')).resolves.toEqual({ command: 'next' });
  });

  it('keeps its client id across connections, so the addon knows who holds a playtest', async () => {
    const bridge = await bridgeUp();
    const first = client(bridge.port, { idleReleaseMs: 30 });
    const second = client(bridge.port, { idleReleaseMs: 30 });
    for (const c of [first, first, second]) {
      await c.sendCommand('a');
      await vi.waitFor(() => expect(bridge.holder).toBeNull());
    }
    const [a, b, other] = bridge.clientIds;
    expect(a).toBeTruthy();
    expect(b).toBe(a);
    expect(other).not.toBe(a);
  });

  it('reports an addon version mismatch once, not on every connection', async () => {
    const bridge = await bridgeUp();
    const c = client(bridge.port, { idleReleaseMs: 30 });
    vi.spyOn(c, 'serverVersion', 'get').mockReturnValue('0.0.0');
    const mismatch = vi.fn();
    c.on('version_mismatch', mismatch);
    for (let i = 0; i < 3; i++) {
      await c.sendCommand('a');
      await vi.waitFor(() => expect(bridge.holder).toBeNull());
    }
    expect(bridge.accepted).toBe(3);
    expect(mismatch).toHaveBeenCalledTimes(1);
  });
});
