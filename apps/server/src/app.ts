import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { ZodError } from 'zod';
import type { Member } from '@matriarch/shared/types';
import { requireAuth } from './auth/middleware';
import { registerAuthRoutes } from './auth/routes';
import { HttpError } from './http/errors';

export interface AppDeps {
  db: Database;
  now: () => Date;
  publicUrl: string;
}

export type AppEnv = {
  Variables: {
    deps: AppDeps;
    member: Member;
    token: string;
  };
};

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('deps', deps);
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json({ code: err.code, message: err.message }, err.status as any);
    }
    if (err instanceof ZodError) {
      return c.json({ code: 'VALIDATION', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') }, 422);
    }
    if (err instanceof SyntaxError) {
      return c.json({ code: 'VALIDATION', message: 'invalid JSON' }, 422);
    }
    console.error(err);
    return c.json({ code: 'INTERNAL', message: 'internal error' }, 500);
  });

  registerAuthRoutes(app);

  app.get('/api/v1/me', requireAuth, (c) => c.json({ member: c.get('member') }));

  app.notFound((c) => c.json({ code: 'NOT_FOUND', message: 'not found' }, 404));
  return app;
}
