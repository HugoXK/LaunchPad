import { repository, type Actor } from '../../app/auth.js';
import { fail, fields, type Json } from '../../core/security.js';
import { requireProjectConfigWrite } from '../../projects/service.js';
import type { Store } from '../../storage/database.js';
import {
  confirmEscapeCandidate,
  dismissEscapeCandidate,
  overrideTightening,
  promoteTightening,
  readTighteningOverview,
  runQualityInspection,
  setTrackedCommentTarget,
} from './service.js';

export async function approvalTighteningApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
): Promise<Json | undefined> {
  const match = /^\/api\/repositories\/([^/]+)\/approval-tightening(?:\/(.*))?$/.exec(url.pathname);
  if (!match) return undefined;
  const id = match[1]!;
  const tail = match[2] ?? '';
  repository(store, user, id);
  const actorId = user.context?.principal_id ?? user.id;

  if (!tail && method === 'GET') {
    return await readTighteningOverview(store, id) as unknown as Json;
  }

  if (tail === 'inspect' && method === 'POST') {
    requireProjectConfigWrite(user, id);
    fields(input, []);
    const result = await runQualityInspection(store, id);
    store.audit(actorId, 'approval.tightening.inspected', `${id}:${result.risk_types.length}`, id);
    return result as unknown as Json;
  }

  if (tail === 'config/tracked-comment' && method === 'PUT') {
    requireProjectConfigWrite(user, id);
    fields(input, ['tracked_comment_issue']);
    if (input.tracked_comment_issue === undefined) return fail(400, 'approval_tightening_invalid_input', 'tracked_comment_issue');
    const result = await setTrackedCommentTarget(store, id, input.tracked_comment_issue, actorId);
    return { repository_id: id, ...result };
  }

  const escapeMatch = /^escapes\/([^/]+)\/(confirm|dismiss)$/.exec(tail);
  if (escapeMatch && method === 'POST') {
    requireProjectConfigWrite(user, id);
    const candidateId = decodeURIComponent(escapeMatch[1]!);
    const action = escapeMatch[2]!;
    if (action === 'confirm') {
      fields(input, ['set_id', 'reason', 'split']);
      const result = await confirmEscapeCandidate(store, id, candidateId, actorId, input);
      return result as unknown as Json;
    }
    fields(input, ['reason']);
    const result = await dismissEscapeCandidate(store, id, candidateId, actorId, input.reason);
    return { candidate: result } as unknown as Json;
  }

  const actionMatch = /^([^/]+)\/(promote|override)$/.exec(tail);
  if (actionMatch && method === 'POST') {
    requireProjectConfigWrite(user, id);
    const riskTypeId = decodeURIComponent(actionMatch[1]!);
    const action = actionMatch[2]!;
    if (action === 'promote') {
      fields(input, ['reason']);
      const reason = input.reason === undefined ? undefined : typeof input.reason === 'string' ? input.reason : fail(400, 'approval_tightening_invalid_input', 'reason');
      const state = await promoteTightening(store, id, riskTypeId, actorId, { reason });
      return { repository_id: id, state } as unknown as Json;
    }
    fields(input, ['reason']);
    const state = await overrideTightening(store, id, riskTypeId, actorId, input.reason);
    return { repository_id: id, state } as unknown as Json;
  }

  if (['inspect', 'config/tracked-comment'].includes(tail) || escapeMatch || actionMatch) return fail(405, 'method_not_allowed');
  return undefined;
}
