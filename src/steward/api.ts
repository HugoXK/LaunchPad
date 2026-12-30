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
 * A consent belongs to the person's GitHub identity, because that is what the author of a pull request is known by. Only
 * an active GitHub identity can give a consent. A consent already given stays in force while the identity is bound, so
 * the person can still see it and withdraw it while the identity is `pending_verification`; unbinding the identity ends
 * the consent with it (`revokeIdentityRows`). A consent lets a person do nothing in a repository: it only lets the steward
 * help with the person's own pull requests, and only where the project switched it on.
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
  // A consent is in force as long as its identity is bound, so it must stay visible and withdrawable while the identity
  // is `pending_verification`. Only giving a consent takes an identity that is `active`.
  const boundGithubUserId = github && (github.status === 'active' || github.status === 'pending_verification') ? github.github_user_id : null;

  if (path === COLLECTION && method === 'GET') {
    const authorizations = boundGithubUserId ? await listStewardAuthorizations(store.pg.sql, boundGithubUserId) : [];
    return { status: 200, body: { authorizations } };
  }

  if (path === COLLECTION && method === 'POST') {
    fields(input, ['repository_id', 'capabilities']);
    if (github?.status !== 'active') return fail(409, 'github_identity_required');
    const githubUserId = github.github_user_id;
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
    // A repository id that is not a valid path segment is a bad request, like on the other routes, and never reaches the database.
    let repositoryId: string;
    try { repositoryId = decodeURIComponent(member[1]!); } catch { return fail(400, 'invalid_repository_id'); }
    if (repositoryId.includes('\0')) return fail(400, 'invalid_repository_id');
    const revoked = boundGithubUserId ? await revokeStewardAuthorization(store.pg.sql, boundGithubUserId, repositoryId) : false;
    if (revoked) store.audit(principalId, 'steward_authorization.revoke', repositoryId, repositoryId);
    return { status: 200, body: { repository_id: repositoryId, revoked } };
  }

  return fail(405, 'method_not_allowed');
}
