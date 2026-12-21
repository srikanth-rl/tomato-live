import { Queue } from 'bullmq';
import { config } from '../../config.js';
import { connectionOptions } from '../../redis.js';

export const DISPATCH_QUEUE = 'dispatch';

let queue: Queue | undefined;

export function dispatchQueue() {
  queue ??= new Queue(DISPATCH_QUEUE, { connection: connectionOptions() });
  return queue;
}

export async function enqueueDispatch(orderId: string, delay = 0) {
  await dispatchQueue().add(
    'dispatch',
    { orderId },
    {
      delay,
      deduplication: { id: orderId },
      attempts: 15,
      backoff: { type: 'fixed', delay: config.dispatch.retryMs },
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
}
