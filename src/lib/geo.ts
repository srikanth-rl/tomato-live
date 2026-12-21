import { config } from '../config.js';

export interface Point {
  lat: number;
  lng: number;
}

const R = 6_371_000;
const rad = (d: number) => (d * Math.PI) / 180;
const ROAD_FACTOR = 1.35;
const PICKUP_SEC = 120;
const HANDOFF_SEC = 60;
const DISPATCH_SEC = 120;
const APPROACH_SEC = 300;

export function distanceM(a: Point, b: Point) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function bearing(a: Point, b: Point) {
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export const angleDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

export function randomPointNear(center: Point, radiusM: number): Point {
  const r = radiusM * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  return {
    lat: center.lat + (r * Math.cos(t)) / 111_320,
    lng: center.lng + (r * Math.sin(t)) / (111_320 * Math.cos(rad(center.lat))),
  };
}

export function travelSec(meters: number, speedMps?: number) {
  const base = config.cityKmph / 3.6;
  const mps = speedMps && speedMps > 1.5 ? Math.min(11, Math.max(2.8, (base + speedMps) / 2)) : base;
  return (meters * ROAD_FACTOR) / mps;
}

export interface EtaInput {
  status: string;
  pickup: Point;
  drop: Point;
  prepMinutes: number;
  acceptedAt?: Date | null;
  createdAt: Date;
  pickedUpAt?: Date | null;
  riderId?: string | null;
}

export interface RiderFix extends Point {
  ts: number;
  speed?: number;
}

export function estimateEta(o: EtaInput, rider?: RiderFix | null, now = Date.now()) {
  const leg = travelSec(distanceM(o.pickup, o.drop), rider?.speed);
  let sec: number;
  switch (o.status) {
    case 'PLACED':
    case 'ACCEPTED': {
      const since = (o.acceptedAt ?? o.createdAt).getTime();
      const prepLeft = Math.max(60, o.prepMinutes * 60 - (now - since) / 1000);
      sec = prepLeft + DISPATCH_SEC + APPROACH_SEC + leg;
      break;
    }
    case 'READY':
      sec = o.riderId && rider
        ? travelSec(distanceM(rider, o.pickup), rider.speed) + PICKUP_SEC + leg
        : DISPATCH_SEC + APPROACH_SEC + leg;
      break;
    case 'PICKED_UP':
      sec = rider
        ? travelSec(distanceM(rider, o.drop), rider.speed) + HANDOFF_SEC
        : Math.max(HANDOFF_SEC, leg - (now - (o.pickedUpAt?.getTime() ?? now)) / 1000);
      break;
    default:
      return null;
  }
  const seconds = Math.round(sec);
  return { seconds, at: new Date(now + seconds * 1000).toISOString() };
}

export function promisedAt(pickup: Point, drop: Point, prepMinutes: number, from = Date.now()) {
  const sec = prepMinutes * 60 + DISPATCH_SEC + APPROACH_SEC + travelSec(distanceM(pickup, drop)) + 300;
  return new Date(from + sec * 1000);
}
