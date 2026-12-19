import { repository, type Actor } from '../app/auth.js';
import { fail, fields, type Json } from '../core/security.js';
import { requireProjectConfigWrite } from '../projects/service.js';
import type { Store } from '../storage/database.js';
import { evaluateApproval } from './engine.js';
import { readEffectiveApprovalPolicy } from './tightening/storage.js';
import { APPROVAL_POLICY_DEFINITIONS_VERSION, type ApprovalActor } from './types.js';
import {
  listApprovalPolicyRevisions,
  readApprovalPolicy,
  readApprovalPolicyRevision,
  rollbackApprovalPolicy,
  saveApprovalPolicy,
} from './storage.js';

const MAX_EVALUATE_FILES = 5000;
const MAX_EVALUATE_APPROVALS = 50;
const MAX_EVALUATE_SIGNALS = 32;

function invalidInput(field: string): never {
  return fail(400, 'approval_policy_invalid_input', field);
}

function revisionNotFound(): never {
  return fail(404, 'approval_policy_revision_not_found');
}

function stringList(value: unknown, field: string, maxItems: number, maxChars: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return invalidInput(field);
  if (value.length > maxItems) return invalidInput(field);
  return value.map((item): string => {
    if (typeof item !== 'string' || !item.trim() || item.length > maxChars || item.includes('\0')) {
      return invalidInput(field);
    }
    return item;
  });
}

function parseEvaluateInput(input: Json) {
  fields(input, ['files', 'matched_risk_type_ids', 'classifier_error', 'policy_changed', 'approvals', 'signals', 'author']);
  const files = stringList(input.files, 'files', MAX_EVALUATE_FILES, 500);
  const matchedRiskTypeIds = stringList(input.matched_risk_type_ids, 'matched_risk_type_ids', 50, 80);
  const signals = stringList(input.signals, 'signals', MAX_EVALUATE_SIGNALS, 64);
  const classifierError = input.classifier_error === true;
  const policyChanged = input.policy_changed === true;
  if (input.classifier_error !== undefined && typeof input.classifier_error !== 'boolean') invalidInput('classifier_error');
  if (input.policy_changed !== undefined && typeof input.policy_changed !== 'boolean') invalidInput('policy_changed');
  let author: string | undefined;
  if (input.author !== undefined) {
    if (typeof input.author !== 'string' || !input.author.trim() || input.author.length > 100) invalidInput('author');
    author = input.author;
  }
  const approvals: ApprovalActor[] = [];
  if (input.approvals !== undefined) {
    if (!Array.isArray(input.approvals) || input.approvals.length > MAX_EVALUATE_APPROVALS) invalidInput('approvals');
    for (const [index, raw] of input.approvals.entries()) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalidInput(`approvals[${index}]`);
      const actor = raw as Record<string, unknown>;
      fields(actor, ['login', 'id', 'kind', 'is_maintainer', 'is_author', 'state']);
      if (actor.kind !== 'human' && actor.kind !== 'ai' && actor.kind !== 'bot') invalidInput(`approvals[${index}].kind`);
      if (actor.login !== undefined && (typeof actor.login !== 'string' || actor.login.length > 100)) invalidInput(`approvals[${index}].login`);
      if (actor.id !== undefined && (typeof actor.id !== 'string' || actor.id.length > 100)) invalidInput(`approvals[${index}].id`);
      if (actor.is_maintainer !== undefined && typeof actor.is_maintainer !== 'boolean') invalidInput(`approvals[${index}].is_maintainer`);
      if (actor.is_author !== undefined && typeof actor.is_author !== 'boolean') invalidInput(`approvals[${index}].is_author`);
      if (actor.state !== undefined && !['approved', 'changes_requested', 'commented', 'dismissed'].includes(String(actor.state))) {
        invalidInput(`approvals[${index}].state`);
      }
      approvals.push({
        login: actor.login as string | undefined,
        id: actor.id as string | undefined,
        kind: actor.kind as ApprovalActor['kind'],
        is_maintainer: actor.is_maintainer as boolean | undefined,
        is_author: actor.is_author as boolean | undefined,
        state: actor.state as ApprovalActor['state'],
      });
    }
  }
  return { files, matched_risk_type_ids: matchedRiskTypeIds, classifier_error: classifierError, policy_changed: policyChanged, approvals, signals, author };
}

/**
 * Control-plane approval policy APIs (#46 slice 1): versioned policy storage, rollback, and deterministic dry-run risk
 * tiering. No console UI or management-assistant tooling is wired to these endpoints yet, and no script enforces them.
 */
export async function approvalPolicyApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
): Promise<Json | undefined> {
  const match = /^\/api\/repositories\/([^/]+)\/approval-policy(\/(?:revisions(?:\/[1-9]\d*)?|rollback|evaluate))?$/.exec(url.pathname);
  if (!match) return undefined;
  const id = match[1]!;
  const tail = match[2] || '';
  repository(store, user, id);
  const actorId = user.context?.principal_id ?? user.id;

  if (!tail && method === 'GET') {
    const stored = await readApprovalPolicy(store, id);
    return { ...stored, definitions_version: APPROVAL_POLICY_DEFINITIONS_VERSION };
  }

  if (!tail && method === 'PUT') {
    requireProjectConfigWrite(user, id);
    fields(input, ['document', 'change_note']);
    if (input.document === undefined) fail(400, 'approval_policy_invalid', undefined, { errors: ['document is required'] });
    const saved = await saveApprovalPolicy(store, id, input.document, actorId, input.change_note);
    store.audit(user.id, 'repository.approval_policy.updated', `${id}#${saved.revision}`, id);
    const stored = await readApprovalPolicy(store, id);
    return { ...stored, definitions_version: APPROVAL_POLICY_DEFINITIONS_VERSION };
  }

  if (tail === '/revisions' && method === 'GET') {
    const stored = await readApprovalPolicy(store, id);
    return {
      repository_id: id,
      definitions_version: APPROVAL_POLICY_DEFINITIONS_VERSION,
      active_revision: stored.active_revision,
      revisions: await listApprovalPolicyRevisions(store, id),
    };
  }

  const revisionMatch = /^\/revisions\/([1-9]\d*)$/.exec(tail);
  if (revisionMatch && method === 'GET') {
    const revision = await readApprovalPolicyRevision(store, id, Number(revisionMatch[1]));
    if (!revision) revisionNotFound();
    return { definitions_version: APPROVAL_POLICY_DEFINITIONS_VERSION, ...revision };
  }

  if (tail === '/rollback' && method === 'POST') {
    requireProjectConfigWrite(user, id);
    fields(input, ['revision', 'change_note']);
    const target = input.revision;
    if (typeof target !== 'number' || !Number.isSafeInteger(target) || target < 1) invalidInput('revision');
    const rolled = await rollbackApprovalPolicy(store, id, target, actorId, input.change_note);
    if (!rolled) revisionNotFound();
    store.audit(user.id, 'repository.approval_policy.rolled_back', `${id}#${rolled.revision}<-${rolled.rolled_back_from}`, id);
    const stored = await readApprovalPolicy(store, id);
    return {
      ...stored,
      definitions_version: APPROVAL_POLICY_DEFINITIONS_VERSION,
      revision: rolled.revision,
      rolled_back_from: rolled.rolled_back_from,
    };
  }

  if (tail === '/evaluate' && method === 'POST') {
    const evaluateInput = parseEvaluateInput(input);
    const { base, effective, enforced_risk_types } = await readEffectiveApprovalPolicy(store, id);
    const evaluation = evaluateApproval(effective, evaluateInput);
    return {
      repository_id: id,
      active_revision: base.active_revision,
      policy_source: base.source,
      enforced_risk_types,
      ...evaluation,
    };
  }

  return fail(405, 'method_not_allowed');
}
