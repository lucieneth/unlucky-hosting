import { Empty, FileContent, FileList, PathQuery, SavedFile, SaveFileBody, UploadQuery } from '../../shared/api.ts';
import { deleteFile, listFiles, openFile, readText, saveText, uploadFile } from '../files.ts';
import type { Api, Context } from '../http.ts';
import { record, type Services } from '../services.ts';
import { sendFile } from './send.ts';

export function fileRoutes(api: Api, services: Services): void {
  const { store, jobs } = services;
  const dir = (ctx: Context<unknown>) => store.dir(ctx.serverId);
  /** A backup or a restore needs the files to stay as they are. */
  const idle = (ctx: Context<unknown>) => jobs.assertIdle(ctx.serverId, store.get(ctx.serverId).name);

  api.route({ method: 'GET', path: '/servers/:id/files', access: 'manager', summary: 'What is in a folder', query: PathQuery, response: FileList }, (ctx) =>
    listFiles(dir(ctx), ctx.query.path),
  );
  api.route({ method: 'DELETE', path: '/servers/:id/files', access: 'manager', summary: 'Delete a file or a folder', query: PathQuery, response: Empty }, async (ctx) => {
    idle(ctx);
    const deleted = await deleteFile(dir(ctx), ctx.query.path);
    record(services, ctx.user, ctx.serverId, 'file.delete', `Deleted ${deleted}`);
    return {};
  });
  api.route(
    { method: 'GET', path: '/servers/:id/files/text', access: 'manager', summary: 'Open a text file', query: PathQuery, response: FileContent },
    (ctx) => readText(dir(ctx), ctx.query.path),
  );
  api.route(
    { method: 'PUT', path: '/servers/:id/files/text', access: 'manager', summary: 'Save a text file', body: SaveFileBody, response: SavedFile },
    async (ctx) => {
      idle(ctx);
      const version = await saveText(dir(ctx), ctx.body.path, ctx.body.content, ctx.body.version);
      record(services, ctx.user, ctx.serverId, 'file.save', `Changed ${ctx.body.path}`);
      return { version };
    },
  );
  api.file({ path: '/servers/:id/files/download', access: 'manager', summary: 'Download a file', query: PathQuery }, async (ctx) =>
    sendFile(ctx, await openFile(dir(ctx), ctx.query.path)),
  );
  api.route(
    { method: 'POST', path: '/servers/:id/files/upload', access: 'manager', summary: 'Upload one file', query: UploadQuery, upload: true, response: Empty },
    async (ctx) => {
      idle(ctx);
      const { path, name, overwrite } = ctx.query;
      const saved = await uploadFile(dir(ctx), path, name, overwrite === 'true', ctx.upload);
      record(services, ctx.user, ctx.serverId, 'file.upload', `Uploaded ${saved}`);
      return {};
    },
  );
}
