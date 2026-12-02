/**
 * Which URLs reach the handlers passed into `createRestRouter`. `/api/power` once went
 * nowhere — the router only handed `/api/schedule*` to that slot — so the power button
 * answered "Not found" while every test of the power manager itself passed.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { describe, expect, it } from 'vitest';
import type { ServiceConfig } from '../config.js';
import { createRestRouter } from '../rest-api.js';
import type { StateStore } from '../state-store.js';

function route(url: string, method = 'POST'): string[] {
  const seen: string[] = [];
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    seen.push(req.url ?? '');
    res.end();
    return true;
  };
  const config = { corsPolicy: { mode: 'same-origin', origins: [] } } as unknown as ServiceConfig;
  const router = createRestRouter(
    {} as StateStore,
    config,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    handler,
  );
  const req = { url, method, headers: {} } as IncomingMessage;
  const res = {
    setHeader: () => {},
    writeHead: () => res,
    end: () => {},
  } as unknown as ServerResponse;
  router(req, res);
  return seen;
}

describe('createRestRouter — schedule / power slot', () => {
  it.each([
    '/api/schedule',
    '/api/schedule/skip',
    '/api/scheduled-start',
    '/api/power',
    '/api/power/settings',
  ])('hands %s to the handler', (url) => {
    expect(route(url)).toEqual([url]);
  });
});
