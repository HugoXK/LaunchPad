import { fail } from '../core/security.js';
import type { Row, Store } from '../storage/database.js';
import { taskInput } from '../storage/task-payload-blobs.js';
import { STEWARD_CAPABILITIES, type StewardCapability, type StewardRequest } from './authorizations.js';

/**
 * Where the steward marker lives in a task request's input (`kind = 'task.request'`). The marker is what makes a task a
 * steward task: a request without it is an ordinary task, whatever else its input says. Only the control plane writes it:
 * `insertTask` drops it from every task request but those its caller marked as the control plane's own (the steward
 * trigger), and the one route agents and tools use to create a task request refuses the key outright. The marker grants
 * nothing by itself: what a steward task may do is decided by `assessStewardAction`, from the ledger.
 */
export const STEWARD_TASK_MARKER = 'steward';

export interface StewardTaskMarker {
  capability: StewardCapability;
}

/** The marker of one steward task, for the control plane's own trigger to put into the task request's input. */
export function stewardTaskMarker(capability: StewardCapability): StewardTaskMarker {
  if (!STEWARD_CAPABILITIES.includes(capability)) return fail(400, 'invalid_capability');
  return { capability };
}

/** The pull request a steward task is about: the task's own repository and object. The author is read from GitHub later. */
export type StewardTaskAddress = Pick<StewardRequest, 'repository_id' | 'pr_number' | 'capability'>;

export type StewardTaskReading =
  /** Not a steward task: it runs as whatever else it is. */
  | { state: 'absent' }
  /** The input names the steward but says nothing usable. The task ends without an action; it never runs as another task. */
  | { state: 'invalid' }
  | { state: 'ready'; marker: StewardTaskMarker; address: StewardTaskAddress };

/**
 * Reads the marker of a task request. A marker counts only when it is exactly `{ capability }` with one of the steward's
 * capabilities, and the task names one pull request of one repository: anything else in the marker's place is `invalid`,
 * never a task to act on.
 */
export function readStewardTask(store: Store, task: Row): StewardTaskReading {
  if (String(task.kind ?? '') !== 'task.request') return { state: 'absent' };
  // A stored input that does not even name the marker is read no further: every ordinary request takes this way out.
  if (typeof task.input === 'string' && !task.input.includes(`"${STEWARD_TASK_MARKER}"`)) return { state: 'absent' };
  const input = taskInput(store, task.input);
  const value = input?.[STEWARD_TASK_MARKER];
  if (value === undefined) return { state: 'absent' };
  const capability = (value as { capability?: unknown } | null)?.capability;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1
      || !STEWARD_CAPABILITIES.includes(capability as StewardCapability)) return { state: 'invalid' };
  const prNumber = Number(task.object_number);
  if (!task.repository_id || !Number.isInteger(prNumber) || prNumber < 1) return { state: 'invalid' };
  return { state: 'ready', marker: { capability: capability as StewardCapability },
    address: { repository_id: String(task.repository_id), pr_number: prNumber, capability: capability as StewardCapability } };
}

/**
 * A task request's input without the steward marker, for every caller of `insertTask` that is not the steward trigger.
 * The input may already be in its stored form (JSON text), so it is read back, the key is dropped and it is stored again
 * in the same form. An input that cannot be read is left as it is: it is no task request the steward could act on.
 */
export function withoutStewardMarker(input: unknown): unknown {
  const text = typeof input === 'string';
  let parsed: unknown = input;
  if (text) {
    try { parsed = input ? JSON.parse(input) : {}; } catch { return input; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !(STEWARD_TASK_MARKER in parsed)) return input;
  const { [STEWARD_TASK_MARKER]: _marker, ...rest } = parsed as Record<string, unknown>;
  return text ? JSON.stringify(rest) : rest;
}
