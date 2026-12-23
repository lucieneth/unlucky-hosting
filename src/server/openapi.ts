import { z } from 'zod';
import * as schemas from '../shared/api.ts';
import { API_PREFIX, type RouteSpec } from './http.ts';

type Json = Record<string, unknown>;

function componentSchemas(): { names: Map<z.ZodType, string>; components: Json } {
  const names = new Map<z.ZodType, string>();
  const registry = z.registry<{ id: string }>();
  for (const [name, value] of Object.entries(schemas)) {
    if (!(value instanceof z.ZodType)) continue;
    names.set(value, name);
    registry.add(value, { id: name });
  }
  const convert = (io: 'input' | 'output') =>
    z.toJSONSchema(registry, { io, uri: (id) => `#/components/schemas/${id}` }).schemas as Record<string, Json>;
  const input = convert('input');
  const output = convert('output');
  const components: Json = {};
  for (const name of [...names.values()].sort()) {
    // Requests describe what may be sent, so fields with a default stay optional there.
    const { $id: _id, $schema: _schema, id: _name, ...schema } = (/(Body|Query|ClientMessage)$/.test(name) ? input : output)[name]!;
    components[name] = schema;
  }
  return { names, components };
}

const ACCESS_NOTE: Record<RouteSpec['access'], string> = {
  public: 'No sign-in needed.',
  user: 'Any signed-in user.',
  admin: 'Admins only.',
  operator: 'Needs the Operator role on the server.',
  manager: 'Needs the Manager role on the server.',
  'server-admin': 'Admins only.',
};

export function createOpenApi(routes: RouteSpec[], version: string): Json {
  const { names, components } = componentSchemas();
  const ref = (schema: z.ZodType): Json => {
    const name = names.get(schema);
    if (name) return { $ref: `#/components/schemas/${name}` };
    if (schema instanceof z.ZodArray) return { type: 'array', items: ref(schema.element as z.ZodType) };
    throw new Error('Every request and response schema has to be exported from src/shared/api.ts.');
  };
  const paths: Record<string, Json> = {};
  for (const route of routes) {
    const parameters: Json[] = [...route.path.matchAll(/:(\w+)/g)].map((match) => ({
      name: match[1],
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));
    if (route.query) {
      const query = components[names.get(route.query)!] as { properties: Json; required?: string[] };
      for (const [name, schema] of Object.entries(query.properties)) {
        parameters.push({ name, in: 'query', required: query.required?.includes(name) ?? false, schema });
      }
    }
    const operation: Json = {
      summary: route.summary,
      description: ACCESS_NOTE[route.access],
      tags: [route.path.split('/')[1]],
      ...(parameters.length > 0 && { parameters }),
      ...(route.access === 'public' && { security: [] }),
      responses: {
        200:
          route.response === 'file'
            ? { description: 'The file', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }
            : { description: 'OK', content: { 'application/json': { schema: ref(route.response) } } },
        default: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiErrorBody' } } } },
      },
    };
    if (route.upload) {
      operation.requestBody = { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } };
    } else if (route.body) {
      operation.requestBody = { required: true, content: { 'application/json': { schema: ref(route.body) } } };
    }
    const url = `${API_PREFIX}${route.path.replace(/:(\w+)/g, '{$1}')}`;
    (paths[url] ??= {})[route.method.toLowerCase()] = operation;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Unlucky Hosting',
      version,
      description: `Live updates use a WebSocket at ${API_PREFIX}/ws. It takes ClientMessage and sends ServerMessage objects as JSON.`,
    },
    security: [{ cookie: [] }, { bearer: [] }],
    paths,
    components: {
      schemas: components,
      securitySchemes: {
        cookie: { type: 'apiKey', in: 'cookie', name: 'uh_session' },
        bearer: { type: 'http', scheme: 'bearer' },
      },
    },
  };
}
