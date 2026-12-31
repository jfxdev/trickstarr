import { GardarrError, type GardarrReason } from '../../domain/gardarr.js';
import type { Problem } from '../errors.js';

/** As for sources, a refusal by Gardarr is never a 401 or 403, which would be about the session of the operator. */
const STATUS: Readonly<Record<GardarrReason, number>> = {
  CHOICES_INVALID: 400,
  PRESET_INVALID: 400,
  PRESET_UNKNOWN: 404,
  ARTIFACT_CHANGED: 409,
  GARDARR_NODE_INACTIVE: 409,
  GARDARR_SEND_PENDING: 409,
  PRESETS_CHANGED: 409,
  PRESETS_READ_ONLY: 409,
  PRESETS_UNREADABLE: 409,
  PRESET_LIMIT_REACHED: 409,
  PRESET_NAME_TAKEN: 409,
  ARTIFACT_NOT_MAGNET: 422,
  GARDARR_CATEGORY_UNKNOWN: 422,
  GARDARR_NODE_UNKNOWN: 422,
  MAGNET_UNSUPPORTED: 422,
  GARDARR_ANSWER_INVALID: 502,
  GARDARR_REJECTED: 502,
  GARDARR_TOKEN_REFUSED: 502,
  GARDARR_UNAVAILABLE: 502,
  GARDARR_BUSY: 503,
  GARDARR_RATE_LIMITED: 503,
};

/** The texts of these errors are written to be shown. */
export function gardarrProblem(error: unknown): Problem | undefined {
  if (!(error instanceof GardarrError)) return undefined;
  const { reason: code, issues, retryAfterMs } = error;
  const [message = ''] = error.message.split(':');
  return {
    status: STATUS[code],
    code,
    message,
    ...(issues.length === 0 ? {} : { details: issues }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}
