// ReloadNotifier coverage (plan 7.3) on a dummy controller. Once the domain controllers exist
// (US-006) the same helper runs `assertReloadCoverage` against them.
import { Controller, Delete, Get, INestApplication, Post } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { BlogAdminController, BlogPublicController } from '../src/blog/blog.controller';
import { DataRequestsController } from '../src/data-requests/data-requests.controller';
import { DataTransferController } from '../src/data-transfer/data-transfer.controller';
import { MediaController, PersonAvatarController } from '../src/media/media.controller';
import { PersonsController } from '../src/persons/persons.controller';
import { RelationshipsController } from '../src/relationships/relationships.controller';
import { AiReloadInterceptor } from '../src/ai/ai-reload.interceptor';
import { NotifiesAiReload } from '../src/ai/notifies-ai-reload.decorator';
import { ReloadNotifier } from '../src/ai/reload-notifier.service';
import {
  assertReloadCoverage,
  listRoutes,
  notifyingRoutes,
  routesThatDidNotNotify,
  undecoratedWriteRoutes,
} from './ai-reload-coverage.helper';
import { bootDomainApp, dbEnabled, type DomainApp } from './domain-e2e.helper';

@Controller('dummy')
class DummyController {
  @Get()
  list() {
    return [];
  }

  @Post()
  @NotifiesAiReload()
  create() {
    return { ok: true };
  }

  @Delete(':id')
  @NotifiesAiReload()
  async remove() {
    return { ok: true };
  }

  @Post('boom')
  @NotifiesAiReload()
  boom() {
    throw new Error('write failed');
  }
}

@Controller('leaky')
class LeakyController {
  @Post()
  create() {
    return { ok: true };
  }
}

describe('ReloadNotifier coverage helper (dummy controllers)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const env: Record<string, unknown> = { AI_RELOAD_ENABLED: false };
    const moduleRef = await Test.createTestingModule({
      controllers: [DummyController, LeakyController],
      providers: [
        ReloadNotifier,
        { provide: ConfigService, useValue: { get: (k: string) => env[k] } },
        { provide: APP_INTERCEPTOR, useClass: AiReloadInterceptor },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
  });

  const invoke = (route: { method: string; path: string }) => {
    const url = '/v1' + route.path.replace(':id', '1');
    const agent = request(app.getHttpServer());
    return route.method === 'DELETE' ? agent.delete(url) : agent.post(url);
  };

  it('enumerates routes with their @NotifiesAiReload() marking', () => {
    const routes = listRoutes(app).map((r) => `${r.method} ${r.path} ${r.notifies}`);
    expect(routes.sort()).toEqual(
      [
        'GET /dummy false',
        'POST /dummy true',
        'DELETE /dummy/:id true',
        'POST /dummy/boom true',
        'POST /leaky false',
      ].sort(),
    );
    expect(notifyingRoutes(app)).toHaveLength(3);
  });

  it('flags write routes that lack the decorator', () => {
    expect(undecoratedWriteRoutes(app, [DummyController])).toEqual([]);
    expect(undecoratedWriteRoutes(app, [LeakyController]).map((r) => r.path)).toEqual(['/leaky']);
  });

  it('notify() fires after each successful decorated route, not after a failed one', async () => {
    const missing = await routesThatDidNotNotify(app, invoke);
    expect(missing.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /dummy/boom']);
  });

  it('does not notify for undecorated routes', async () => {
    const spy = jest.spyOn(app.get(ReloadNotifier), 'notify');
    await request(app.getHttpServer()).get('/v1/dummy').expect(200);
    await request(app.getHttpServer()).post('/v1/leaky').expect(201);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('assertReloadCoverage reports the uncovered routes', async () => {
    await expect(assertReloadCoverage(app, [LeakyController], invoke)).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// Real controllers (plan 7.3): every write route that changes persons, relationships,
// person_details_private, blog or avatars must carry @NotifiesAiReload(); anything else needs an
// entry (with a reason) in ALLOW_UNDECORATED, and stale entries fail the test.
const COVERED = [
  PersonsController,
  RelationshipsController,
  BlogPublicController,
  BlogAdminController,
  DataRequestsController,
  DataTransferController,
  MediaController,
  PersonAvatarController,
];

const ALLOW_UNDECORATED: Record<string, string> = {
  'POST /blog/:id/views': 'view counter only; not part of the AI vector content',
  'POST /data-requests': 'submits a pending request; no graph data changes until approve',
  'POST /data-requests/sms-test': 'sends a test SMS; no data written',
  'POST /data-requests/:id/reject': 'reject only flips request status; approve is the graph write',
  'POST /media/upload': 'uploads an unattached blog image; the blog write that uses it notifies',
};

(dbEnabled ? describe : describe.skip)('ReloadNotifier coverage (real controllers)', () => {
  let d: DomainApp;
  const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  const label = (r: { method: string; path: string }) => `${r.method} ${r.path}`;
  const writes = () =>
    listRoutes(d.app).filter((r) => COVERED.includes(r.controller as never) && WRITE.has(r.method));
  const TMP = 'E2E-TMP reload-coverage';

  beforeAll(async () => {
    d = await bootDomainApp();
  });
  afterAll(async () => {
    if (!d) return;
    await d.prisma.persons.deleteMany({ where: { full_name: { startsWith: TMP } } });
    await d.prisma.blog_tags.deleteMany({ where: { name: { startsWith: TMP } } });
    await d.cleanupSessions();
    await d.app.close();
  });

  it('enumerates the write routes of every covered module', () => {
    const labels = writes().map(label);
    for (const expected of [
      'POST /persons',
      'PATCH /persons/bulk',
      'PUT /persons/:id/private',
      'PUT /persons/:id/avatar',
      'DELETE /persons/:id/avatar',
      'POST /relationships',
      'DELETE /relationships/:id',
      'POST /blog',
      'POST /data-requests/:id/approve',
      'POST /data-transfer/import',
    ]) {
      expect(labels).toContain(expected);
    }
  });

  it('every write route is @NotifiesAiReload() or explicitly allow-listed', () => {
    const missing = writes().filter((r) => !r.notifies && !(label(r) in ALLOW_UNDECORATED));
    expect(missing.map(label)).toEqual([]);
  });

  it('allow-list has no stale or already-decorated entries', () => {
    const byLabel = new Map(writes().map((r) => [label(r), r]));
    for (const l of Object.keys(ALLOW_UNDECORATED)) {
      expect(byLabel.has(l)).toBe(true);
      expect(byLabel.get(l)?.notifies).toBe(false);
    }
  });

  it('notify() fires for a sample of decorated routes (and not for a failed one)', async () => {
    const spy = jest.spyOn(d.app.get(ReloadNotifier), 'notify').mockImplementation(() => undefined);
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    try {
      const editor = await d.cookie('editor');
      const created = await d.http().post('/v1/persons').set('Cookie', editor).send({
        full_name: `${TMP} person`,
        gender: 'male',
      });
      expect(created.status).toBe(201);
      const id = created.body.id as string;
      const calls: [string, () => request.Test][] = [
        ['PUT /persons/:id/private', () => d.http().put(`/v1/persons/${id}/private`).set('Cookie', editor).send({})],
        [
          'PUT /persons/:id/avatar',
          () =>
            d.http().put(`/v1/persons/${id}/avatar`).set('Cookie', editor).attach('file', png, {
              filename: 'a.png',
              contentType: 'image/png',
            }),
        ],
        ['DELETE /persons/:id/avatar', () => d.http().delete(`/v1/persons/${id}/avatar`).set('Cookie', editor)],
        ['POST /blog/tags', () => d.http().post('/v1/blog/tags').set('Cookie', editor).send({ name: `${TMP} tag` })],
        ['PATCH /persons/:id', () => d.http().patch(`/v1/persons/${id}`).set('Cookie', editor).send({ full_name: `${TMP} renamed` })],
      ];
      const sampled = new Set(notifyingRoutes(d.app).map(label));
      for (const [name, call] of calls) {
        expect(sampled.has(name)).toBe(true);
        spy.mockClear();
        const res = await call();
        expect(res.status).toBeLessThan(300);
        expect(spy).toHaveBeenCalledTimes(1);
      }
      // the create above also notified; a rejected write must not
      spy.mockClear();
      const bad = await d.http().post('/v1/persons').set('Cookie', editor).send({});
      expect(bad.status).toBe(400);
      expect(spy).not.toHaveBeenCalled();
      // allow-listed routes never notify
      const view = await d.http().post('/v1/blog/00000000-0000-4000-8000-0000000000ff/views');
      expect(view.status).toBeLessThan(500);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
