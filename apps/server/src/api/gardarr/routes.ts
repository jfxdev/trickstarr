import type { FastifyPluginCallback } from 'fastify';
import { sendProblem } from '../errors.js';
import { GARDARR_SCHEMAS, type GardarrOptionsDto, type GardarrTagsDto } from './dto.js';
import { gardarrProblem } from './errors.js';
import type { GardarrServices } from './services.js';

/**
 * What the web UI needs to send a magnet link to Gardarr. Mounted inside `/ui/api`, behind the session and its token
 * against other sites, and nowhere else.
 */
export function createGardarrRoutes(services: GardarrServices): FastifyPluginCallback {
  const { catalog } = services;

  return (api, _options, ready) => {
    api.setErrorHandler((error, _request, reply) => {
      const problem = gardarrProblem(error);
      // Everything else is for the handler of the application.
      if (problem === undefined) throw error;
      return sendProblem(reply, problem);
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

    ready();
  };
}
