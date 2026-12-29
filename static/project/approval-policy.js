// #46: the console page of one repository's approval policy change proposals. It lists the proposals, shows one with
// its difference and replay, and applies or rejects a pending one. A proposal is drafted in the management assistant,
// and the page only leads there: nothing here creates a proposal, and nothing changes the policy without an explicit
// apply. The page trusts the states the service returns; an expired or interrupted proposal is settled there before
// every read, so the page never decides on its own that a proposal has expired.

const APPROVAL_POLICY_LIST_CAP = 20;
const APPROVAL_POLICY_POLL_MS = 5000, APPROVAL_POLICY_POLL_MAX_MS = 30000;
const APPROVAL_POLICY_STATES = ['drafting', 'pending', 'applied', 'rejected', 'expired', 'failed'];
const APPROVAL_POLICY_FAILURES = ['draft_timeout', 'draft_unavailable', 'draft_invalid', 'replay_incomplete', 'replay_no_sample', 'stale_base_revision', 'apply_refused', 'interrupted'];
// The fields of a risk type the service compares; each has a label, any other field is shown by its name.
const APPROVAL_POLICY_FIELDS = ['id', 'name', 'description', 'positive_examples', 'negative_examples', 'required_approvals', 'self_approval_counts', 'ai_approval_allowed', 'required_signals', 'auto_enqueue_when_green', 'high_risk_sla_hours'];
/** The fields of a risk type that decide how its changes are approved; the confirmation of an apply repeats them for an added type. */
const APPROVAL_POLICY_GATE_FIELDS = ['required_approvals', 'self_approval_counts', 'ai_approval_allowed', 'required_signals', 'auto_enqueue_when_green'];
const APPROVAL_POLICY_LEVELS = ['zeros', 'ones', 'twos'];
const APPROVAL_POLICY_TONES = { drafting: 'info', pending: 'warning', applied: 'success', rejected: '', expired: '', failed: 'danger' };
const APPROVAL_POLICY_VIEWS = ['diff', 'replay', 'decision'];
const APPROVAL_POLICY_REFUSED_PREFIX = 'approval_policy_proposal_';
// The section drawn last. An earlier one has been replaced by the page, so it stops reading and polling.
let approvalPolicyMounted = null;

const approvalPolicyOwner = () => JSON.stringify([me?.id, me?.actor?.tenant_id, me?.actor?.principal_id]);
const approvalPolicyInstruction = proposal => String(proposal?.instruction_text ?? '').replace(/\s+/g, ' ').trim();
const approvalPolicyKnown = (values, value) => values.includes(value) ? value : null;
const approvalPolicyText = (key, vars) => t('approvalPolicy.' + key, vars);

/** The wording of a state; a state this console does not know is shown as the service wrote it. */
function approvalPolicyStateLabel(state) {
  return approvalPolicyKnown(APPROVAL_POLICY_STATES, state) ? approvalPolicyText('state.' + state) : String(state ?? '');
}

/** The wording of a failure category; a category this console does not know is shown as the service wrote it. */
function approvalPolicyFailureLabel(category) {
  return approvalPolicyKnown(APPROVAL_POLICY_FAILURES, category) ? approvalPolicyText('failure.' + category) : String(category ?? '');
}

/** What a failure category means to the person reading it. */
function approvalPolicyFailureText(category) {
  return approvalPolicyKnown(APPROVAL_POLICY_FAILURES, category) ? approvalPolicyText('failureText.' + category) : approvalPolicyText('failureText.unknown');
}

/** The wording the management assistant requires before it applies a proposal; the dialog's action repeats it. */
const approvalPolicyApplyText = number => approvalPolicyText('apply.action', { number });

function approvalPolicySourceLabel(source) {
  return source === 'console_api' || source === 'console_assistant' ? approvalPolicyText('source.' + source) : String(source ?? '');
}

function approvalPolicyFieldLabel(field) {
  return APPROVAL_POLICY_FIELDS.includes(field) ? approvalPolicyText('field.' + field) : String(field);
}

function approvalPolicyStateBadge(proposal) {
  const state = String(proposal?.state ?? '');
  const tag = badge(approvalPolicyStateLabel(state), APPROVAL_POLICY_TONES[state] ?? 'alert');
  tag.dataset.testid = 'approval-policy-state';
  tag.dataset.state = state;
  return tag;
}

function approvalPolicyFailureBadge(category) {
  const tag = badge(approvalPolicyFailureLabel(category), 'danger');
  tag.dataset.testid = 'approval-policy-failure';
  tag.dataset.category = String(category ?? '');
  return tag;
}

function approvalPolicyTime(value) {
  if (!value) return '—';
  return (typeof timestamp === 'function' && timestamp(value)) || new Date(value).toLocaleString('zh-CN');
}

/** How much time is left until `value`, in words; empty once it has passed or when it cannot be read. */
function approvalPolicyRemaining(value, now = Date.now()) {
  const ms = Date.parse(value ?? '') - now;
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return approvalPolicyText('time.minutes', { count: minutes });
  const hours = Math.round(minutes / 60);
  return hours < 24 ? approvalPolicyText('time.hours', { count: hours }) : approvalPolicyText('time.days', { count: Math.round(hours / 24) });
}

function approvalPolicyExpiryText(proposal, now = Date.now()) {
  const time = approvalPolicyTime(proposal?.expires_at), left = approvalPolicyRemaining(proposal?.expires_at, now);
  return left ? approvalPolicyText('detail.expiresWith', { time, left }) : approvalPolicyText('detail.expires', { time });
}

/** A policy value as a person reads it. Text stays as it is; lists are joined and structured values are shown as JSON. */
function approvalPolicyValueText(value) {
  if (value == null) return '—';
  if (typeof value === 'boolean') return value ? approvalPolicyText('value.yes') : approvalPolicyText('value.no');
  if (Array.isArray(value)) return value.length ? value.map(approvalPolicyValueText).join('、') : approvalPolicyText('value.emptyList');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * One row per changed field of every risk type the candidate changes; a risk type it adds or removes gives one row
 * named after it, and an added type is followed by one row per policy field the candidate carries for it, so that
 * nothing the apply will write stays out of sight. The candidate's risk types name the ones that are added.
 */
function approvalPolicyDiffRows(diff, candidate = []) {
  if (!diff || typeof diff !== 'object') return [];
  const candidates = new Map((Array.isArray(candidate) ? candidate : []).filter(type => type?.id != null).map(type => [String(type.id), type]));
  const rows = [];
  for (const id of Array.isArray(diff.added) ? diff.added : []) {
    const key = String(id), type = candidates.get(key);
    rows.push({ id: key, field: null, before: null, after: String(type?.name ?? key), kind: 'added' });
    for (const field of APPROVAL_POLICY_FIELDS) {
      if (field === 'id' || field === 'name' || !type || !Object.hasOwn(type, field)) continue;
      rows.push({ id: key, field, before: null, after: type[field], kind: 'added' });
    }
  }
  for (const id of Array.isArray(diff.removed) ? diff.removed : []) rows.push({ id: String(id), field: null, before: null, after: null, kind: 'removed' });
  for (const change of Array.isArray(diff.changed) ? diff.changed : []) {
    const fields = change?.fields && typeof change.fields === 'object' ? change.fields : {};
    for (const [field, values] of Object.entries(fields)) {
      rows.push({ id: String(change?.id ?? ''), field, before: values?.before ?? null, after: values?.after ?? null, kind: 'changed' });
    }
  }
  return rows;
}

/** The difference in a few lines, for the confirmation of an apply. */
function approvalPolicyDiffSummary(diff, candidate = []) {
  const rows = approvalPolicyDiffRows(diff, candidate);
  if (!rows.length) return [approvalPolicyText('diff.empty')];
  const lines = [], changed = new Map();
  for (const row of rows) {
    if (row.kind === 'changed') changed.set(row.id, [...(changed.get(row.id) || []), approvalPolicyFieldLabel(row.field)]);
  }
  for (const [type, fields] of changed) lines.push(approvalPolicyText('summary.changed', { type, fields: fields.join('、') }));
  const added = rows.filter(row => row.kind === 'added' && row.field == null), removed = rows.filter(row => row.kind === 'removed');
  const unnamed = [];
  for (const row of added) {
    // An added type is confirmed by the fields that decide how its changes are approved; a type without them is only named.
    const gates = rows.filter(other => other.kind === 'added' && other.id === row.id && APPROVAL_POLICY_GATE_FIELDS.includes(other.field))
      .map(other => approvalPolicyFieldLabel(other.field) + ' ' + approvalPolicyValueText(other.after));
    if (gates.length) lines.push(approvalPolicyText('summary.addedWith', { type: row.after, values: gates.join('、') }));
    else unnamed.push(row.after);
  }
  if (unnamed.length) lines.push(approvalPolicyText('summary.added', { types: unnamed.join('、') }));
  if (removed.length) lines.push(approvalPolicyText('summary.removed', { types: removed.map(row => row.id).join('、') }));
  return lines;
}

/** The replay report in words, one line per fact; a proposal that failed before its replay has none. */
function approvalPolicyReplayLines(report) {
  if (!report || typeof report !== 'object') return [approvalPolicyText('replay.none')];
  const count = value => Number.isFinite(Number(value)) ? Number(value) : 0;
  const sample = report.sample ?? {}, before = report.before ?? {}, after = report.after ?? {};
  const reverted = report.reverted ?? {}, errors = report.classifier_errors ?? {};
  const unblocked = Array.isArray(reverted.unblocked_pr_numbers) ? reverted.unblocked_pr_numbers.map(number => '#' + number) : [];
  return [
    approvalPolicyText('replay.sample', { total: count(sample.total), recent: count(sample.recent), reverted: count(sample.reverted_added) }),
    ...APPROVAL_POLICY_LEVELS.map((level, index) => approvalPolicyText('replay.level', { level: index, before: count(before[level]), after: count(after[level]) })),
    approvalPolicyText('replay.reverted', { total: count(reverted.total), blocked: count(reverted.still_blocked) }),
    approvalPolicyText('replay.unblocked', { numbers: unblocked.length ? unblocked.join('、') : approvalPolicyText('replay.noUnblocked') }),
    approvalPolicyText('replay.errors', { before: count(errors.before), after: count(errors.after) }),
    approvalPolicyText('replay.duration', { seconds: Math.round(count(report.duration_ms) / 100) / 10 }),
  ];
}

/** When to read again: a proposal being drafted changes on its own, and a pending one expires or is decided elsewhere. */
function approvalPolicyNextDelay(proposals, now = Date.now()) {
  const open = Array.isArray(proposals) ? proposals : [];
  if (open.some(proposal => proposal?.state === 'drafting')) return APPROVAL_POLICY_POLL_MS;
  const expiries = open.filter(proposal => proposal?.state === 'pending').map(proposal => Date.parse(proposal.expires_at ?? '')).filter(ms => Number.isFinite(ms));
  if (!expiries.length) return 0;
  return Math.min(APPROVAL_POLICY_POLL_MAX_MS, Math.max(APPROVAL_POLICY_POLL_MS, Math.min(...expiries) - now + 1000));
}

/** What a refused read, apply or reject means; the service names the reason in the error code. */
function approvalPolicyErrorText(error) {
  const code = String(error?.code ?? '');
  if (code === APPROVAL_POLICY_REFUSED_PREFIX + 'not_pending') return approvalPolicyText('error.not_pending');
  if (code === APPROVAL_POLICY_REFUSED_PREFIX + 'expired') return approvalPolicyText('error.expired');
  const category = code.startsWith(APPROVAL_POLICY_REFUSED_PREFIX) ? code.slice(APPROVAL_POLICY_REFUSED_PREFIX.length) : null;
  if (approvalPolicyKnown(APPROVAL_POLICY_FAILURES, category)) return approvalPolicyText('error.refused', { reason: approvalPolicyFailureText(category) });
  return typeof readErrorText === 'function' ? readErrorText(error) : String(error?.message || approvalPolicyText('error.unknown'));
}

/**
 * Account names a project administrator may read, keyed by the id the proposal records. They come from the
 * repository's member page; a read that fails leaves the ids, which is what the proposal keeps.
 */
async function approvalPolicyNames(repo, names) {
  if (names.size) return names;
  try {
    const data = await api(`/api/repositories/${encodeURIComponent(repo)}/members`);
    for (const list of Object.values(data ?? {})) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const id = item.principal_id ?? item.user_id ?? item.account_id ?? item.id;
        const name = item.principal_name ?? item.username ?? item.display_name;
        if (id != null && name) names.set(String(id), String(name));
      }
    }
  } catch { /* Names are a convenience: without them the page shows the account ids the proposal records. */ }
  return names;
}

const approvalPolicyActor = (id, names) => id == null ? '—' : names.get(String(id)) || String(id);

/** Leads to the repository's management assistant with the example instruction in its composer; nothing is sent. */
function approvalPolicyStartEntry(repo, className = '') {
  const entry = element('a', approvalPolicyText('start'), ('approval-policy-start ' + className).trim());
  entry.href = `#/projects/${encodeURIComponent(repo)}/management`;
  entry.dataset.testid = 'approval-policy-start';
  entry.addEventListener('click', async event => {
    // Without the assistant's window module the link stays a plain navigation to the assistant.
    if (typeof openManagementRequest !== 'function') return;
    event.preventDefault();
    await openManagementRequest(repo, approvalPolicyText('example'), { newConversation: true, title: approvalPolicyText('title') });
  });
  return entry;
}

function approvalPolicyCopyButton(text) {
  const copy = button(approvalPolicyText('copy'), async () => {
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); copied = true; }
    } catch { copied = false; }
    copy.textContent = copied ? approvalPolicyText('copied') : approvalPolicyText('copyFailed');
  }, 'quiet');
  copy.dataset.testid = 'approval-policy-copy';
  return copy;
}

/** The standing introduction: where a proposal comes from, an instruction to copy, and the way to the assistant. */
function approvalPolicyIntro(repo) {
  const intro = element('div', '', 'approval-policy-intro'), sample = element('div', '', 'approval-policy-sample');
  intro.dataset.testid = 'approval-policy-intro';
  sample.append(element('span', approvalPolicyText('exampleLabel'), 'approval-policy-sample-label'), element('code', approvalPolicyText('example'), 'approval-policy-example'), approvalPolicyCopyButton(approvalPolicyText('example')));
  intro.append(element('p', approvalPolicyText('intro')), sample, approvalPolicyStartEntry(repo));
  return intro;
}

function approvalPolicyList(proposals, repo, names) {
  const list = element('div', '', 'approval-policy-list');
  list.dataset.testid = 'approval-policy-list';
  if (!proposals.length) {
    const empty = card(approvalPolicyText('list.emptyTitle'));
    empty.dataset.testid = 'approval-policy-empty';
    empty.append(note(approvalPolicyText('list.empty')), approvalPolicyStartEntry(repo, 'approval-policy-start-empty'));
    list.append(empty);
    return list;
  }
  const rows = element('ul', '', 'approval-policy-rows');
  for (const proposal of proposals) {
    const state = String(proposal?.state ?? ''), number = String(proposal?.proposal_number ?? '');
    const link = element('a', '', 'approval-policy-row-link');
    link.href = `#/projects/${encodeURIComponent(repo)}/approval-policy?proposal=${encodeURIComponent(String(proposal?.id ?? ''))}`;
    link.dataset.testid = 'approval-policy-row';
    link.dataset.state = state;
    const head = element('span', '', 'approval-policy-row-head'), facts = element('span', '', 'approval-policy-row-facts'), times = element('span', '', 'approval-policy-times');
    head.append(element('span', '#' + number, 'approval-policy-number'), approvalPolicyStateBadge(proposal), element('span', approvalPolicySourceLabel(proposal?.source), 'approval-policy-source'));
    if (state === 'failed' && proposal?.failure_category) head.append(approvalPolicyFailureBadge(proposal.failure_category));
    facts.append(element('span', approvalPolicyInstruction(proposal).slice(0, 80) || approvalPolicyText('list.noInstruction'), 'approval-policy-instruction'));
    if (state === 'drafting') times.append(element('span', approvalPolicyText('list.drafting')));
    else {
      times.append(element('span', approvalPolicyText('detail.created', { time: approvalPolicyTime(proposal?.created_at) })));
      if (state === 'pending') times.append(element('span', approvalPolicyExpiryText(proposal)));
      else if (proposal?.decided_at && state !== 'expired') {
        times.append(element('span', proposal?.decided_by
          ? approvalPolicyText('detail.decided', { who: approvalPolicyActor(proposal.decided_by, names), time: approvalPolicyTime(proposal.decided_at) })
          : approvalPolicyText('detail.endedAt', { time: approvalPolicyTime(proposal.decided_at) })));
      }
    }
    facts.append(times);
    link.append(head, facts);
    const row = element('li', '', 'approval-policy-row');
    row.append(link);
    rows.append(row);
  }
  list.append(note(approvalPolicyText('list.cap', { count: APPROVAL_POLICY_LIST_CAP })), rows);
  return list;
}

function approvalPolicyFact(term, value, testid) {
  const row = element('div', '', 'approval-policy-fact'), cell = element('dd', value);
  if (testid) cell.dataset.testid = testid;
  row.append(element('dt', term), cell);
  return row;
}

function approvalPolicyDiffPanel(proposal) {
  const panel = element('div', '', 'approval-policy-panel'), rows = approvalPolicyDiffRows(proposal?.diff, proposal?.candidate_risk_types);
  panel.dataset.testid = 'approval-policy-diff';
  if (!rows.length) { panel.append(note(approvalPolicyText('diff.empty'))); return panel; }
  const table = element('table', '', 'approval-policy-table'), head = element('tr', '', ''), body = element('tbody', '', '');
  for (const label of ['type', 'field', 'before', 'after']) head.append(element('th', approvalPolicyText('diff.' + label)));
  for (const row of rows) {
    const cells = element('tr', '', ''), whole = row.field == null;
    cells.append(
      element('td', row.id),
      element('td', whole ? '—' : approvalPolicyFieldLabel(row.field)),
      element('td', whole && row.kind === 'added' ? approvalPolicyText('diff.added') : row.kind === 'removed' ? String(row.id) : approvalPolicyValueText(row.before)),
      element('td', row.kind === 'removed' ? approvalPolicyText('diff.removed') : whole && row.kind === 'added' ? row.after : approvalPolicyValueText(row.after)),
    );
    body.append(cells);
  }
  const header = element('thead', '', '');
  header.append(head);
  table.append(header, body);
  panel.append(table);
  return panel;
}

function approvalPolicyReplayPanel(report) {
  const panel = element('div', '', 'approval-policy-panel'), lines = element('ul', '', 'approval-policy-replay');
  panel.dataset.testid = 'approval-policy-replay';
  if (!report) { panel.append(note(approvalPolicyText('replay.none'))); return panel; }
  for (const line of approvalPolicyReplayLines(report)) lines.append(element('li', line));
  panel.append(lines);
  return panel;
}

/** How the proposal ended or what it waits for, and the way back to the assistant when another proposal makes sense. */
function approvalPolicyDecisionPanel(proposal, repo) {
  const state = String(proposal?.state ?? ''), panel = element('div', '', 'approval-policy-panel');
  panel.dataset.testid = 'approval-policy-decision';
  if (state === 'failed') panel.append(approvalPolicyFailureBadge(proposal?.failure_category), note(approvalPolicyFailureText(proposal?.failure_category)));
  if (approvalPolicyKnown(APPROVAL_POLICY_STATES, state)) panel.append(note(approvalPolicyText('stateNote.' + state)));
  if (['rejected', 'expired', 'failed'].includes(state)) panel.append(approvalPolicyStartEntry(repo, 'approval-policy-start-again'));
  return panel;
}

function approvalPolicyDetail(proposal, { repo, base, names, view, canConfigure, onApply, onReject }) {
  const state = String(proposal?.state ?? ''), number = String(proposal?.proposal_number ?? ''), id = encodeURIComponent(String(proposal?.id ?? ''));
  const wrap = element('div', '', 'approval-policy-detail'), head = card(approvalPolicyText('detail.title', { number })), facts = element('dl', '', 'approval-policy-facts');
  const actions = element('div', '', 'approval-policy-actions'), back = element('a', approvalPolicyText('detail.back'), 'approval-policy-back');
  wrap.dataset.testid = 'approval-policy-detail';
  head.dataset.testid = 'approval-policy-head';
  back.href = base;
  back.dataset.testid = 'approval-policy-back';
  head.append(approvalPolicyStateBadge(proposal));
  if (state === 'failed') head.append(approvalPolicyFailureBadge(proposal?.failure_category));
  facts.append(
    approvalPolicyFact(approvalPolicyText('detail.instruction'), approvalPolicyInstruction(proposal), 'approval-policy-instruction'),
    approvalPolicyFact(approvalPolicyText('detail.source'), approvalPolicySourceLabel(proposal?.source)),
    approvalPolicyFact(approvalPolicyText('detail.createdLabel'), approvalPolicyText('detail.createdValue', { time: approvalPolicyTime(proposal?.created_at), who: approvalPolicyActor(proposal?.requested_by, names) })),
    approvalPolicyFact(approvalPolicyText('detail.baseRevision'), String(proposal?.base_revision ?? '')),
  );
  if (state === 'pending') facts.append(approvalPolicyFact(approvalPolicyText('detail.expiresLabel'), approvalPolicyExpiryText(proposal)));
  if (proposal?.applied_revision != null) facts.append(approvalPolicyFact(approvalPolicyText('detail.appliedRevision'), String(proposal.applied_revision)));
  if (proposal?.decided_at && state !== 'expired') {
    const ended = proposal?.decided_by
      ? approvalPolicyText('detail.decided', { who: approvalPolicyActor(proposal.decided_by, names), time: approvalPolicyTime(proposal.decided_at) })
      : approvalPolicyTime(proposal.decided_at);
    facts.append(approvalPolicyFact(approvalPolicyText(proposal?.decided_by ? 'detail.decidedBy' : 'detail.endedAtLabel'), ended));
  }
  head.append(facts);
  if (state === 'pending' && canConfigure) {
    const apply = button(approvalPolicyApplyText(number), onApply), reject = button(approvalPolicyText('reject.action'), onReject);
    apply.dataset.testid = 'approval-policy-apply';
    reject.dataset.testid = 'approval-policy-reject';
    actions.append(apply, reject);
  }
  head.append(actions);
  wrap.append(back, head);
  if (state === 'drafting') { head.append(note(approvalPolicyText('stateNote.drafting'))); return wrap; }
  const tabs = typeof projectSubTabs === 'function'
    ? projectSubTabs(approvalPolicyText('detail.tabs'), APPROVAL_POLICY_VIEWS.map(name => ({ key: name, label: approvalPolicyText('detail.tab.' + name), href: `${base}?proposal=${id}${name === 'diff' ? '' : '&view=' + name}`, testId: 'approval-policy-tab-' + name })), view)
    : element('div', '', '');
  const panel = view === 'replay' ? approvalPolicyReplayPanel(proposal?.replay_report) : view === 'decision' ? approvalPolicyDecisionPanel(proposal, repo) : approvalPolicyDiffPanel(proposal);
  wrap.append(tabs, panel);
  return wrap;
}

/** The settings category "审批策略" of a project: the list of the repository's proposals, or one proposal's detail. */
function approvalPolicySection() {
  const repo = current.id, base = `#/projects/${encodeURIComponent(repo)}/approval-policy`, endpoint = `/api/repositories/${repo}/approval-policy/proposals`;
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const selected = params.get('proposal') || '', view = APPROVAL_POLICY_VIEWS.includes(params.get('view')) ? params.get('view') : 'diff';
  const root = element('section', '', 'approval-policy'), status = element('div', '', 'approval-policy-status'), body = element('div', '', 'approval-policy-body');
  root.setAttribute('aria-label', approvalPolicyText('title'));
  root.dataset.testid = 'approval-policy';
  status.setAttribute('role', 'alert');
  approvalPolicyMounted = root;
  root.append(approvalPolicyIntro(repo), status, body);
  const owner = approvalPolicyOwner(), names = new Map(), canConfigure = current.canConfigure !== false;
  let epoch = 0, timer = null, delay = 0, busy = false, shown = null, retrying = false;
  // The section on screen: the one drawn last, still in the document, and the page still shows this section of this
  // repository to the same person. Once the person has left the page, nothing here reads again.
  const mounted = () => approvalPolicyMounted === root && root.isConnected !== false && approvalPolicyOwner() === owner && current?.id === repo && current.section === 'approval-policy';
  // A read that belongs to an earlier visit, to another repository or to a section the page has replaced is dropped.
  const live = token => mounted() && token === epoch;
  const stop = () => { clearTimeout(timer); timer = null; };
  const schedule = proposals => {
    stop();
    const wait = approvalPolicyNextDelay(proposals);
    if (wait) timer = setTimeout(() => { timer = null; if (mounted()) void load(false); }, wait);
  };
  const announce = (text, { retry = false, success = false } = {}) => {
    status.replaceChildren(element('p', text, success ? 'view-success' : 'view-error'));
    if (retry) status.append(button(approvalPolicyText('retry'), () => void load(true), 'quiet'));
  };
  async function load(clear = true) {
    const token = ++epoch, naming = approvalPolicyNames(repo, names);
    stop();
    if (clear) { status.replaceChildren(); body.replaceChildren(note(approvalPolicyText('loading'))); }
    try {
      const detail = selected ? await api(`${endpoint}/${encodeURIComponent(selected)}`) : null;
      const proposals = detail ? [detail] : (await api(endpoint))?.proposals ?? [];
      await naming;
      if (!live(token)) return;
      if (retrying) { retrying = false; status.replaceChildren(); }
      shown = detail || null;
      body.replaceChildren(detail ? approvalPolicyDetail(detail, { repo, base, names, view, canConfigure, onApply: apply, onReject: reject }) : approvalPolicyList(proposals, repo, names));
      schedule(proposals);
    } catch (error) {
      if (!live(token)) return;
      // A read that answers 401, 403 or 404 answers the same however often it is asked; anything else may clear.
      const verdict = typeof pollAfterError === 'function' ? pollAfterError(error, delay) : { terminal: true, delay: 0 };
      if (verdict.terminal) { delay = 0; announce(approvalPolicyText('read.failed', { reason: approvalPolicyErrorText(error) }), { retry: true }); return; }
      delay = verdict.delay;
      retrying = true;
      announce(approvalPolicyText('retrying'));
      timer = setTimeout(() => { timer = null; if (mounted()) void load(false); }, delay);
    }
  }
  // A confirmation is about the proposal the page showed when it asked for it. The reads made while the person decides
  // do not cancel it; whether the proposal may still be applied or rejected is for the service to answer.
  const showing = proposal => mounted() && shown?.id === proposal?.id;
  // An action confirms first, then tells the person how the service answered and reads the proposal again.
  const run = action => async () => {
    if (busy) return;
    busy = true;
    try { await action(); }
    catch (error) { if (mounted()) { announce(approvalPolicyErrorText(error)); await load(false); } }
    finally { busy = false; }
  };
  const apply = run(async () => {
    const proposal = shown;
    const confirmed = typeof askConfirm === 'function' && await askConfirm({
      title: approvalPolicyText('apply.title', { number: String(proposal?.proposal_number ?? '') }),
      body: [...approvalPolicyDiffSummary(proposal?.diff, proposal?.candidate_risk_types), ...approvalPolicyReplayLines(proposal?.replay_report), approvalPolicyText('apply.note')],
      action: approvalPolicyApplyText(String(proposal?.proposal_number ?? '')),
    });
    if (!confirmed || !showing(proposal)) return;
    await api(`${endpoint}/${encodeURIComponent(String(proposal?.id ?? ''))}/apply`, 'POST', {});
    announce(approvalPolicyText('apply.done', { number: String(proposal?.proposal_number ?? '') }), { success: true });
    await load(false);
  });
  const reject = run(async () => {
    const proposal = shown;
    const confirmed = typeof askConfirm === 'function' && await askConfirm({ title: approvalPolicyText('reject.title', { number: String(proposal?.proposal_number ?? '') }), body: [approvalPolicyText('reject.body')], action: approvalPolicyText('reject.action') });
    if (!confirmed || !showing(proposal)) return;
    await api(`${endpoint}/${encodeURIComponent(String(proposal?.id ?? ''))}/reject`, 'POST', {});
    announce(approvalPolicyText('reject.done', { number: String(proposal?.proposal_number ?? '') }), { success: true });
    await load(false);
  });
  void load(true);
  return [root];
}
