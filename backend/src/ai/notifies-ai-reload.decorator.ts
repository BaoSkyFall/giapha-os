import { SetMetadata } from '@nestjs/common';

export const NOTIFIES_AI_RELOAD_KEY = 'notifiesAiReload';

/**
 * Marks a write route whose successful response must trigger a debounced AI graph/vector
 * reload (plan 7.3). Picked up by the global AiReloadInterceptor.
 */
export const NotifiesAiReload = () => SetMetadata(NOTIFIES_AI_RELOAD_KEY, true);
