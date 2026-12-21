import { migrate, pool } from './db.js';
import { redis, subscriber } from './redis.js';

await migrate();
console.log('migrations applied');
await pool.end();
redis.disconnect();
subscriber.disconnect();
