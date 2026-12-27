import type { FastifyInstance } from 'fastify';
import { getApihubKey } from '../kma/apihub.js';
import { candidateRadarDateTimesKst } from '../kma/kst.js';
import { fetchWithTimeout } from '../kma/fetchUtil.js';

const IMAGE_API = 'https://apihub.kma.go.kr/api/typ03/cgi/rdr/nph-rdr_cmp1_img';
const CACHE_MS = 4 * 60_000;

type CachedImage = {
  tm: string;
  bytes: Buffer;
  contentType: string;
  expiresAt: number;
};

let cachedImage: CachedImage | null = null;

function imageRequestUrl(tm: string, authKey: string): URL {
  const url = new URL(IMAGE_API);
  const params: Record<string, string> = {
    tm, cmp: 'HSR', qcd: 'HSLP', obs: 'ECHD', color: 'C4',
    aws: '0', map: 'HR', grid: '2', legend: '1', size: '600', itv: '5', authKey,
  };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

function toIsoKst(tm: string): string {
  return tm.slice(0, 4) + '-' + tm.slice(4, 6) + '-' + tm.slice(6, 8) +
    'T' + tm.slice(8, 10) + ':' + tm.slice(10, 12) + ':00+09:00';
}

async function fetchRadarImage(tm: string, authKey: string): Promise<CachedImage> {
  const response = await fetchWithTimeout(imageRequestUrl(tm, authKey), undefined, 12_000);
  if (!response.ok) throw new Error('기상청 API허브 HTTP ' + response.status);

  const contentType = response.headers.get('content-type') ?? '';
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!contentType.toLowerCase().startsWith('image/') || bytes.length < 100) {
    const body = bytes.toString('utf8').slice(0, 500).replace(/[ \\t\\r\\n]+/g, ' ');
    throw new Error('기상청 레이더 이미지 응답이 아닙니다. ' + (body || contentType || '빈 응답'));
  }
  return { tm, bytes, contentType, expiresAt: Date.now() + CACHE_MS };
}

async function latestRadarImage(authKey: string): Promise<CachedImage> {
  if (cachedImage && cachedImage.expiresAt > Date.now()) return cachedImage;

  let lastError: Error | null = null;
  for (const tm of candidateRadarDateTimesKst(undefined, 8)) {
    try {
      cachedImage = await fetchRadarImage(tm, authKey);
      return cachedImage;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error('레이더 영상 조회 실패');
    }
  }
  throw lastError ?? new Error('조회 가능한 최신 레이더 영상이 없습니다.');
}

export function registerRadarRoutes(app: FastifyInstance): void {
  app.get('/radar', async (_req, reply) => {
    const authKey = getApihubKey();
    if (!authKey) {
      return reply.status(503).send({
        error: 'KMA_APIHUB_AUTH_KEY is not set',
        message: '서버 환경변수에 기상청 API허브 인증키를 설정해 주세요.',
      });
    }

    try {
      const image = await latestRadarImage(authKey);
      const proxyUrl = '/radar/image?tm=' + image.tm;
      return {
        frames: [{
          time: toIsoKst(image.tm),
          file: image.tm,
          imageUrl: proxyUrl,
          proxyUrl,
        }],
        latestIndex: 0,
      };
    } catch (error) {
      app.log.error(error);
      return reply.status(502).send({
        error: 'KMA APIHub radar image fetch failed',
        message: error instanceof Error ? error.message : 'unknown',
        hint: '기상청 API허브의 레이더-HSR 분포도 활용신청과 인증키를 확인해 주세요.',
      });
    }
  });

  app.get<{ Querystring: { tm?: string } }>('/radar/image', async (req, reply) => {
    const authKey = getApihubKey();
    if (!authKey) return reply.status(503).send({ error: 'KMA_APIHUB_AUTH_KEY is not set' });

    const tm = req.query.tm ?? '';
    if (!/^\\d{12}$/.test(tm)) {
      return reply.status(400).send({ error: 'tm must be YYYYMMDDHHmm (KST)' });
    }

    try {
      const image = cachedImage?.tm === tm && cachedImage.expiresAt > Date.now()
        ? cachedImage
        : await fetchRadarImage(tm, authKey);
      cachedImage = image;
      return reply
        .header('Cache-Control', 'public, max-age=240')
        .type(image.contentType)
        .send(image.bytes);
    } catch (error) {
      app.log.error(error);
      return reply.status(502).send({
        error: 'KMA APIHub radar image fetch failed',
        message: error instanceof Error ? error.message : 'unknown',
      });
    }
  });
}
