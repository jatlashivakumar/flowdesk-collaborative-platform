import { randomUUID } from 'node:crypto';
import { Queue, Worker, Job } from 'bullmq';
import type { Server } from 'socket.io';
import type { ClientToServerEvents, ServerToClientEvents } from '@flowdesk/shared-types';
import { redisForBull } from '../config/redis';
import { prisma } from '../config/db';
import { emailService } from './email.service';
import { logger } from '../config/logger';
import { env } from '../config/env';

// ─── Job types ───────────────────────────────────────────────────────────────

export interface NotificationJob {
  type: 'task_assigned' | 'task_commented' | 'task_due' | 'member_invited' | 'mention';
  userId: string;
  workspaceId: string;
  message: string;
  resourceId?: string;
  projectId?: string;
  emailTo?: string;
  emailPayload?: Record<string, string>;
}

// ─── Queues ──────────────────────────────────────────────────────────────────

export const notificationQueue = new Queue<NotificationJob>('notifications', {
  connection: { url: env.REDIS_URL, maxRetriesPerRequest: 1, enableOfflineQueue: false },
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: 100,
    removeOnFail: 50,
  },
});

notificationQueue.on('error', (error) => logger.error('[Queue] Producer error', { error }));

// ─── Worker ──────────────────────────────────────────────────────────────────

let notificationWorker: Worker | null = null;

export function startWorkers(io: Server<ClientToServerEvents, ServerToClientEvents>) {
  notificationWorker = new Worker<NotificationJob>(
    'notifications',
    async (job: Job<NotificationJob>) => {
      const { type, userId, workspaceId, message, resourceId, projectId, emailTo, emailPayload } = job.data;

      // 1. Persist to DB
      const id = `notification-${job.id}`;
      const notification = await prisma.notification.upsert({
        where: { id },
        update: {},
        create: {
          id,
          userId,
          workspaceId,
          type: type.toUpperCase() as any,
          message,
          resourceId: resourceId ?? null,
        },
      });

      // 2. Emit via Socket.IO to personal room
      io.to(`user:${userId}`).emit('notification:new', {
        id: notification.id,
        type,
        message,
        read: false,
        resourceId: resourceId ?? null,
        createdAt: notification.createdAt.toISOString(),
      });

      // 3. Send email
      if (emailTo && emailPayload) {
        if (type === 'task_assigned') {
          await emailService.sendTaskAssigned(
            emailTo,
            emailPayload.assigneeName,
            emailPayload.taskTitle,
            projectId ? new URL(`/w/${workspaceId}/projects/${projectId}`, env.CLIENT_URL).href : env.CLIENT_URL
          );
        } else if (type === 'member_invited') {
          await emailService.sendInvite(
            emailTo,
            emailPayload.workspaceName,
            emailPayload.inviterName,
            `${env.CLIENT_URL}`
          );
        }
      }

      logger.info(`[Queue] Notification processed: ${type} for user ${userId}`);
    },
    { connection: redisForBull, concurrency: 5 }
  );

  notificationWorker.on('failed', (job, err) => {
    logger.error(`[Queue] Job ${job?.id} failed:`, err);
  });
  notificationWorker.on('error', (error) => logger.error('[Queue] Worker error', { error }));

  logger.info('✅ BullMQ workers started');
}

export async function enqueueNotification(data: NotificationJob) {
  try {
    await notificationQueue.add('notify', data, { priority: 1, jobId: randomUUID() });
  } catch (error) {
    logger.error('[Queue] Could not enqueue notification', { error, type: data.type, userId: data.userId });
  }
}

export async function stopWorkers() {
  await notificationWorker?.close();
  await notificationQueue.close();
  await redisForBull.quit();
}
