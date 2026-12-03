/**
 * The owner's phone as a device account, and the phone answering what it is
 * asked. The owner connects the install they carry with
 * `POST /v1/location/devices` or `POST /v1/calendar/devices` and names it;
 * only that install answers a permission bound to it. A read or new event the
 * owner allowed stores an ask for that install, which the app lists with
 * `GET /v1/location/asks` or `GET /v1/calendar/asks` and answers with
 * `POST …/asks/{id}`. The answer is encrypted as it arrives, to a key only the
 * assistant that asked holds (D19). Phone app sessions only, and every call
 * names the app's install (`x-envoy-install`, the header the Embassys apps
 * send; docs/compatibility.md).
 */
import type { Id } from '@embassys/storage';
import { deviceOf, type KindId } from '@embassys/connector-sdk';
import type { Context } from 'hono';
import * as z from 'zod';
import { ApiError, apiError } from '../api.ts';
import {
  AnswerInvalid,
  checkedCreated,
  checkedRecords,
  DECLINED,
  REFUSALS,
} from '../calendar-answers.ts';
import {
  connectionOut,
  deviceName,
  installId,
  nameInvalid,
  productViews,
} from '../connections-api.ts';
import { parseBody, parseValue, uuidOf } from '../errors.ts';
import { phoneSession } from '../clients.ts';
import { personOf } from '../people.ts';
import { userBrief } from '../permission-api.ts';
import { userOf, type Env } from '../principal.ts';
import type { RouteModule } from '../services.ts';

/** The oldest position a phone may report for an ask. */
const MAX_FIX_AGE_MS = 5 * 60 * 1000;
/** How far ahead of the server's clock a phone's time may be. */
const CLOCK_SKEW_MS = 60 * 1000;

const deviceBody = z.strictObject({ name: z.string().max(200) });
const fixBody = z.strictObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracy_m: z.number().min(0).max(100_000).nullish(),
  captured_at: z.iso.datetime({ offset: true }),
});

/** A calendar answer: exactly one of `records` (a read), `event_id` (a new event) or `error`. */
const calendarAnswerBody = z.strictObject({
  records: z.array(z.record(z.string(), z.unknown())).nullish(),
  event_id: z.string().nullish(),
  error: z.string().nullish(),
});

/** What a calendar ask holds. */
const calendarQuestion = z.object({
  kind: z.enum(['read', 'create']),
  window: z.object({ start: z.string(), end: z.string() }).nullable(),
  fields: z.array(z.string()),
  event: z.record(z.string(), z.unknown()).nullable(),
  /** The owner checks the events on the phone before it answers. */
  review: z.boolean().optional(),
});

/** A reported position as it is stored, or null when it is too old. */
function checkedFix(fix: z.infer<typeof fixBody>, now: Date) {
  const captured = new Date(fix.captured_at);
  if (
    captured.getTime() > now.getTime() + CLOCK_SKEW_MS ||
    now.getTime() - captured.getTime() > MAX_FIX_AGE_MS
  )
    return null;
  const round = (value: number, places: number) => Number(value.toFixed(places));
  return {
    latitude: round(fix.latitude, 6),
    longitude: round(fix.longitude, 6),
    accuracy_m: fix.accuracy_m == null ? null : round(fix.accuracy_m, 1),
    captured_at: new Date(Math.floor(captured.getTime() / 1000) * 1000)
      .toISOString()
      .replace('.000Z', '+00:00'),
  };
}

export const deviceRoutes: RouteModule = (app, s) => {
  const { connections, devices, registry, off, auth } = s;

  /** Whose assistant asked, for the phone to say so: the person and the assistant's name. */
  async function askedBy(holderId: Id<'user'>, clientId: string) {
    const holder = await auth.accounts.find(holderId);
    const { avatar_url: _, ...requester } = userBrief(holder ? personOf(holder) : null, holderId);
    return { requester, assistant: clientId === 'app' ? null : await s.assistantNames()(clientId) };
  }

  /** The device connector for a kind of data, as the server registered it. */
  function deviceConnector(kind: KindId) {
    return registry
      .all()
      .find(({ definition }) => deviceOf(definition) !== null && definition.kinds.includes(kind))
      ?.definition;
  }

  /** The signed-in person on a phone, or the client API's refusal of anyone else. */
  function phone(c: Context<Env>) {
    const user = userOf(c);
    if (phoneSession(c.req.raw.headers, s.clients) === undefined)
      throw new ApiError(403, 'mobile_session_required');
    return { user: { id: user.userId }, install: installId(c) };
  }

  /** The caller's device account of this kind that is this install, if connected. */
  async function thisDevice(ownerId: Id<'user'>, install: string | null, kind: KindId) {
    const connector = deviceConnector(kind);
    if (!install || !connector) return null;
    const owned = await connections.products(ownerId);
    return (
      owned.find(
        ({ connection, product }) =>
          connection.connector === connector.id &&
          connection.subject === `install:${install}` &&
          product.kind === kind &&
          product.status === 'connected',
      )?.connection ?? null
    );
  }

  // Connect this install as a device of this kind, or rename and connect it again.
  const connect = async (c: Context<Env>, kind: KindId) => {
    const { user, install } = phone(c);
    if (!install)
      return apiError(c, 422, 'install_required', 'this app did not say which install it is');
    const body = await parseBody(c, deviceBody);
    const name = deviceName(body.name);
    if (!name) return nameInvalid(c);
    const connector = deviceConnector(kind);
    if (!connector) return apiError(c, 404, 'connector_not_found', 'no such connector');
    const { connection, created } = await connections.connectDevice(
      user.id,
      connector.id,
      install,
      name,
    );
    const view = (await productViews(s, user.id)).find(
      (v) => v.connection.id === connection.id && v.product.kind === kind,
    )!;
    const settings = await s.storage.as(user.id).permissions.toolSettings();
    return c.json(
      connectionOut(view, off, install, settings, s.value.autoApproval),
      created ? 201 : 200,
    );
  };
  app.post('/v1/location/devices', (c) => connect(c, 'location'));
  app.post('/v1/calendar/devices', (c) => connect(c, 'calendar'));

  // The asks still waiting for this install, newest first, for an app opened
  // after a dropped push. Without an install there is nothing it can answer.
  app.get('/v1/location/asks', async (c) => {
    const found = phone(c);
    const device = await thisDevice(found.user.id, found.install, 'location');
    const asks = device
      ? await devices.open({ ownerId: found.user.id, connectionId: device.id })
      : [];
    return c.json({ asks: asks.map((ask) => ask.id) });
  });

  // One position for one ask; the first answer wins.
  app.post('/v1/location/asks/:id', async (c) => {
    const found = phone(c);
    const id = parseValue(uuidOf('deviceAsk'), c.req.param('id'));
    const body = await parseBody(c, fixBody);
    const reading = checkedFix(body, new Date());
    if (!reading) return apiError(c, 422, 'location_stale');
    const device = await thisDevice(found.user.id, found.install, 'location');
    const accepted =
      device &&
      (await devices.answer(
        { ownerId: found.user.id, connectionId: device.id, askId: id },
        reading,
      ));
    if (!accepted) return apiError(c, 404, 'location_ask_not_found');
    return c.body(null, 204);
  });

  /**
   * An ask in the client API's `AskOut` shape, with who asked and `review`: whether
   * the owner checks the events on the phone before it answers.
   */
  const askOut = async (ask: {
    id: string;
    question: Record<string, unknown>;
    holderId: Id<'user'>;
    clientId: string;
  }) => {
    const { review, ...question } = calendarQuestion.parse(ask.question);
    return {
      id: ask.id,
      ...question,
      review: review === true,
      ...(await askedBy(ask.holderId, ask.clientId)),
    };
  };

  // The calendar asks still waiting for this install, newest first, whole, so
  // an app opened after a dropped push can answer them.
  app.get('/v1/calendar/asks', async (c) => {
    const found = phone(c);
    const device = await thisDevice(found.user.id, found.install, 'calendar');
    const asks = device
      ? await devices.open({ ownerId: found.user.id, connectionId: device.id })
      : [];
    return c.json({ asks: await Promise.all(asks.map(askOut)) });
  });

  app.get('/v1/calendar/asks/:id', async (c) => {
    const found = phone(c);
    const id = parseValue(uuidOf('deviceAsk'), c.req.param('id'));
    const device = await thisDevice(found.user.id, found.install, 'calendar');
    const ask =
      device && (await devices.get({ ownerId: found.user.id, connectionId: device.id, askId: id }));
    if (!ask) return apiError(c, 404, 'calendar_ask_not_found');
    return c.json(await askOut(ask));
  });

  // The events for a read, the new event's ID, or why the device cannot; the first answer wins.
  app.post('/v1/calendar/asks/:id', async (c) => {
    const found = phone(c);
    const id = parseValue(uuidOf('deviceAsk'), c.req.param('id'));
    const body = await parseBody(c, calendarAnswerBody);
    const given = Object.entries(body).filter(([, value]) => value != null);
    if (given.length !== 1) return apiError(c, 422, 'calendar_answer_invalid');
    const device = await thisDevice(found.user.id, found.install, 'calendar');
    const key = device && { ownerId: found.user.id, connectionId: device.id, askId: id };
    const ask = key && (await devices.get(key));
    if (!key || !ask) return apiError(c, 404, 'calendar_ask_not_found');
    const question = calendarQuestion.parse(ask.question);
    let answer: Record<string, unknown>;
    try {
      const { records, event_id, error } = body;
      if (error != null) {
        if (!REFUSALS.has(error) && !(error === DECLINED && question.review))
          throw new AnswerInvalid();
        answer = { error };
      } else if (question.kind === 'read' && records != null && question.window)
        answer = checkedRecords({ window: question.window, fields: question.fields }, records);
      else if (question.kind === 'create' && event_id != null) answer = checkedCreated(event_id);
      else throw new AnswerInvalid();
    } catch (error) {
      if (error instanceof AnswerInvalid) return apiError(c, 422, 'calendar_answer_invalid');
      throw error;
    }
    if (!(await devices.answer(key, answer))) return apiError(c, 404, 'calendar_ask_not_found');
    return c.body(null, 204);
  });
};
