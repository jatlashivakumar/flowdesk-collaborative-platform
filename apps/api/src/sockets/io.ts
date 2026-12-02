import { Server } from 'socket.io';
import { z } from 'zod';
import { TaskStatus, hasPermission, WorkspaceRole } from '@flowdesk/shared-types';
import { serializeTask } from '../utils/helpers';
import type { ServerToClientEvents, ClientToServerEvents } from '@flowdesk/shared-types';
import { verifyAccessToken } from '../utils/tokens';
import { prisma } from '../config/db';
import { logger } from '../config/logger';

type SocketServer = Server<ClientToServerEvents, ServerToClientEvents>;
const moveSchema = z.object({ taskId: z.string(), toStatus: TaskStatus, toIndex: z.number().int().nonnegative() });
const typingSchema = z.object({ taskId: z.string() });

const typingUsers = new Map<string, Map<string, ReturnType<typeof setTimeout>>>();

export function initSocket(io: SocketServer) {
  // Auth middleware
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('Authentication required'));
    try {
      const payload = verifyAccessToken(token);
      socket.data.userId = payload.userId;
      next();
    } catch {
      next(new Error('Invalid token'));
    }
  });

  io.on('connection', (socket) => {
    const userId: string = socket.data.userId;
    socket.join(`user:${userId}`);
    logger.info(`[Socket] Connected: ${socket.id} (user: ${userId})`);

    const pendingJoins = new Map<string, symbol>();
    socket.on('room:join', async (workspaceId: string) => {
      if (typeof workspaceId !== 'string' || workspaceId.startsWith('user:')) return;
      const request = Symbol();
      pendingJoins.set(workspaceId, request);
      try {
        // Verify membership before joining room
        const member = await prisma.workspaceMember.findUnique({
          where: { workspaceId_userId: { workspaceId, userId } },
        });
        if (!socket.connected || pendingJoins.get(workspaceId) !== request) return;
        if (member) {
          socket.join(workspaceId);
          logger.debug(`[Socket] ${userId} joined room ${workspaceId}`);
        } else {
          socket.emit('error', { message: 'Not a member of this workspace' });
        }
      } catch (error) {
        reportError(error);
      } finally {
        if (pendingJoins.get(workspaceId) === request) pendingJoins.delete(workspaceId);
      }
    });

    socket.on('room:leave', (workspaceId: string) => {
      if (typeof workspaceId !== 'string' || workspaceId.startsWith('user:')) return;
      pendingJoins.delete(workspaceId);
      socket.leave(workspaceId);
    });

    socket.on('task:move', async (payload) => {
      const parsed = moveSchema.safeParse(payload);
      if (!parsed.success) return;
      const { taskId, toStatus, toIndex } = parsed.data;
      try {
        const membership = await taskMembership(taskId, userId);
        if (!membership || !hasPermission(WorkspaceRole.parse(membership.role.toLowerCase()), 'task:update')) {
          socket.emit('error', { message: 'Task move is forbidden' });
          return;
        }

        const updated = await prisma.task.update({
          where: { id: taskId },
          data: {
            status: toStatus.toUpperCase() as any,
            position: toIndex,
            version: { increment: 1 },
          },
          include: {
            assignee: true,
            reporter: true,
            _count: { select: { comments: true } },
          },
        });

        io.to(membership.workspaceId).emit('task:updated', serializeTask(updated));
      } catch (error) { reportError(error); }
    });

    socket.on('typing:start', async (payload) => {
      const parsed = typingSchema.safeParse(payload);
      if (!parsed.success) return;
      const { taskId } = parsed.data;
      try {
        const membership = await taskMembership(taskId, userId);
        if (!membership) return;
        if (!typingUsers.has(taskId)) typingUsers.set(taskId, new Map());
        const taskMap = typingUsers.get(taskId)!;

        if (taskMap.has(userId)) clearTimeout(taskMap.get(userId)!);
        const timer = setTimeout(() => {
          taskMap.delete(userId);
          void broadcastTyping(io, taskId, membership.workspaceId).catch(reportError);
        }, 3000);
        taskMap.set(userId, timer);
        void broadcastTyping(io, taskId, membership.workspaceId).catch(reportError);
      } catch (error) { reportError(error); }
    });

    socket.on('typing:stop', async (payload) => {
      const parsed = typingSchema.safeParse(payload);
      if (!parsed.success) return;
      const { taskId } = parsed.data;
      try {
        const membership = await taskMembership(taskId, userId);
        if (!membership) return;
        const taskMap = typingUsers.get(taskId);
        if (taskMap) {
          clearTimeout(taskMap.get(userId)!);
          taskMap.delete(userId);
          void broadcastTyping(io, taskId, membership.workspaceId).catch(reportError);
        }
      } catch (error) { reportError(error); }
    });

    socket.on('disconnect', () => {
      logger.info(`[Socket] Disconnected: ${socket.id}`);
    });
  });
}

function reportError(error: unknown) {
  logger.error('[Socket] Event failed', { error });
}

async function taskMembership(taskId: string, userId: string) {
  const task = await prisma.task.findUnique({ where: { id: taskId }, select: { workspaceId: true } });
  if (!task) return null;
  return prisma.workspaceMember.findUnique({
    where: { workspaceId_userId: { workspaceId: task.workspaceId, userId } },
    select: { workspaceId: true, role: true },
  });
}

async function broadcastTyping(io: SocketServer, taskId: string, workspaceId: string) {
  const taskMap = typingUsers.get(taskId);
  if (!taskMap) return;
  const userIds = Array.from(taskMap.keys());
  if (!userIds.length) {
    typingUsers.delete(taskId);
    io.to(workspaceId).emit('typing:update', { taskId, users: [] });
    return;
  }
  const users = await prisma.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, name: true, username: true },
  });
  if (typingUsers.get(taskId) === taskMap && userIds.length === taskMap.size && userIds.every((id) => taskMap.has(id))) {
    io.to(workspaceId).emit('typing:update', { taskId, users });
  }
}
