import cors from '@fastify/cors';
import Fastify from 'fastify';
import {
  addLocation,
  deleteLocation,
  listLocations,
  updateLocation,
  upsertCurrentLocation,
  upsertUser,
} from './db/store.js';
import { buildLiveRelayReport } from './engine/liveRelay.js';
import { getCached, getStaleCached, setCache } from './kma/cache.js';
import { registerLegalRoutes } from './routes/legal.js';
import { registerCronRoutes } from './routes/cron.js';
import { registerGeocodeRoutes } from './routes/geocode.js';
import { registerForecastRoutes } from './routes/forecast.js';
import { registerTossRoutes } from './routes/toss.js';
import { persistenceMode } from './db/persistence.js';
import { isApihubConfigured } from './kma/apihub.js';
import { isMtlsConfigured } from './toss/mtls.js';
import { ackUserNotifyCampaigns } from './notify/campaigns.js';
import { fetchRadarFrames, proxyImagePath } from './kma/radar.js';
import { fetchWithTimeout } from './kma/fetchUtil.js';

/** ~100m — align with app relayKey snap so nearby coords share cache */
function snapCoord(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function relayCacheKey(lat: number, lng: number): string {
  return `relay:${snapCoord(lat)}:${snapCoord(lng)}`;
}

export async function buildApp() {
  const app = Fastify({ logger: true });
  await app.register(cors, { origin: true });

  app.get('/', async () => ({
    service: 'umbrella-server',
    ok: true,
    message: '우산챙겨 API 서버가 정상 작동 중입니다.',
    endpoints: {
      health: '/health',
      relay: '/relay?lat=37.5665&lng=126.978',
      relayAll: '/relay/all?userKey=',
      legalTerms: '/legal/terms',
      legalPrivacy: '/legal/privacy',
    },
  }));

  // QStash 등 외부 스케줄러가 보내는 임의/빈 Content-Type POST가 415로 막히지 않도록
  // 미지정 콘텐츠 타입은 본문 없이 통과 (application/json 등 구체 파서가 우선 적용됨)
  app.addContentTypeParser('*', (_req, payload, done) => {
    let data = '';
    payload.on('data', (chunk) => {
      data += chunk;
    });
    payload.on('end', () => done(null, data || undefined));
    payload.on('error', done);
  });
  registerLegalRoutes(app);
  registerGeocodeRoutes(app);
  registerTossRoutes(app);
  registerCronRoutes(app);
  registerForecastRoutes(app);

  app.get('/radar', async (_req, reply) => {
    try {
      const cached = getCached<{ frames: Array<{ time: string; file: string; imageUrl: string; proxyUrl: string }>; latestIndex: number }>('radar:frames');
      if (cached) return cached;

      const frames = (await fetchRadarFrames()).map((frame) => ({
        ...frame,
        proxyUrl: proxyImagePath(frame.file),
      }));
      const result = { frames, latestIndex: Math.max(0, frames.length - 1) };
      if (frames.length > 0) setCache('radar:frames', result);
      return result;
    } catch (e) {
      req.log.error(e);
      return reply.status(502).send({
        error: 'Radar fetch failed',
        message: e instanceof Error ? e.message : 'unknown',
        hint: '공공데이터포털의 레이더영상 조회서비스 인증과 활용 신청 상태를 확인해 주세요.',
      });
    }
  });

  app.get<{ Querystring: { file?: string } }>('/radar/image', async (req, reply) => {
    const file = req.query.file ?? '';
    if (!/^[A-Za-z0-9_-]+\\.png$/i.test(file)) {
      return reply.status(400).send({ error: 'invalid radar image file' });
    }

    try {
      const imageUrl = new URL(
        file,
        'http://www.kma.go.kr/repositary/image/rdr/img/',
      );
      const upstream = await fetchWithTimeout(imageUrl, undefined, 8_000);
      if (!upstream.ok) {
        return reply.status(upstream.status).send({ error: 'Radar image unavailable' });
      }

      const contentType = upstream.headers.get('content-type') ?? 'image/png';
      if (!contentType.toLowerCase().startsWith('image/')) {
        return reply.status(502).send({ error: 'Invalid radar image response' });
      }

      return reply
        .header('Cache-Control', 'public, max-age=300')
        .type(contentType)
        .send(Buffer.from(await upstream.arrayBuffer()));
    } catch (e) {
      req.log.error(e);
      return reply.status(502).send({ error: 'Radar image proxy failed' });
    }
  });

  app.get('/health', async () => ({
    ok: true,
    service: 'umbrella-server',
    mtls: isMtlsConfigured(),
    db: persistenceMode(),
    nowcast: {
      hsr: 'WthrRadarInfoService (DATA_GO_KR_SERVICE_KEY)',
      maple: isApihubConfigured() ? 'apihub' : 'needs KMA_APIHUB_AUTH_KEY',
    },
  }));

  app.get<{ Querystring: { lat: string; lng: string; name?: string } }>(
    '/relay',
    async (req, reply) => {
      const lat = Number(req.query.lat);
      const lng = Number(req.query.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return reply.status(400).send({ error: 'lat, lng required' });
      }
      try {
        const cacheKey = relayCacheKey(lat, lng);
        const cached = getCached<Awaited<ReturnType<typeof buildLiveRelayReport>>>(cacheKey);
        if (cached) return cached;

        const report = await buildLiveRelayReport({
          locationId: 'preview',
          locationName: req.query.name ?? '현재 위치',
          lat: snapCoord(lat),
          lng: snapCoord(lng),
        });
        setCache(cacheKey, report);
        return report;
      } catch (e) {
        req.log.error(e);
        const cacheKey = relayCacheKey(lat, lng);
        const stale = getStaleCached<Awaited<ReturnType<typeof buildLiveRelayReport>>>(cacheKey);
        if (stale) {
          req.log.warn({ cacheKey }, 'relay stale fallback after KMA error');
          return stale;
        }
        return reply.status(502).send({
          error: 'KMA fetch failed',
          message: e instanceof Error ? e.message : 'unknown',
        });
      }
    },
  );

  app.get<{ Querystring: { userKey: string } }>('/relay/all', async (req, reply) => {
    const { userKey } = req.query;
    if (!userKey) return reply.status(400).send({ error: 'userKey required' });

    const locations = await listLocations(userKey);
    if (locations.length === 0) {
      return { reports: [] };
    }

    const reports = await Promise.all(
      locations.map((loc) =>
        buildLiveRelayReport({
          locationId: loc.id,
          locationName: loc.name,
          lat: loc.lat,
          lng: loc.lng,
        }).catch(() => null),
      ),
    );

    return { reports: reports.filter(Boolean) };
  });

  app.post<{ Body: { userKey: string; notifyConsent: boolean } }>(
    '/users/register',
    async (req, reply) => {
      const { userKey, notifyConsent } = req.body ?? {};
      if (!userKey) return reply.status(400).send({ error: 'userKey required' });
      return upsertUser(String(userKey), Boolean(notifyConsent));
    },
  );

  app.put<{
    Body: {
      userKey: string;
      lat: number;
      lng: number;
      address?: string;
      notifyEnabled?: boolean;
      notifyBeforeMin?: 30 | 60;
    };
  }>('/locations/current', async (req, reply) => {
    const {
      userKey,
      lat,
      lng,
      address,
      notifyEnabled = true,
      notifyBeforeMin = 30,
    } = req.body ?? {};
    if (!userKey || lat == null || lng == null) {
      return reply.status(400).send({ error: 'userKey, lat, lng required' });
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return reply.status(400).send({ error: 'invalid lat/lng' });
    }
    return upsertCurrentLocation(String(userKey), {
      lat: snapCoord(lat),
      lng: snapCoord(lng),
      ...(address?.trim() ? { address: address.trim() } : {}),
      notifyEnabled: Boolean(notifyEnabled),
      notifyBeforeMin: notifyBeforeMin === 60 ? 60 : 30,
    });
  });

  app.get<{ Querystring: { userKey: string } }>('/locations', async (req) => {
    const userKey = req.query.userKey;
    if (!userKey) return [];
    return listLocations(userKey);
  });

  app.post<{
    Body: {
      userKey: string;
      name: string;
      lat: number;
      lng: number;
      address?: string;
      notifyEnabled?: boolean;
      notifyBeforeMin?: 30 | 60;
    };
  }>('/locations', async (req, reply) => {
    const { userKey, name, lat, lng, address, notifyEnabled = true, notifyBeforeMin = 30 } =
      req.body ?? {};
    if (!userKey || !name || lat == null || lng == null) {
      return reply.status(400).send({ error: 'userKey, name, lat, lng required' });
    }
    const locs = await listLocations(userKey);
    if (locs.length >= 5) {
      return reply.status(400).send({ error: 'max 5 locations' });
    }
    return addLocation(userKey, {
      name,
      lat,
      lng,
      ...(address?.trim() ? { address: address.trim() } : {}),
      notifyEnabled,
      notifyBeforeMin,
    });
  });

  app.put<{
    Params: { id: string };
    Body: Partial<{
      name: string;
      lat: number;
      lng: number;
      address: string;
      notifyEnabled: boolean;
      notifyBeforeMin: 30 | 60;
    }>;
    Querystring: { userKey: string };
  }>('/locations/:id', async (req, reply) => {
    const userKey = req.query.userKey;
    if (!userKey) return reply.status(400).send({ error: 'userKey required' });
    const updated = await updateLocation(userKey, req.params.id, req.body ?? {});
    if (!updated) return reply.status(404).send({ error: 'not found' });
    return updated;
  });

  app.delete<{ Params: { id: string }; Querystring: { userKey: string } }>(
    '/locations/:id',
    async (req, reply) => {
      const userKey = req.query.userKey;
      if (!userKey) return reply.status(400).send({ error: 'userKey required' });
      const ok = await deleteLocation(userKey, req.params.id);
      if (!ok) return reply.status(404).send({ error: 'not found' });
      return { ok: true };
    },
  );

  app.post<{ Body: { userKey: string; locationId?: string } }>(
    '/notify/ack',
    async (req, reply) => {
      const { userKey, locationId } = req.body ?? {};
      if (!userKey) return reply.status(400).send({ error: 'userKey required' });
      const acked = await ackUserNotifyCampaigns(String(userKey), locationId?.trim() || undefined);
      return { acked };
    },
  );

  return app;
}
