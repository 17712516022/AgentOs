import type { IncomingMessage, Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import type { Workbench } from './core.js';

const Subscribe = z.object({
  op: z.literal('subscribe'),
  after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  projects: z.array(z.string().uuid()).max(100).default([]),
}).strict();
const maxPendingBytes = 256 * 1024;

export function realtime(server: Server, workbench: Workbench, authorize: (request: IncomingMessage) => boolean) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 8192, perMessageDeflate: false });
  const peers = new Map<WebSocket, { cursor: number; projects: string[]; alive: boolean; subscribed: boolean }>();
  let lastPing = Date.now();
  function send(socket: WebSocket, data: unknown) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    const frame = JSON.stringify(data);
    if (socket.bufferedAmount + Buffer.byteLength(frame) > maxPendingBytes) {
      socket.terminate();
      return false;
    }
    socket.send(frame);
    return true;
  }
  function replay(socket: WebSocket, peer: { cursor: number; projects: string[] }, bounds: ReturnType<Workbench['eventBounds']>) {
    if (peer.cursor === bounds.latest) return;
    const page = workbench.events(peer.cursor, 100, peer.projects, bounds);
    if (page.resyncRequired) {
      send(socket, { type: 'resync_required', cursor: page.latest });
      socket.close(1008, 'resync required');
      return;
    }
    if ((page.events.length || page.cursor !== peer.cursor) &&
        send(socket, { type: 'events', events: page.events, cursor: page.cursor })) {
      peer.cursor = page.cursor;
    }
  }
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/api/v1/ws' || !authorize(request) || peers.size >= 40) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      const peer = { cursor: 0, projects: [] as string[], alive: true, subscribed: false };
      peers.set(ws, peer);
      ws.on('pong', () => { peer.alive = true; });
      ws.on('error', () => ws.terminate());
      ws.on('close', () => peers.delete(ws));
      ws.on('message', (data, binary) => {
        if (peer.subscribed || binary) return ws.close(1008, 'invalid subscribe');
        try {
          const subscription = Subscribe.parse(JSON.parse(data.toString()));
          const bounds = workbench.eventBounds();
          const snapshot = bounds.latest;
          // The client can fetch /overview with the same watermark. An explicit cursor replays the gap.
          peer.cursor = subscription.after ?? snapshot;
          peer.projects = subscription.projects;
          peer.subscribed = true;
          if (send(ws, { type: 'snapshot', cursor: snapshot })) replay(ws, peer, bounds);
        } catch { ws.close(1008, 'invalid subscribe'); }
      });
    });
  });
  const timer = setInterval(() => {
    const now = Date.now();
    const heartbeat = now - lastPing >= 20_000;
    if (heartbeat) lastPing = now;
    let bounds: ReturnType<Workbench['eventBounds']> | undefined;
    for (const [socket, peer] of peers) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (heartbeat && (!peer.alive || !peer.subscribed)) { socket.terminate(); continue; }
      if (heartbeat) { peer.alive = false; socket.ping(); }
      if (peer.subscribed) {
        try { replay(socket, peer, bounds ??= workbench.eventBounds()); } catch { socket.close(1011, 'event stream unavailable'); }
      }
    }
  }, 250);
  timer.unref();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    for (const socket of peers.keys()) socket.terminate();
    sockets.close();
  };
  server.once('close', close);
  return close;
}
