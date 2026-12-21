import Anthropic from '@anthropic-ai/sdk';
import type { FastifyBaseLogger } from 'fastify';
import type { Principal } from '../../auth.js';
import { config } from '../../config.js';
import type { OrderRow } from '../orders/service.js';
import type { DelayReport } from './delays.js';
import { createTools, STATUS_MEANING, TOOL_SPECS } from './tools.js';

type Intent = 'where' | 'why_late' | 'other';

export interface SupportAnswer {
  answer: string;
  intent: Intent;
  order_id: string | null;
  status: string | null;
  source: 'claude' | 'rules';
  tool_calls: { name: string; input: Record<string, unknown>; ok: boolean }[];
}

const SYSTEM = `You are the support assistant for Tomato, a food delivery app.
Answer only from data returned by your tools. Before you mention an order's status, ETA, rider or delay reason, call get_order (or list_recent_orders when no order id was given) and use exactly what it returns.
For "why is it late" questions, call explain_delay and explain its reasons in plain words. For "where is my order", use get_live_location when a rider is assigned.
Never guess or invent a status, time, location or reason. If a tool fails or returns nothing, say you could not find that information.
Reply in at most three short sentences, in a friendly tone, with no internal codes, ids or JSON.`;

const STATUS_CLAIMS: [RegExp, string][] = [
  [/\b(has been|was|been|is|got) delivered\b/i, 'DELIVERED'],
  [/\b(has been|was|been|is) cancell?ed\b/i, 'CANCELLED'],
  [/\b(on (its|the) way|picked up|out for delivery)\b/i, 'PICKED_UP'],
];

let client: Anthropic | undefined;

export function detectIntent(q: string): Intent {
  if (/\b(late|delay|delayed|slow|taking (so )?long|why|still not|hasn'?t)\b/i.test(q)) return 'why_late';
  if (/\b(where|track|status|eta|when|arrive|how long|rider|location)\b/i.test(q)) return 'where';
  return 'other';
}

function contradicts(answer: string, status: string) {
  return STATUS_CLAIMS.some(([re, claimed]) => re.test(answer) && claimed !== status && !(claimed === 'PICKED_UP' && status === 'DELIVERED'));
}

async function pickOrder(tools: ReturnType<typeof createTools>, orderId?: string) {
  if (orderId) {
    await tools.run('get_order', { order_id: orderId });
    return tools.seen.get(orderId) ?? null;
  }
  const recent = (await tools.run('list_recent_orders', {})) as { order_id: string; status: string }[];
  const target = recent.find((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED') ?? recent[0];
  if (!target) return null;
  await tools.run('get_order', { order_id: target.order_id });
  return tools.seen.get(target.order_id) ?? null;
}

const REASON_TEXT: Record<string, string> = {
  PAYMENT_PENDING: 'we are still waiting for your payment to be confirmed',
  RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant took longer than usual to accept the order',
  KITCHEN_DELAY: 'the kitchen is taking longer than its usual preparation time',
  NO_RIDER_AVAILABLE: 'it took a while to find a free rider near the restaurant',
  RIDERS_DECLINING: 'a few nearby riders could not take the order, so we offered it to others',
  RIDER_SLOW_TO_PICKUP: 'the rider is taking longer than expected to reach the restaurant',
  SLOW_DELIVERY: 'the delivery leg is slower than usual, likely traffic',
  RIDER_SIGNAL_LOST: "we have temporarily lost the rider's location signal",
  HIGH_DEMAND: 'demand is very high right now and riders are busy',
};

async function rulesAnswer(tools: ReturnType<typeof createTools>, intent: Intent, orderId?: string): Promise<string> {
  const o: OrderRow | null = await pickOrder(tools, orderId).catch(() => null);
  if (!o) return orderId ? "I couldn't find that order on your account." : "I couldn't find any orders on your account.";

  const info = (await tools.run('get_live_location', { order_id: o.id })) as { eta_minutes: number | null };
  const eta = info.eta_minutes != null && !['DELIVERED', 'CANCELLED'].includes(o.status) ? ` Estimated arrival in about ${info.eta_minutes} min.` : '';
  const base = `Your order is ${STATUS_MEANING[o.status]}.`;

  if (o.status === 'CANCELLED') return `${base}${o.cancel_reason ? ` Reason: ${o.cancel_reason}.` : ''}`;
  if (o.status === 'DELIVERED') return `${base} It arrived at ${new Date(o.delivered_at!).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' })}.`;
  if (intent !== 'why_late') {
    const rider = o.rider_id ? (o.status === 'PICKED_UP' ? ' Your rider is heading to you.' : ' A rider is assigned and heading to the restaurant.') : '';
    return `${base}${rider}${eta}`;
  }
  const report = (await tools.run('explain_delay', { order_id: o.id })) as DelayReport;
  const reasons = report.reasons.map((r) => REASON_TEXT[r.code]).filter(Boolean);
  if (!report.late && !report.at_risk) return `${base} It is on schedule right now.${eta}`;
  const why = reasons.length ? ` It's running late because ${reasons.slice(0, 2).join(', and ')}.` : " It's running a little behind schedule.";
  return `${base}${why}${eta}`;
}

async function claudeAnswer(tools: ReturnType<typeof createTools>, question: string, orderId?: string) {
  client ??= new Anthropic();
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    { role: 'user', content: `${orderId ? `Order id: ${orderId}\n` : ''}Customer question: ${question}` },
  ];
  for (let turn = 0; turn < 6; turn++) {
    const res = await client.beta.messages.create({
      model: config.anthropicModel,
      max_tokens: 2048,
      system: SYSTEM,
      tools: TOOL_SPECS.map((t) => ({ ...t, strict: true })),
      messages,
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    if (res.stop_reason === 'refusal') return null;
    const uses = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    if (res.stop_reason !== 'tool_use' || !uses.length) {
      return res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(' ').trim() || null;
    }
    messages.push({ role: 'assistant', content: res.content });
    const results = await Promise.all(
      uses.map(async (u): Promise<Anthropic.Beta.BetaToolResultBlockParam> => {
        try {
          const out = await tools.run(u.name, u.input as Record<string, unknown>);
          return { type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out) };
        } catch (err) {
          return { type: 'tool_result', tool_use_id: u.id, content: (err as Error).message, is_error: true };
        }
      }),
    );
    messages.push({ role: 'user', content: results });
  }
  return null;
}

export async function answerQuestion(principal: Principal, question: string, orderId: string | undefined, log: FastifyBaseLogger): Promise<SupportAnswer> {
  const intent = detectIntent(question);

  if (config.aiEnabled) {
    const tools = createTools(principal);
    try {
      const text = await claudeAnswer(tools, question, orderId);
      const grounded = tools.calls.some((c) => c.ok && (c.name === 'get_order' || c.name === 'list_recent_orders'));
      const focus = orderId ? tools.seen.get(orderId) : [...tools.seen.values()][0];
      if (text && grounded && !(focus && contradicts(text, focus.status))) {
        return { answer: text, intent, order_id: focus?.id ?? null, status: focus?.status ?? null, source: 'claude', tool_calls: tools.calls };
      }
      log.warn({ grounded }, 'support answer failed grounding checks, using rules');
    } catch (err) {
      log.error({ err }, 'claude support call failed, using rules');
    }
  }

  const tools = createTools(principal);
  const answer = await rulesAnswer(tools, intent, orderId);
  const focus = orderId ? tools.seen.get(orderId) : [...tools.seen.values()].find((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED') ?? [...tools.seen.values()][0];
  return { answer, intent, order_id: focus?.id ?? null, status: focus?.status ?? null, source: 'rules', tool_calls: tools.calls };
}
