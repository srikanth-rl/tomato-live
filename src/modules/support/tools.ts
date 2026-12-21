import type { Principal } from '../../auth.js';
import { query } from '../../db.js';
import { loadOrder, viewOrder, type OrderRow } from '../orders/service.js';
import { analyze } from './delays.js';

export const STATUS_MEANING: Record<string, string> = {
  PLACED: 'placed and waiting for the restaurant to accept it',
  ACCEPTED: 'accepted and being prepared by the restaurant',
  READY: 'packed at the restaurant',
  PICKED_UP: 'picked up and on its way',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  ok: boolean;
}

const mins = (s: number | null) => (s == null ? null : Math.max(1, Math.round(s / 60)));

export function createTools(principal: Principal) {
  const seen = new Map<string, OrderRow>();
  const calls: ToolCall[] = [];

  const order = async (id: unknown) => {
    if (typeof id !== 'string') throw new Error('order_id is required');
    const o = await loadOrder(id, principal).catch(() => {
      throw new Error(`No order ${id} found for this account`);
    });
    seen.set(o.id, o);
    return o;
  };

  const handlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {
    async get_order({ order_id }) {
      const o = await order(order_id);
      const view = await viewOrder(o);
      const { rows: events } = await query(
        'SELECT type, created_at FROM order_events WHERE order_id = $1 ORDER BY id DESC LIMIT 8',
        [o.id],
      );
      const { rows: [restaurant] } = await query('SELECT name FROM users WHERE id = $1', [o.restaurant_id]);
      return {
        order_id: o.id,
        status: o.status,
        status_meaning: STATUS_MEANING[o.status],
        payment_status: o.payment_status,
        restaurant: restaurant?.name ?? null,
        items: o.items.map((i) => `${i.quantity} x ${i.name}`),
        total: o.total,
        rider_assigned: Boolean(o.rider_id),
        eta_minutes: mins(view.eta_seconds),
        eta_at: view.eta_at,
        promised_at: o.promised_at,
        placed_at: o.created_at,
        cancel_reason: o.cancel_reason,
        recent_events: events.reverse().map((e) => ({ type: e.type, at: e.created_at })),
      };
    },
    async get_live_location({ order_id }) {
      const o = await order(order_id);
      const view = await viewOrder(o);
      return {
        order_id: o.id,
        status: o.status,
        rider_assigned: Boolean(o.rider_id),
        rider_location: view.rider_location,
        eta_minutes: mins(view.eta_seconds),
        eta_at: view.eta_at,
      };
    },
    async explain_delay({ order_id }) {
      const o = await order(order_id);
      const [report] = await analyze([o]);
      return report;
    },
    async list_recent_orders() {
      const col = principal.role === 'admin' ? null : principal.role === 'restaurant' ? 'restaurant_id' : principal.role === 'rider' ? 'rider_id' : 'customer_id';
      const { rows } = await query<OrderRow>(
        `SELECT * FROM orders ${col ? `WHERE ${col} = $1` : ''} ORDER BY created_at DESC LIMIT 5`,
        col ? [principal.sub] : [],
      );
      rows.forEach((o) => seen.set(o.id, o));
      return rows.map((o) => ({ order_id: o.id, status: o.status, placed_at: o.created_at, total: o.total }));
    },
  };

  async function run(name: string, input: Record<string, unknown>) {
    const fn = handlers[name];
    if (!fn) throw new Error(`Unknown tool ${name}`);
    try {
      const out = await fn(input ?? {});
      calls.push({ name, input, ok: true });
      return out;
    } catch (err) {
      calls.push({ name, input, ok: false });
      throw err;
    }
  }

  return { run, calls, seen };
}

export const TOOL_SPECS = [
  {
    name: 'get_order',
    description: 'Fetch the real status, payment state, ETA, promised time and recent timeline of one order. Call this before stating any status.',
    input_schema: {
      type: 'object' as const,
      properties: { order_id: { type: 'string', description: 'Order UUID' } },
      required: ['order_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_live_location',
    description: "Fetch the assigned rider's latest location and the live ETA for an order.",
    input_schema: {
      type: 'object' as const,
      properties: { order_id: { type: 'string', description: 'Order UUID' } },
      required: ['order_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'explain_delay',
    description: 'Classify why an order is late or at risk, using its timeline, dispatch attempts and rider signal. Use for "why is it late" questions.',
    input_schema: {
      type: 'object' as const,
      properties: { order_id: { type: 'string', description: 'Order UUID' } },
      required: ['order_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_recent_orders',
    description: "List the caller's five most recent orders with their real statuses. Use when no order id was given.",
    input_schema: { type: 'object' as const, properties: {}, required: [], additionalProperties: false },
  },
];
