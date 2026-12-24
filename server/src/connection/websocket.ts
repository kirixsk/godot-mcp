import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { ResponseSchema, createRequest, isSuccessResponse, isErrorResponse } from './protocol.js';
import {
  GodotConnectionError,
  GodotCommandError,
  GodotTimeoutError,
} from '../utils/errors.js';
import { getServerVersion } from '../version.js';
import { logger } from '../utils/logger.js';
import { getTargetHost, getConnectionStrategy } from '../utils/connection-strategy.js';
import { QUICK_TIMEOUT_MS } from './timeouts.js';

const DEFAULT_PORT = 6550;
const DEFAULT_HOST = 'localhost';
const HANDSHAKE_TIMEOUT_MS = 5000;
const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 16000, 30000];
const PING_INTERVAL_MS = 30000;
const PONG_TIMEOUT_MS = 10000;

// On-demand mode: the addon serves one client, so a server that holds the
// bridge while its agent does something else locks every other agent out.
const DEFAULT_IDLE_RELEASE_MS = 1000;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 20000;
const ACQUIRE_RETRY_MIN_MS = 250;
const ACQUIRE_RETRY_JITTER_MS = 250;
// How long a refused connection counts as "the editor is still restarting".
const RESTART_GRACE_MS = 60000;
// The editor acknowledges a restart, then quits a moment later. Connecting
// before it is gone would reach the old process.
const RESTART_SETTLE_MS = 1500;

const CLOSE_CODE_ALREADY_CONNECTED = 4001;
const CLOSE_CODE_STALE = 4002;
const CLOSE_CODE_REPLACED = 4003;

export type DisconnectReason =
  | 'never_connected'
  | 'rejected_another_client'
  | 'replaced_by_new_client'
  | 'connection_refused'
  | 'connection_lost'
  | 'closed_normally'
  | 'error';

export interface ConnectionDiagnostics {
  currentState: 'connected' | 'disconnected' | 'connecting' | 'reconnecting';
  lastDisconnectReason: DisconnectReason;
  rejectionCount: number;
  reconnectAttempts: number;
  lastErrorMessage: string | null;
  url: string;
  environment: 'wsl' | 'native';
}

export type HandshakeStatus = 'pending' | 'success' | 'failed' | 'timeout';

export interface HandshakeResult {
  addonVersion: string;
  godotVersion: string;
  projectPath: string;
  projectName: string;
  handshakeStatus: HandshakeStatus;
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timeoutId: NodeJS.Timeout;
}

export interface GodotConnectionOptions {
  host?: string;
  port?: number;
  autoReconnect?: boolean;
  /**
   * Above 0: connect when a command needs the bridge and close the connection
   * after this long with no command in flight. 0 (default): hold it.
   */
  idleReleaseMs?: number;
  /** On-demand mode: how long a command waits while another client holds the bridge. */
  acquireTimeoutMs?: number;
}

export class GodotConnection extends EventEmitter {
  private ws: WebSocket | null = null;
  private pendingRequests: Map<string, PendingRequest> = new Map();
  private reconnectAttempt = 0;
  private reconnectTimeout: NodeJS.Timeout | null = null;
  private pingInterval: NodeJS.Timeout | null = null;
  private pongTimeout: NodeJS.Timeout | null = null;
  private isClosing = false;
  private heartbeatPending = false;
  private handshakeResult: HandshakeResult | null = null;

  private lastDisconnectReason: DisconnectReason = 'never_connected';
  private rejectionCount = 0;
  private lastErrorMessage: string | null = null;
  private currentState: 'connected' | 'disconnected' | 'connecting' | 'reconnecting' = 'disconnected';

  private readonly host: string;
  private readonly _port: number;
  private readonly autoReconnect: boolean;
  private readonly idleReleaseMs: number;
  private readonly acquireTimeoutMs: number;

  private activeCommands = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private acquiring: Promise<void> | null = null;
  private acquireDeadline = 0;
  private restartGraceUntil = 0;
  private connectNotBefore = 0;
  private reportedMismatch: string | null = null;
  // Tells the addon which agent is calling, across reconnects.
  private readonly clientId = crypto.randomUUID();
  /** Shown to other agents while this one has the editor reserved. */
  clientLabel = 'a godot-mcp client';

  constructor(options: GodotConnectionOptions = {}) {
    super();
    this.host = options.host ?? DEFAULT_HOST;
    this._port = options.port ?? DEFAULT_PORT;
    this.idleReleaseMs = options.idleReleaseMs ?? 0;
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
    this.autoReconnect = !this.onDemand && (options.autoReconnect ?? true);
  }

  get onDemand(): boolean {
    return this.idleReleaseMs > 0;
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  get url(): string {
    return `ws://${this.host}:${this._port}`;
  }

  get port(): number {
    return this._port;
  }

  get addonVersion(): string | null {
    return this.handshakeResult?.addonVersion ?? null;
  }

  get projectPath(): string | null {
    return this.handshakeResult?.projectPath ?? null;
  }

  get projectName(): string | null {
    return this.handshakeResult?.projectName ?? null;
  }

  get godotVersion(): string | null {
    return this.handshakeResult?.godotVersion ?? null;
  }

  get serverVersion(): string {
    return getServerVersion();
  }

  get versionsMatch(): boolean {
    if (!this.handshakeResult) return false;
    return this.handshakeResult.addonVersion === this.serverVersion;
  }

  getDiagnostics(): ConnectionDiagnostics {
    const strategy = getConnectionStrategy(this._port);
    return {
      currentState: this.currentState,
      lastDisconnectReason: this.lastDisconnectReason,
      rejectionCount: this.rejectionCount,
      reconnectAttempts: this.reconnectAttempt,
      lastErrorMessage: this.lastErrorMessage,
      url: this.url,
      environment: strategy.environment,
    };
  }

  getDiagnosticMessage(): string {
    const diag = this.getDiagnostics();
    const lines: string[] = [];

    switch (diag.lastDisconnectReason) {
      case 'rejected_another_client':
        lines.push('Status: Another client is already connected to Godot');
        if (diag.rejectionCount > 1) {
          lines.push(`Details: ${diag.rejectionCount} connection attempts rejected`);
        }
        lines.push('Suggestion: Only one client can drive the Godot bridge at a time.');
        if (this.onDemand) {
          lines.push('  The next tool call tries again, so retry it shortly.');
          lines.push('  A client that never lets go is holding a persistent connection: a godot-mcp version');
          lines.push('  that connects at startup, or one with GODOT_MCP_IDLE_RELEASE_MS=0. To find it:');
        } else {
          lines.push('  This client keeps retrying and will connect once the other disconnects.');
          lines.push('  If you did not expect another client, check for duplicate godot-mcp processes:');
        }
        lines.push('    macOS/Linux: ps aux | grep godot-mcp');
        lines.push('    Windows: Get-Process -Name node | ? CommandLine -Like "*godot-mcp*"');
        break;

      case 'replaced_by_new_client':
        lines.push('Status: Another client took over the Godot bridge');
        lines.push('Suggestion: Reconnecting automatically; this recovers once the other client disconnects.');
        break;

      case 'connection_refused':
        lines.push(`Status: Cannot reach Godot at ${diag.url}`);
        lines.push('Suggestion: Ensure Godot is running with the MCP addon enabled.');
        if (diag.environment === 'wsl') {
          lines.push('  Running in WSL: 127.0.0.1 does not cross to the Windows host.');
          lines.push('  In the Godot MCP panel set Bind mode: WSL (not Localhost), or set GODOT_HOST.');
        }
        break;

      case 'connection_lost':
        lines.push('Status: Connection to Godot was lost');
        if (diag.reconnectAttempts > 0) {
          lines.push(`Details: ${diag.reconnectAttempts} reconnection attempts made`);
        }
        lines.push('Suggestion: Check if Godot is still running.');
        break;

      case 'never_connected':
        lines.push(`Status: Never successfully connected to Godot at ${diag.url}`);
        lines.push('Suggestion: Ensure Godot is running with the MCP addon enabled.');
        if (diag.environment === 'wsl') {
          lines.push('  Running in WSL: 127.0.0.1 does not cross to the Windows host.');
          lines.push('  In the Godot MCP panel set Bind mode: WSL (not Localhost), or set GODOT_HOST.');
        }
        break;

      case 'error':
        lines.push('Status: Connection error');
        if (diag.lastErrorMessage) {
          lines.push(`Details: ${diag.lastErrorMessage}`);
        }
        break;

      default:
        lines.push(`Status: Disconnected (${diag.lastDisconnectReason})`);
    }

    return lines.join('\n');
  }

  /**
   * Make sure the bridge is connected. In on-demand mode this opens the
   * connection, waiting up to `waitMs` while another client holds the bridge.
   */
  async ensureConnected(waitMs: number = this.acquireTimeoutMs): Promise<void> {
    if (!this.onDemand) {
      if (!this.isConnected) throw this.notConnectedError();
      return;
    }
    // An open socket is not enough: a rejected client's socket opens too, just
    // before the 4001 close. Only a finished handshake proves acceptance.
    if (!(this.isConnected && this.currentState === 'connected')) {
      // Concurrent callers share one attempt, which lasts as long as the most
      // patient of them allows.
      this.acquireDeadline = Math.max(this.acquireDeadline, Date.now() + waitMs);
      this.acquiring ??= this.acquire().finally(() => {
        this.acquiring = null;
        this.acquireDeadline = 0;
      });
      await this.acquiring;
    }
    this.scheduleIdleRelease();
  }

  private async acquire(): Promise<void> {
    this.isClosing = false;
    const settle = this.connectNotBefore - Date.now();
    if (settle > 0) await new Promise((resolve) => setTimeout(resolve, settle));
    for (;;) {
      this.lastDisconnectReason = 'never_connected';
      try {
        await this.connect({ handshakeTimeout: Math.max(1000, this.acquireDeadline - Date.now()) });
        return;
      } catch {
        // The reason is recorded by the socket handlers.
      }

      const reason = this.lastDisconnectReason as DisconnectReason;
      const waitingForTurn =
        reason === 'rejected_another_client' || reason === 'replaced_by_new_client';
      const waitingForRestart = Date.now() < this.restartGraceUntil;
      const delay = ACQUIRE_RETRY_MIN_MS + Math.random() * ACQUIRE_RETRY_JITTER_MS;
      if (
        this.isClosing ||
        !(waitingForTurn || waitingForRestart) ||
        Date.now() + delay > this.acquireDeadline
      ) {
        throw this.notConnectedError();
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (this.isClosing) throw this.notConnectedError();
    }
  }

  private notConnectedError(): GodotConnectionError {
    return new GodotConnectionError(`Not connected to Godot\n${this.getDiagnosticMessage()}`);
  }

  private scheduleIdleRelease(): void {
    this.clearIdleTimer();
    if (!this.onDemand || this.activeCommands > 0 || !this.ws) return;
    this.idleTimer = setTimeout(() => this.release(), this.idleReleaseMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  // Give the bridge up between commands. Editor and game state live in Godot,
  // so nothing is lost. The socket is detached first: its late 'close' event
  // must not disturb a connection opened in the meantime.
  private release(): void {
    const ws = this.ws;
    if (!ws || this.activeCommands > 0) return;
    this.ws = null;
    this.currentState = 'disconnected';
    this.cleanup();
    ws.close(1000, 'Idle');
    this.emit('released');
  }

  async connect(opts: { handshakeTimeout?: number } = {}): Promise<void> {
    if (this.isConnected) {
      return;
    }

    return new Promise((resolve, reject) => {
      this.isClosing = false;
      this.currentState = this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting';
      const ws = new WebSocket(this.url, opts);
      this.ws = ws;

      ws.on('open', async () => {
        this.reconnectAttempt = 0;
        this.startPingInterval();

        try {
          await this.performHandshake();
        } catch (error) {
          // Closed mid-handshake, typically a 4001 rejection: never connected.
          if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
            reject(new GodotConnectionError('Connection closed during handshake'));
            return;
          }
          const errorMessage = error instanceof Error ? error.message : String(error);
          logger.error('Handshake failed (addon may be outdated)', { error: errorMessage });
          this.emit('handshake_failed', { error: errorMessage });
        }

        // Connection is valid regardless of handshake outcome - handshake provides
        // version metadata but isn't required for operation (backwards compatibility)
        this.currentState = 'connected';
        this.rejectionCount = 0;

        this.emit('connected');
        resolve();
      });

      ws.on('message', (data) => {
        this.handleMessage(data.toString());
      });

      ws.on('pong', () => {
        this.clearPongTimeout();
      });

      ws.on('close', (code, reason) => {
        // Released or disconnected on purpose; this.ws may already be a newer one.
        if (this.ws !== ws) {
          reject(new GodotConnectionError('Connection closed'));
          return;
        }
        const wasConnected = this.currentState === 'connected';
        this.currentState = 'disconnected';

        if (code === CLOSE_CODE_ALREADY_CONNECTED) {
          this.lastDisconnectReason = 'rejected_another_client';
          this.rejectionCount++;
          // Back off in proportion to how many times we've been rejected so a
          // lingering second client doesn't busy-loop reconnecting every second
          // (each brief 'open' resets reconnectAttempt before this close fires).
          this.reconnectAttempt = Math.min(this.rejectionCount - 1, RECONNECT_DELAYS.length - 1);
          const reasonStr = reason?.toString() || 'Another client is already connected';
          logger.warningRateLimited(
            'rejected-another-client',
            'Another client holds the Godot bridge; will keep retrying',
            {
              reason: reasonStr,
              rejectionCount: this.rejectionCount,
            }
          );
        } else if (code === CLOSE_CODE_REPLACED) {
          // A newer client took over the bridge. Don't latch this connection
          // dead - keep reconnecting so it recovers automatically once the
          // other client disconnects (or is itself replaced).
          this.lastDisconnectReason = 'replaced_by_new_client';
          const reasonStr = reason?.toString() || 'Replaced by new client';
          logger.warningRateLimited(
            'replaced-by-new-client',
            'Connection was replaced by another client; will attempt to reconnect',
            {
              reason: reasonStr,
              suggestion: 'This client reconnects when the Godot bridge is free again.',
            }
          );
        } else if (code === CLOSE_CODE_STALE) {
          this.lastDisconnectReason = 'connection_lost';
          const reasonStr = reason?.toString() || 'Connection timed out (no activity)';
          logger.warning('Godot closed stale connection, will reconnect', {
            reason: reasonStr,
          });
        } else if (wasConnected) {
          this.lastDisconnectReason = 'connection_lost';
        } else if (this.lastDisconnectReason === 'never_connected') {
          this.lastDisconnectReason = 'connection_refused';
        }

        this.cleanup();
        this.emit('disconnected');
        if (this.autoReconnect && !this.isClosing) {
          this.scheduleReconnect();
        }
      });

      ws.on('error', (error) => {
        if (this.ws !== ws) return;
        this.lastErrorMessage = error.message;
        if (error.message.includes('ECONNREFUSED')) {
          this.lastDisconnectReason = 'connection_refused';
        } else {
          this.lastDisconnectReason = 'error';
        }
        if (this.listenerCount('error') > 0) this.emit('error', error);
        if (!this.isConnected) {
          reject(new GodotConnectionError(`Failed to connect: ${error.message}`));
        }
      });
    });
  }

  disconnect(): void {
    this.isClosing = true;
    this.lastDisconnectReason = 'closed_normally';
    this.currentState = 'disconnected';
    this.cleanup();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  // Long-running commands (game_time step, input sequence) pass an explicit
  // opts.timeoutMs derived from their in-game budget (see timeouts.ts); every
  // other command falls back to the quick default.
  async sendCommand<T = unknown>(
    command: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number } = {}
  ): Promise<T> {
    this.activeCommands++;
    this.clearIdleTimer();
    let restarting = false;
    try {
      await this.ensureConnected();
      const result = await this.request<T>(command, params, opts.timeoutMs ?? QUICK_TIMEOUT_MS);
      restarting = command === 'restart_editor';
      return result;
    } finally {
      this.activeCommands--;
      if (restarting && this.onDemand) {
        this.restartGraceUntil = Date.now() + RESTART_GRACE_MS;
        this.connectNotBefore = Date.now() + RESTART_SETTLE_MS;
        this.release();
      } else {
        this.scheduleIdleRelease();
      }
    }
  }

  // A command is sent once and never resent: most are not idempotent, and a
  // lost connection does not say whether the editor ran it.
  private request<T>(
    command: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<T> {
    if (!this.isConnected) {
      return Promise.reject(this.notConnectedError());
    }
    const request = createRequest(command, params);

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pendingRequests.delete(request.id);
        reject(new GodotTimeoutError(command, timeoutMs));
      }, timeoutMs);

      this.pendingRequests.set(request.id, {
        resolve: resolve as (result: unknown) => void,
        reject,
        timeoutId,
      });

      this.ws!.send(JSON.stringify(request));
    });
  }

  private async performHandshake(): Promise<void> {
    const request = createRequest('mcp_handshake', {
      server_version: this.serverVersion,
      client_id: this.clientId,
      client_label: this.clientLabel,
    });

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pendingRequests.delete(request.id);
        this.handshakeResult = {
          addonVersion: 'unknown',
          godotVersion: 'unknown',
          projectPath: '',
          projectName: '',
          handshakeStatus: 'timeout',
        };
        reject(new GodotTimeoutError('mcp_handshake', HANDSHAKE_TIMEOUT_MS));
      }, HANDSHAKE_TIMEOUT_MS);

      this.pendingRequests.set(request.id, {
        resolve: (result: unknown) => {
          const data = result as {
            addon_version?: string;
            godot_version?: string;
            project_path?: string;
            project_name?: string;
          };

          this.handshakeResult = {
            addonVersion: data.addon_version ?? 'unknown',
            godotVersion: data.godot_version ?? 'unknown',
            projectPath: data.project_path ?? '',
            projectName: data.project_name ?? '',
            handshakeStatus: 'success',
          };

          // Once per addon version: on-demand mode handshakes all the time.
          if (!this.versionsMatch && this.reportedMismatch !== this.handshakeResult.addonVersion) {
            this.reportedMismatch = this.handshakeResult.addonVersion;
            this.emit('version_mismatch', {
              serverVersion: this.serverVersion,
              addonVersion: this.handshakeResult.addonVersion,
              projectPath: this.handshakeResult.projectPath,
            });
          }

          resolve();
        },
        reject,
        timeoutId,
      });

      this.ws!.send(JSON.stringify(request));
    });
  }

  private handleMessage(data: string): void {
    let parsed: unknown;
    let responseId: string | undefined;

    try {
      parsed = JSON.parse(data);
      if (typeof parsed === 'object' && parsed !== null && 'id' in parsed) {
        responseId = String((parsed as Record<string, unknown>).id);
      }
    } catch {
      this.emit('error', new Error(`Invalid JSON from Godot: ${data}`));
      return;
    }

    const validationResult = ResponseSchema.safeParse(parsed);
    if (!validationResult.success) {
      const pending = responseId ? this.pendingRequests.get(responseId) : undefined;
      if (pending) {
        this.pendingRequests.delete(responseId!);
        clearTimeout(pending.timeoutId);
        pending.reject(new GodotConnectionError(`Malformed response: ${validationResult.error.message}`));
      } else {
        this.emit('error', new Error(`Invalid response (no matching request): ${data}`));
      }
      return;
    }

    const response = validationResult.data;
    const pending = this.pendingRequests.get(response.id);
    if (!pending) {
      return;
    }

    this.pendingRequests.delete(response.id);
    clearTimeout(pending.timeoutId);

    if (isSuccessResponse(response)) {
      pending.resolve(response.result);
    } else if (isErrorResponse(response)) {
      pending.reject(new GodotCommandError(response.error.code, response.error.message));
    }
  }

  private startPingInterval(): void {
    this.stopPingInterval();
    this.pingInterval = setInterval(() => {
      if (this.isConnected) {
        this.ws!.ping();
        this.pongTimeout = setTimeout(() => {
          this.emit('error', new Error('Pong timeout - connection may be dead'));
          this.ws?.terminate();
        }, PONG_TIMEOUT_MS);

        // Send application-level heartbeat so Godot can track activity
        // and detect stale connections from its side too
        if (!this.heartbeatPending) {
          this.heartbeatPending = true;
          // Not sendCommand: a heartbeat must not count as activity, or an
          // idle period longer than the ping interval would never end.
          this.request('heartbeat', {}, QUICK_TIMEOUT_MS).catch(() => {
            // Heartbeat failures are expected during disconnect - ignore
          }).finally(() => {
            this.heartbeatPending = false;
          });
        }
      }
    }, PING_INTERVAL_MS);
  }

  private stopPingInterval(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    this.clearPongTimeout();
  }

  private clearPongTimeout(): void {
    if (this.pongTimeout) {
      clearTimeout(this.pongTimeout);
      this.pongTimeout = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimeout) {
      return;
    }

    const delay = RECONNECT_DELAYS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS.length - 1)];
    this.reconnectAttempt++;

    this.emit('reconnecting', { attempt: this.reconnectAttempt, delay });

    this.reconnectTimeout = setTimeout(async () => {
      this.reconnectTimeout = null;
      try {
        await this.connect();
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.warningRateLimited('reconnect-fail', 'Reconnection attempt failed', {
          attempt: this.reconnectAttempt,
          error: errorMessage,
        });
      }
    }, delay);
  }

  private cleanup(): void {
    this.stopPingInterval();
    this.clearIdleTimer();
    // On demand, what the last handshake said about the project stays useful
    // between connections; the next handshake replaces it.
    if (!this.onDemand) this.handshakeResult = null;

    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }

    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeoutId);
      pending.reject(new GodotConnectionError('Connection closed'));
    }
    this.pendingRequests.clear();
  }
}

let globalConnection: GodotConnection | null = null;

function parsePortEnv(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const port = parseInt(value, 10);
  if (Number.isNaN(port) || port < 1 || port > 65535) {
    logger.warning('Invalid GODOT_PORT, using default', { value, default: DEFAULT_PORT });
    return undefined;
  }
  return port;
}

function parseMsEnv(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  if (!/^\d+$/.test(value)) {
    logger.warning(`Invalid ${name}, using default`, { value, default: fallback });
    return fallback;
  }
  return Number(value);
}

export function getGodotConnection(): GodotConnection {
  if (!globalConnection) {
    const host = getTargetHost();
    const port = parsePortEnv(process.env.GODOT_PORT);
    globalConnection = new GodotConnection({
      host,
      port,
      idleReleaseMs: parseMsEnv('GODOT_MCP_IDLE_RELEASE_MS', DEFAULT_IDLE_RELEASE_MS),
      acquireTimeoutMs: parseMsEnv('GODOT_MCP_ACQUIRE_TIMEOUT_MS', DEFAULT_ACQUIRE_TIMEOUT_MS),
    });
  }
  return globalConnection;
}

export async function initializeConnection(): Promise<void> {
  const connection = getGodotConnection();
  const strategy = getConnectionStrategy(connection.port);

  // Log connection strategy at startup
  logger.info('Godot connection strategy', {
    environment: strategy.environment,
    targetHost: strategy.targetHost,
    wsUrl: strategy.wsUrl,
  });

  connection.on('connected', () => {
    logger.info('Connected to Godot');
  });

  connection.on('disconnected', () => {
    // On demand, a refused or rejected attempt surfaces in the tool result.
    if (!connection.onDemand) logger.warning('Disconnected from Godot');
  });

  connection.on('reconnecting', ({ attempt, delay }) => {
    logger.warningRateLimited('reconnect', 'Reconnecting to Godot', { attempt, delayMs: delay });
  });

  connection.on('error', (error) => {
    logger.error('Connection error', { error: error.message });
  });

  connection.on('version_mismatch', ({ serverVersion, addonVersion, projectPath }) => {
    console.error(`[godot-mcp] Version mismatch: server=${serverVersion}, addon=${addonVersion}`);
    console.error(`[godot-mcp] Update addon with: npx @satelliteoflove/godot-mcp --install-addon "${projectPath}"`);
    logger.notice('Version mismatch detected', {
      serverVersion,
      addonVersion,
      suggestion: 'Run: npx @satelliteoflove/godot-mcp --install-addon <project-path>',
    });
  });

  connection.on('handshake_failed', ({ error }) => {
    logger.error('Handshake failed', {
      error,
      advisory: 'The addon may be outdated or incompatible. Connection will continue but some features may not work.',
    });
  });

  // On demand, the first command connects. An agent that never touches Godot
  // then never takes the bridge from one that does.
  if (connection.onDemand) return;

  try {
    await connection.connect();
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.warning('Initial connection failed, will retry', { error: errorMessage });
  }
}
