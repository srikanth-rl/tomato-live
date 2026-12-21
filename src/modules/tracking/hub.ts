import { subscriber } from '../../redis.js';

type Listener = (message: string) => void;

const channels = new Map<string, Set<Listener>>();

subscriber.on('message', (channel: string, message: string) => {
  channels.get(channel)?.forEach((fn) => fn(message));
});

export async function listen(channel: string, fn: Listener) {
  let set = channels.get(channel);
  if (!set) {
    set = new Set();
    channels.set(channel, set);
    await subscriber.subscribe(channel);
  }
  set.add(fn);
  return async () => {
    set.delete(fn);
    if (!set.size && channels.get(channel) === set) {
      channels.delete(channel);
      await subscriber.unsubscribe(channel).catch(() => {});
    }
  };
}

export const listenerCount = () => [...channels.values()].reduce((n, s) => n + s.size, 0);
