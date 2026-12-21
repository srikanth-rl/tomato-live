import { Worker } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';
import { config } from '../../config.js';
import { connectionOptions, keys, redis } from '../../redis.js';
import { sweepOffline } from '../riders/locations.js';
import { DISPATCH_QUEUE } from './queue.js';
import { dispatchOrder, expireOffers, refreshSurge, requeueStranded } from './service.js';

export class NoRiderYet extends Error {}

function every(ms: number, log: FastifyBaseLogger, name: string, fn: () => Promise<unknown>) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await fn();
    } catch (err) {
      log.error({ err }, `${name} tick failed`);
    } finally {
      running = false;
    }
  }, ms);
  timer.unref();
  return () => clearInterval(timer);
}

async function markOffline() {
  const stale = await sweepOffline();
  if (!stale.length) return;
  const pipe = redis.pipeline();
  for (const id of stale) pipe.hkeys(keys.riderJobs(id));
  const res = (await pipe.exec()) ?? [];
  const notify = redis.pipeline();
  res.forEach(([, orderIds], i) => {
    for (const orderId of orderIds as string[]) {
      notify.publish(
        keys.orderChannel(orderId),
        JSON.stringify({ type: 'rider_offline', order_id: orderId, rider_id: stale[i], at: new Date().toISOString() }),
      );
    }
  });
  await notify.exec();
}

export function startDispatch(log: FastifyBaseLogger) {
  const worker = new Worker(
    DISPATCH_QUEUE,
    async (job) => {
      const outcome = await dispatchOrder(job.data.orderId);
      if (outcome === 'no_rider') throw new NoRiderYet(`no free rider near order ${job.data.orderId}`);
      return outcome;
    },
    { connection: connectionOptions(), concurrency: config.dispatch.concurrency },
  );
  worker.on('failed', (job, err) => {
    if (!(err instanceof NoRiderYet)) log.error({ err, orderId: job?.data?.orderId }, 'dispatch job failed');
  });
  worker.on('error', (err) => log.error({ err }, 'dispatch worker error'));

  const stops = [
    every(1000, log, 'offer-expiry', expireOffers),
    every(5000, log, 'rider-offline', markOffline),
    every(5000, log, 'surge', refreshSurge),
    every(10_000, log, 'stranded-orders', requeueStranded),
  ];

  return async () => {
    stops.forEach((stop) => stop());
    await worker.close();
  };
}
