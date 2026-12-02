import { io, Socket } from 'socket.io-client';
import type { ClientToServerEvents, ServerToClientEvents } from '@flowdesk/shared-types';

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;
let socket: TypedSocket | null = null;

export function connectSocket(token: string): TypedSocket {
  if (socket) {
    const previousToken = typeof socket.auth === 'object' ? socket.auth.token : undefined;
    socket.auth = { token };
    if (!socket.active || (previousToken !== token && !socket.connected)) socket.disconnect().connect();
    return socket;
  }
  socket = io(window.location.origin, {
    auth: { token },
    transports: ['websocket'],
    reconnection: true,
    reconnectionDelay: 1000,
  }) as TypedSocket;
  socket.on('connect', () => console.log('[Socket] Connected', socket!.id));
  socket.on('disconnect', (r) => console.log('[Socket] Disconnected', r));
  return socket;
}

export function disconnectSocket() {
  socket?.disconnect();
  socket = null;
}
