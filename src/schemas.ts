import { Type } from '@fastify/type-provider-typebox';

export const LatLng = Type.Object(
  { lat: Type.Number({ minimum: -90, maximum: 90 }), lng: Type.Number({ minimum: -180, maximum: 180 }) },
  { additionalProperties: false },
);

export const Uuid = Type.String({ format: 'uuid' });
export const IdParams = Type.Object({ id: Uuid });

export const ErrorBody = Type.Object(
  {
    error: Type.Object({
      code: Type.String(),
      message: Type.String(),
      details: Type.Optional(Type.Unknown()),
    }),
  },
);

export const OrderBody = Type.Object(
  {
    id: Uuid,
    status: Type.String({ enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }),
    total: Type.Number(),
    subtotal: Type.Number(),
    delivery_fee: Type.Number(),
    payment_status: Type.String({ enum: ['PENDING', 'PAID', 'FAILED'] }),
    customer_id: Uuid,
    restaurant_id: Uuid,
    rider_id: Type.Union([Uuid, Type.Null()]),
    eta_seconds: Type.Union([Type.Integer(), Type.Null()]),
    eta_at: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: true },
);

export const errorResponses = {
  '2xx': Type.Unknown(),
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  409: ErrorBody,
  429: ErrorBody,
};

export const bearer = [{ bearerAuth: [] }];
