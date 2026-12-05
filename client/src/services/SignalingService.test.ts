import { describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  class FakeHubConnection {
    state = 'Disconnected';
    connectionId: string;
    handlers = new Map<string, (...args: unknown[]) => void>();
    closeHandler: ((error?: Error) => void) | null = null;
    resolveStop: (() => void) | null = null;

    constructor(connectionId: string) {
      this.connectionId = connectionId;
    }

    on(name: string, handler: (...args: unknown[]) => void): void {
      this.handlers.set(name, handler);
    }

    onreconnecting(): void {}
    onreconnected(): void {}

    onclose(handler: (error?: Error) => void): void {
      this.closeHandler = handler;
    }

    async start(): Promise<void> {
      this.state = 'Connected';
    }

    stop(): Promise<void> {
      return new Promise((resolve) => {
        this.resolveStop = () => {
          this.state = 'Disconnected';
          this.closeHandler?.();
          resolve();
        };
      });
    }

    invoke = vi.fn();

    emit(name: string, ...args: unknown[]): void {
      this.handlers.get(name)?.(...args);
    }

    finishStop(): void {
      this.resolveStop?.();
    }
  }

  const connections: FakeHubConnection[] = [];
  const urls: string[] = [];

  class FakeHubConnectionBuilder {
    withUrl(url: string): this { urls.push(url); return this; }
    withAutomaticReconnect(): this { return this; }
    withStatefulReconnect(): this { return this; }
    withServerTimeout(): this { return this; }
    withKeepAliveInterval(): this { return this; }
    configureLogging(): this { return this; }

    build(): FakeHubConnection {
      const connection = new FakeHubConnection(`connection-${connections.length + 1}`);
      connections.push(connection);
      return connection;
    }
  }

  return { connections, urls, FakeHubConnectionBuilder };
});

vi.mock('@microsoft/signalr', () => ({
  HubConnectionBuilder: harness.FakeHubConnectionBuilder,
  HubConnectionState: { Connected: 'Connected' },
  LogLevel: { Information: 2 },
}));

import { SignalingService } from './SignalingService';

describe('SignalingService connection ownership', () => {
  it('ignores close and room events from a detached connection', async () => {
    const service = new SignalingService();
    const onClosed = vi.fn();
    const onPeerJoined = vi.fn();
    const onSessionLocked = vi.fn();
    service.on('onClosed', onClosed);
    service.on('onPeerJoined', onPeerJoined);
    service.on('onSessionLocked', onSessionLocked);

    await service.connect();
    const oldConnection = harness.connections[harness.connections.length - 1];
    const stopping = service.disconnect();
    await service.connect();
    const currentConnection = harness.connections[harness.connections.length - 1];

    oldConnection.emit('OnPeerJoined', 'stale-peer');
    oldConnection.emit('OnSessionLocked');
    oldConnection.finishStop();
    await stopping;
    currentConnection.emit('OnPeerJoined', 'current-peer');
    currentConnection.emit('OnSessionLocked');

    expect(onClosed).not.toHaveBeenCalled();
    expect(onPeerJoined).toHaveBeenCalledTimes(1);
    expect(onPeerJoined).toHaveBeenCalledWith('current-peer');
    expect(onSessionLocked).toHaveBeenCalledOnce();
    expect(currentConnection.handlers.has('OnInviteRotated')).toBe(false);
    expect(service.getLocalConnectionId()).toBe('connection-2');
  });
  it('does not report a successful kick without a valid caller-only replacement token', async () => {
    const service = new SignalingService();
    await service.connect();
    const c = harness.connections[harness.connections.length - 1];
    c.invoke.mockResolvedValueOnce({ success: true });
    await expect(service.kickPeer('guest')).rejects.toThrow('did not confirm');
    c.invoke.mockResolvedValueOnce({ success: true, admission: 'x'.repeat(22) });
    await expect(service.kickPeer('guest')).resolves.toBe('x'.repeat(22));
  });

  it('negotiates invite admission and refuses an absent, old, or incomplete acknowledgement', async () => {
    const service = new SignalingService();
    for (const result of [{ success: true }, { success: true, protocolVersion: 2 }, { success: true, protocolVersion: 3 }]) {
      await service.connect();
      const connection = harness.connections[harness.connections.length - 1];
      connection.invoke.mockResolvedValueOnce(result);
      const stop = vi.spyOn(connection, 'stop').mockResolvedValue();
      await expect(service.joinSession('id', 'secret')).rejects.toThrow(/v3/);
      expect(stop).toHaveBeenCalledOnce();
      expect(service.getLocalConnectionId()).toBeNull();
    }
    await service.connect();
    const connection = harness.connections[harness.connections.length - 1];
    expect(harness.urls[harness.urls.length - 1]).toBe('/hubs/v3/signaling');
    expect(connection.handlers.has('OnPublicKey')).toBe(false);
    expect(connection.handlers.has('OnSignature')).toBe(false);
    const admission = { success: true, protocolVersion: 3, existingPeers: [], isHost: true, isInitiator: true,
      hostConnectionId: 'host', isHostOnlySending: false, isLocked: false, maxPeers: 2, absoluteExpiresAt: new Date().toISOString() };
    connection.invoke.mockResolvedValueOnce(admission);
    await expect(service.joinSession('id', 'secret')).resolves.toEqual(admission);
    expect(connection.invoke).toHaveBeenCalledWith('JoinSession', 'id', 'secret', 3);
  });
});
