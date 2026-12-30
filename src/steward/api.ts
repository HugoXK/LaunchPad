import type { Actor } from '../app/auth.js';
import { fail, fields, type Json } from '../core/security.js';
import { resolvePersonalIdentityByPrincipal } from '../identity/personal-identity.js';
import type { Store } from '../storage/database.js';
import {
  STEWARD_CAPABILITIES,
  type StewardCapability,
  listStewardAuthorizations,
  revokeStewardAuthorization,
  saveStewardAuthorization,
} from './authorizations.js';

const COLLECTION = '/api/me/steward-authorizations';
const MEMBER = /^\/api\/me\/steward-authorizations\/([^/]+)$/;

/**
 * A person's own consent to the steward, on `/api/me/steward-authorizations`:
 * - `GET` lists the consents of the signed-in person.
 * - `POST { repository_id, capabilities }` consents to exactly those capabilities on that repository. The capabilities
 *   it does not name are withdrawn there.
 * - `DELETE /{repository_id}` withdraws every consent on that repository. It takes effect before the steward's next write.
 *
 * A consent belongs to the person's GitHub identity, because that is what the author of a pull request is known by. A
 * person without an active GitHub identity has no consents and cannot give one. A consent lets a person do nothing in a
 * repository: it only lets the steward help with the person's own pull requests, and only where the project switched it on.
 */
export async function stewardAuthorizationApi(
  store: Store,
  actor: Actor,
  method: string,
  url: URL,
  input: Json,
): Promise<{ status: number; body: Json } | null> {
  const path = url.pathname;
  if (path !== COLLECTION && !MEMBER.test(path)) return null;
  const principalId = actor.context?.principal_id || actor.id;
  const github = resolvePersonalIdentityByPrincipal(store, principalId)?.github;
  const githubUserId = github?.status === 'active' ? github.github_user_id : null;

  if (path === COLLECTION && method === 'GET') {
    const authorizations = githubUserId ? await listStewardAuthorizations(store.pg.sql, githubUserId) : [];
    return { status: 200, body: { authorizations } };
  }

  if (path === COLLECTION && method === 'POST') {
    fields(input, ['repository_id', 'capabilities']);
    if (!githubUserId) return fail(409, 'github_identity_required');
    const repositoryId = typeof input.repository_id === 'string' ? input.repository_id.trim() : '';
    if (!repositoryId) return fail(400, 'invalid_repository_id');
    const capabilities = input.capabilities;
    if (!Array.isArray(capabilities) || !capabilities.length
      || capabilities.some(capability => !STEWARD_CAPABILITIES.includes(capability as StewardCapability))) return fail(400, 'invalid_capabilities');
    const [repository] = await store.pg.sql`SELECT id FROM repositories WHERE id = ${repositoryId}`;
    if (!repository) return fail(404, 'repository_not_found');
    const authorization = await saveStewardAuthorization(store.pg.sql, {
      github_user_id: githubUserId, repository_id: repositoryId, capabilities: capabilities as StewardCapability[], updated_by: principalId,
    });
    store.audit(principalId, 'steward_authorization.save', repositoryId, repositoryId);
    return { status: 200, body: { authorization } };
  }

  const member = MEMBER.exec(path);
  if (member && method === 'DELETE') {
    const repositoryId = decodeURIComponent(member[1]!);
    const revoked = githubUserId ? await revokeStewardAuthorization(store.pg.sql, githubUserId, repositoryId) : false;
    if (revoked) store.audit(principalId, 'steward_authorization.revoke', repositoryId, repositoryId);
    return { status: 200, body: { repository_id: repositoryId, revoked } };
  }

  return fail(405, 'method_not_allowed');
}
