// ReloadNotifier coverage helper (plan 7.3): enumerates controller routes and their
// @NotifiesAiReload() marking, so a coverage e2e can (a) hit every decorated route and assert
// ReloadNotifier.notify() fired, and (b) assert no write route on AI-relevant controllers lacks
// the decorator. Domain controllers (US-006) plug into `assertReloadCoverage`.
import type { INestApplication, Type } from '@nestjs/common';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { NOTIFIES_AI_RELOAD_KEY } from '../src/ai/notifies-ai-reload.decorator';
import { ReloadNotifier } from '../src/ai/reload-notifier.service';

export interface RouteInfo {
  controller: Type<unknown>;
  handler: string;
  method: string; // GET, POST, ...
  path: string; // without the global prefix, e.g. /persons/:id
  notifies: boolean;
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const joinPath = (...parts: (string | string[] | undefined)[]): string =>
  '/' +
  parts
    .map((p) => (Array.isArray(p) ? p[0] : p) ?? '')
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');

export function listRoutes(app: INestApplication): RouteInfo[] {
  const routes: RouteInfo[] = [];
  for (const mod of app.get(ModulesContainer).values()) {
    for (const wrapper of mod.controllers.values()) {
      const controller = wrapper.metatype as Type<unknown> | null;
      if (!controller) continue;
      const classPath = Reflect.getMetadata(PATH_METADATA, controller) as string | undefined;
      const classNotifies = Reflect.getMetadata(NOTIFIES_AI_RELOAD_KEY, controller) === true;
      const proto = controller.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const fn = proto[name];
        if (name === 'constructor' || typeof fn !== 'function') continue;
        const method = Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod | undefined;
        if (method === undefined) continue;
        routes.push({
          controller,
          handler: name,
          method: RequestMethod[method],
          path: joinPath(classPath, Reflect.getMetadata(PATH_METADATA, fn)),
          notifies: classNotifies || Reflect.getMetadata(NOTIFIES_AI_RELOAD_KEY, fn) === true,
        });
      }
    }
  }
  return routes;
}

export const notifyingRoutes = (app: INestApplication) => listRoutes(app).filter((r) => r.notifies);

/** Write routes on the given controllers that are missing @NotifiesAiReload(). */
export function undecoratedWriteRoutes(
  app: INestApplication,
  controllers: Type<unknown>[],
): RouteInfo[] {
  return listRoutes(app).filter(
    (r) => controllers.includes(r.controller) && WRITE_METHODS.has(r.method) && !r.notifies,
  );
}

/**
 * For every decorated route, run `invoke` (a successful request built by the caller) and assert
 * ReloadNotifier.notify() fired. Returns the routes that did NOT notify (expected: []).
 */
export async function routesThatDidNotNotify(
  app: INestApplication,
  invoke: (route: RouteInfo) => Promise<unknown>,
): Promise<RouteInfo[]> {
  const notifier = app.get(ReloadNotifier);
  const missing: RouteInfo[] = [];
  for (const route of notifyingRoutes(app)) {
    const spy = jest.spyOn(notifier, 'notify').mockImplementation(() => undefined);
    try {
      await invoke(route);
      if (spy.mock.calls.length === 0) missing.push(route);
    } finally {
      spy.mockRestore();
    }
  }
  return missing;
}

/** Full coverage assertion: used once domain controllers exist (US-006). */
export async function assertReloadCoverage(
  app: INestApplication,
  controllers: Type<unknown>[],
  invoke: (route: RouteInfo) => Promise<unknown>,
): Promise<void> {
  expect(undecoratedWriteRoutes(app, controllers).map((r) => `${r.method} ${r.path}`)).toEqual([]);
  expect((await routesThatDidNotNotify(app, invoke)).map((r) => `${r.method} ${r.path}`)).toEqual(
    [],
  );
}
