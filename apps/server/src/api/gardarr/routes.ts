import type { FastifyPluginCallback } from 'fastify';
import type { StoredPresets } from '../../application/gardarr/ports.js';
import { isRead } from '../access.js';
import { resolutionProblem, sendProblem } from '../errors.js';
import {
  GARDARR_SCHEMAS,
  type GardarrCheckRequestDto,
  type GardarrOptionsDto,
  type GardarrPresetImportDto,
  type GardarrPresetRecoveryDto,
  type GardarrPresetRemovalDto,
  type GardarrPresetRequestDto,
  type GardarrPresetsDto,
  type GardarrSendRequestDto,
  type GardarrTagsDto,
} from './dto.js';
import { gardarrProblem } from './errors.js';
import type { GardarrServices } from './services.js';

/** Of a file with as many presets as there may be. */
const IMPORT_BODY_LIMIT = 512 * 1024;
const PRESET_ID = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', minLength: 36, maxLength: 36 } },
} as const;

/**
 * What the web UI needs to send a magnet link to Gardarr. Mounted inside `/ui/api`, behind the session and its token
 * against other sites, and nowhere else.
 */
export function createGardarrRoutes(services: GardarrServices): FastifyPluginCallback {
  const { catalog, presets, sending } = services;
  const toPresets = (stored: StoredPresets): GardarrPresetsDto => ({
    condition: stored.condition,
    revision: stored.revision,
    readOnly: presets.readOnly ?? null,
    earlier: stored.earlier ?? null,
    presets: stored.presets.map((preset) => ({ ...preset, tags: [...preset.tags] })),
  });
  const response = { 200: GARDARR_SCHEMAS.presets };

  return (api, _options, ready) => {
    api.setErrorHandler((error, _request, reply) => {
      const problem = gardarrProblem(error);
      // Everything else is for the handler of the application.
      if (problem === undefined) throw error;
      return sendProblem(reply, problem);
    });
    // Nothing that was sent, and nothing that names a torrent.
    api.addHook('onResponse', (request, reply, done) => {
      done();
      if (isRead(request)) return;
      const { statusCode } = reply;
      const operation = request.routeOptions.schema?.operationId;
      request.log.info({ operation, statusCode }, 'operation with Gardarr');
    });

    api.get(
      '/options',
      { schema: { response: { 200: GARDARR_SCHEMAS.options } } },
      async (): Promise<GardarrOptionsDto> => {
        const { nodes, categories } = await catalog.options();
        return {
          nodes: nodes.map((node) => ({ ...node })),
          categories: categories.map(({ defaultTags, defaultDirectories, ...category }) => ({
            ...category,
            defaultTags: [...defaultTags],
            defaultDirectories: [...defaultDirectories],
          })),
        };
      },
    );

    api.get(
      '/tags',
      { schema: { response: { 200: GARDARR_SCHEMAS.tags } } },
      async (): Promise<GardarrTagsDto> => ({ tags: [...(await catalog.tags())] }),
    );

    api.get('/presets', { schema: { response } }, async () => toPresets(await presets.list()));

    api.post<{ Body: GardarrPresetRequestDto }>(
      '/presets',
      {
        schema: {
          operationId: 'createGardarrPreset',
          body: GARDARR_SCHEMAS.presetRequest,
          response,
        },
      },
      async ({ body }) => toPresets(await presets.create(body.preset, body.revision)),
    );

    api.post<{ Params: { id: string }; Body: GardarrPresetRequestDto }>(
      '/presets/:id/update',
      {
        schema: {
          operationId: 'updateGardarrPreset',
          params: PRESET_ID,
          body: GARDARR_SCHEMAS.presetRequest,
          response,
        },
      },
      async ({ params, body }) =>
        toPresets(await presets.update(params.id, body.preset, body.revision)),
    );

    api.delete<{ Params: { id: string }; Querystring: GardarrPresetRemovalDto }>(
      '/presets/:id',
      {
        schema: {
          operationId: 'removeGardarrPreset',
          params: PRESET_ID,
          querystring: GARDARR_SCHEMAS.removalQuery,
          response,
        },
      },
      async ({ params, query }) => toPresets(await presets.remove(params.id, query.revision)),
    );

    api.post<{ Body: GardarrPresetImportDto }>(
      '/presets/import',
      {
        bodyLimit: IMPORT_BODY_LIMIT,
        schema: {
          operationId: 'importGardarrPresets',
          body: GARDARR_SCHEMAS.importRequest,
          response,
        },
      },
      async ({ body }) => toPresets(await presets.restore(body.presets, body.revision)),
    );

    api.post<{ Body: GardarrPresetRecoveryDto }>(
      '/presets/recover',
      {
        schema: {
          operationId: 'recoverGardarrPresets',
          body: GARDARR_SCHEMAS.recoveryRequest,
          response,
        },
      },
      async ({ body }) => toPresets(await presets.recover(body.from, body.revision)),
    );

    api.post<{ Body: GardarrSendRequestDto }>(
      '/torrents',
      {
        schema: {
          operationId: 'sendToGardarr',
          body: GARDARR_SCHEMAS.sendRequest,
          response: { 200: GARDARR_SCHEMAS.sendResponse },
        },
      },
      // Without the signal of the client: a request to Gardarr that has begun is not given up when a page closes.
      async ({ body }, reply) => {
        const result = await sending.send(body);
        if (result.ok) return result.outcome;
        return sendProblem(reply, resolutionProblem(result.failure, result.provider));
      },
    );

    api.post<{ Body: GardarrCheckRequestDto }>(
      '/torrents/check',
      {
        schema: {
          operationId: 'checkGardarrTorrent',
          body: GARDARR_SCHEMAS.checkRequest,
          response: { 200: GARDARR_SCHEMAS.sendResponse },
        },
      },
      async ({ body }) => await sending.check(body.nodeId, body.infoHash),
    );
    ready();
  };
}
