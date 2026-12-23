import { JobStarted, UpdateStatus } from '../../shared/api.ts';
import type { Api } from '../http.ts';
import { record, type Services } from '../services.ts';

/** Updating this application itself. */
export function updateRoutes(api: Api, services: Services): void {
  const { updater } = services;
  api.route({ method: 'GET', path: '/update', access: 'admin', summary: 'The version of this application and what is new', response: UpdateStatus }, () =>
    updater.freshStatus(),
  );
  api.route({ method: 'POST', path: '/update/check', access: 'admin', summary: 'Look for a new version of this application now', response: UpdateStatus }, () =>
    updater.check(),
  );
  api.route({ method: 'POST', path: '/update', access: 'admin', summary: 'Update this application', response: JobStarted }, (ctx) => {
    const job = updater.start((sha) => record(services, ctx.user, null, 'app.update', `Updated the application to ${sha.slice(0, 7)}`));
    return { jobId: job.id };
  });
}
