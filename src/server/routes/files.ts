import {
  Empty,
  FileContent,
  FileList,
  JobStarted,
  MoveFilesBody,
  NewFileBody,
  PathQuery,
  RenameFileBody,
  SavedFile,
  SaveFileBody,
  UnpackFileBody,
  UploadQuery,
  ZipFilesBody,
} from '../../shared/api.ts';
import { copyFiles, sendFolder, unpackFile, zipFiles } from '../file-jobs.ts';
import { createEntry, deleteFile, listFiles, moveEntries, openFile, readText, renameEntry, saveText, uploadFile } from '../files.ts';
import type { Api, Context } from '../http.ts';
import { record, type Services } from '../services.ts';
import { sendFile } from './send.ts';

const listed = (paths: string[]) => (paths.length > 3 ? `${paths.length} items` : paths.join(', '));
const folderName = (folder: string) => folder || 'the server folder';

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
  api.route(
    { method: 'POST', path: '/servers/:id/files/new', access: 'manager', summary: 'Create an empty file or a folder', body: NewFileBody, response: Empty },
    async (ctx) => {
      idle(ctx);
      const created = await createEntry(dir(ctx), ctx.body.path, ctx.body.name, ctx.body.kind);
      record(services, ctx.user, ctx.serverId, 'file.create', `Created ${created}`);
      return {};
    },
  );
  api.route(
    { method: 'POST', path: '/servers/:id/files/rename', access: 'manager', summary: 'Rename a file or a folder', body: RenameFileBody, response: Empty },
    async (ctx) => {
      idle(ctx);
      const { from, to } = await renameEntry(dir(ctx), ctx.body.path, ctx.body.name);
      record(services, ctx.user, ctx.serverId, 'file.move', `Renamed ${from} to ${to}`);
      return {};
    },
  );
  api.route(
    { method: 'POST', path: '/servers/:id/files/move', access: 'manager', summary: 'Move files and folders', body: MoveFilesBody, response: Empty },
    async (ctx) => {
      idle(ctx);
      const moved = await moveEntries(dir(ctx), ctx.body.paths, ctx.body.to);
      record(services, ctx.user, ctx.serverId, 'file.move', `Moved ${listed(moved)} to ${folderName(ctx.body.to)}`);
      return {};
    },
  );
  api.route(
    { method: 'POST', path: '/servers/:id/files/copy', access: 'manager', summary: 'Copy files and folders', body: MoveFilesBody, response: JobStarted },
    async (ctx) => {
      idle(ctx);
      const job = await copyFiles(services, ctx.serverId, ctx.body.paths, ctx.body.to);
      record(services, ctx.user, ctx.serverId, 'file.copy', `Copied ${listed(ctx.body.paths)} to ${folderName(ctx.body.to)}`);
      return { jobId: job.id };
    },
  );
  api.route(
    { method: 'POST', path: '/servers/:id/files/zip', access: 'manager', summary: 'Pack files and folders into a ZIP', body: ZipFilesBody, response: JobStarted },
    async (ctx) => {
      idle(ctx);
      const job = await zipFiles(services, ctx.serverId, ctx.body.paths, ctx.body.folder, ctx.body.name);
      record(services, ctx.user, ctx.serverId, 'file.zip', `Packed ${listed(ctx.body.paths)} into ${ctx.body.name}`);
      return { jobId: job.id };
    },
  );
  api.route(
    { method: 'POST', path: '/servers/:id/files/unpack', access: 'manager', summary: 'Unpack a ZIP or TAR.GZ archive', body: UnpackFileBody, response: JobStarted },
    async (ctx) => {
      idle(ctx);
      const job = await unpackFile(services, ctx.serverId, ctx.body.path, ctx.body.folder, ctx.body.overwrite);
      record(services, ctx.user, ctx.serverId, 'file.unpack', `Unpacked ${ctx.body.path}`);
      return { jobId: job.id };
    },
  );
  api.file({ path: '/servers/:id/files/download-zip', access: 'manager', summary: 'Download a folder as a ZIP', query: PathQuery }, (ctx) =>
    sendFolder(ctx, dir(ctx), ctx.query.path),
  );
}
