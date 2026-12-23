import type {} from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import type { Role } from '../shared/api.ts';
import type { Accounts, SessionUser } from './accounts.ts';
import { ApiError, badRequest, forbidden, notFound } from './errors.ts';
import { SupervisorError } from './supervisor-client.ts';

export const API_PREFIX = '/api/v1';
const SESSION_COOKIE = 'uh_session';
const SESSION_SECONDS = 30 * 24 * 60 * 60;

/**
 * Who may call a route. The last three are about one server: the path has to contain :id, and people
 * without any role on that server get the same answer as when it does not exist.
 */
export type Access = 'public' | 'user' | 'admin' | 'operator' | 'manager' | 'server-admin';

const RANK: Record<Role, number> = { operator: 1, manager: 2, admin: 3 };
const NEEDED: Partial<Record<Access, number>> = { operator: 1, manager: 2, 'server-admin': 3 };

export interface RouteSpec {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  access: Access;
  summary: string;
  query?: z.ZodType;
  body?: z.ZodType;
  /** "file" is sent as it is, everything else is checked against the schema. */
  response: z.ZodType | 'file';
  /** The body is one raw file instead of JSON. */
  upload?: boolean;
}

export interface Context<Q = unknown, B = unknown> {
  /** The signed-in person. Only public routes can be called without one. */
  user: SessionUser;
  /** The server from the path. */
  serverId: string;
  role: Role;
  params: Record<string, string>;
  query: Q;
  body: B;
  upload: Readable;
  ip: string;
  device: string;
  request: FastifyRequest;
  reply: FastifyReply;
}

/** Checks access and input in one place, and remembers every route for the OpenAPI file. */
export class Api {
  readonly routes: RouteSpec[] = [];
  private readonly fastify: FastifyInstance;
  private readonly accounts: Accounts;

  constructor(fastify: FastifyInstance, accounts: Accounts) {
    this.fastify = fastify;
    this.accounts = accounts;
  }

  route<Q extends z.ZodType, B extends z.ZodType, R extends z.ZodType>(
    spec: Omit<RouteSpec, 'query' | 'body' | 'response'> & { query?: Q; body?: B; response: R },
    handler: (ctx: Context<z.output<Q>, z.output<B>>) => Promise<z.input<R>> | z.input<R>,
  ): void {
    this.add(spec, handler as (ctx: Context) => unknown);
  }

  /** A route that answers with a file. The handler sends it through ctx.reply. */
  file<Q extends z.ZodType>(
    spec: Omit<RouteSpec, 'query' | 'body' | 'response' | 'method'> & { query?: Q },
    handler: (ctx: Context<z.output<Q>>) => Promise<FastifyReply> | FastifyReply,
  ): void {
    this.add({ ...spec, method: 'GET', response: 'file' }, handler as (ctx: Context) => unknown);
  }

  private add(spec: RouteSpec, handler: (ctx: Context) => unknown): void {
    if (spec.access in NEEDED && !spec.path.includes('/:id')) throw new Error(`${spec.path} needs :id in its path.`);
    this.routes.push(spec);
    this.fastify.route({
      method: spec.method,
      url: `${API_PREFIX}${spec.path}`,
      // Runs before the body is read, so nobody can upload anything without the right role.
      onRequest: async (request) => {
        if (spec.method !== 'GET') checkOrigin(request);
        const user = currentUser(this.accounts, request);
        const access = authorize(this.accounts, spec.access, user, (request.params as Record<string, string>).id);
        request.access = access;
      },
      handler: async (request, reply) => {
        const { user, role } = request.access!;
        const params = request.params as Record<string, string>;
        const context: Context = {
          user: user!,
          role: role!,
          serverId: params.id!,
          params,
          query: spec.query?.parse(request.query),
          body: spec.body?.parse(request.body ?? {}),
          upload: request.body as Readable,
          ip: request.ip,
          device: String(request.headers['user-agent'] ?? '').slice(0, 300),
          request,
          reply,
        };
        if (spec.upload && request.headers['content-type'] !== 'application/octet-stream') {
          throw badRequest('Send the file as application/octet-stream.');
        }
        const result = await handler(context);
        if (spec.response === 'file') return reply;
        reply.header('cache-control', 'no-store');
        return spec.response.parse(result);
      },
    });
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    access?: { user: SessionUser | null; role: Role | null };
  }
}

/** The one place that decides whether somebody may do something. The WebSocket uses it as well. */
export function authorize(
  accounts: Accounts,
  access: Access,
  user: SessionUser | null,
  serverId: string | undefined,
): { user: SessionUser | null; role: Role | null } {
  if (access === 'public') return { user, role: null };
  if (!user) throw new ApiError(401, 'signed-out', 'Sign in to continue.');
  if (access === 'user') return { user, role: null };
  if (access === 'admin') {
    if (!user.isAdmin) throw forbidden();
    return { user, role: 'admin' };
  }
  const role = serverId === undefined ? null : accounts.roleFor(user, serverId);
  if (!role) throw notFound('That server does not exist.');
  if (RANK[role] < NEEDED[access]!) throw forbidden();
  return { user, role };
}

export function sessionToken(request: FastifyRequest): { token: string; fromCookie: boolean } | null {
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
  if (bearer) return { token: bearer, fromCookie: false };
  const cookie = request.cookies[SESSION_COOKIE];
  return cookie ? { token: cookie, fromCookie: true } : null;
}

export function currentUser(accounts: Accounts, request: FastifyRequest): SessionUser | null {
  const session = sessionToken(request);
  return session ? accounts.findSession(session.token) : null;
}

/** Browsers always name the page a write comes from. Another site must not act with somebody's cookie. */
export function checkOrigin(request: FastifyRequest): void {
  const { origin, host } = request.headers;
  if (origin === undefined) {
    if (sessionToken(request)?.fromCookie) throw new ApiError(403, 'bad-origin', 'The request did not say which site it came from.');
    return;
  }
  let originHost: string | null = null;
  try {
    originHost = new URL(origin).host;
  } catch {
    // "null" and other nonsense never match.
  }
  if (originHost === null || originHost !== host?.toLowerCase()) {
    throw new ApiError(403, 'bad-origin', 'The request came from a different site.');
  }
}

function isHttps(request: FastifyRequest): boolean {
  if (request.headers.origin?.startsWith('https://')) return true;
  return String(request.headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim() === 'https';
}

export function setSessionCookie(ctx: Context, token: string): void {
  void ctx.reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttps(ctx.request),
    maxAge: SESSION_SECONDS,
  });
}

export function clearSessionCookie(ctx: Context): void {
  void ctx.reply.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'lax', secure: isHttps(ctx.request) });
}

/** Turns any error into the answer people see. Unexpected ones go to the log, not to the browser. */
export function toApiError(error: unknown, log: (message: string) => void): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof z.ZodError) return badRequest(error.issues[0]?.message ?? 'The request is not valid.');
  if (error instanceof SupervisorError) {
    const offline = error.code === 'offline' || error.code === 'timeout';
    return new ApiError(offline ? 503 : 409, error.code, error.message);
  }
  const status = (error as { statusCode?: number }).statusCode;
  if (status !== undefined && status >= 400 && status < 500) {
    return new ApiError(status, 'invalid', status === 413 ? 'That is too large.' : 'The request is not valid.');
  }
  log(`Request failed: ${error instanceof Error ? error.stack : String(error)}`);
  return new ApiError(500, 'internal', 'Something went wrong on the server. The container log has the details.');
}
