import { repository, type Actor } from '../../app/auth.js';
import { fail, fields, type Json } from '../../core/security.js';
import { requireProjectConfigWrite } from '../../projects/service.js';
import type { Store } from '../../storage/database.js';
import { readPruningOverview, resolveDefectCluster, runReviewPruningInspection, updatePruningSettings } from './service.js';

const settingKeys = ['hotspot_window_days', 'hotspot_top_n', 'hotspot_min_hits', 'hotspot_concurrency_threshold'];

export async function reviewPruningApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
): Promise<Json | undefined> {
  const match = /^\/api\/repositories\/([^/]+)\/review-pruning(?:\/(.*))?$/.exec(url.pathname);
  if (!match) return undefined;
  const id = match[1]!;
  const tail = match[2] ?? '';
  repository(store, user, id);
  const actorId = user.context?.principal_id ?? user.id;

  if (!tail && method === 'GET') {
    return await readPruningOverview(store, id) as unknown as Json;
  }
  if (tail === 'inspect' && method === 'POST') {
    requireProjectConfigWrite(user, id);
    fields(input, []);
    const result = await runReviewPruningInspection(store, id, { actorId });
    return result as unknown as Json;
  }
  if (tail === 'settings' && method === 'PUT') {
    requireProjectConfigWrite(user, id);
    fields(input, settingKeys);
    const settings = await updatePruningSettings(store, id, input as Record<string, unknown>, actorId);
    return { repository_id: id, settings } as unknown as Json;
  }
  const clusterMatch = /^clusters\/([^/]+)\/(confirm|dismiss)$/.exec(tail);
  if (clusterMatch && method === 'POST') {
    requireProjectConfigWrite(user, id);
    let clusterId: string;
    try {
      clusterId = decodeURIComponent(clusterMatch[1]!);
    } catch {
      return fail(400, 'review_pruning_invalid_input', 'cluster_id');
    }
    const action = clusterMatch[2] === 'confirm' ? 'confirm' : 'dismiss';
    fields(input, ['reason']);
    if (input.reason === undefined) fail(400, 'review_pruning_invalid_input', 'reason');
    const cluster = await resolveDefectCluster(store, id, clusterId, action, actorId, input.reason);
    return { repository_id: id, cluster } as unknown as Json;
  }
  if (tail === 'inspect' || tail === 'settings' || clusterMatch) return fail(405, 'method_not_allowed');
  return undefined;
}
