// Plan-first checkpoint panel (#50 S4): shows the server's whitelisted plan summary, risk assessment and waiting
// state on the task detail page, and sends confirm / adjust / cancel to POST /api/tasks/:id/plan-first. Actions
// are offered only while the backend accepts a decision (waiting_coordination + plan_first_confirmation, or
// needs_help + plan_first_confirmation/plan_first_timeout); waiting park states never continue on their own.
const planFirstStatusLabels = {
  awaiting_confirmation: ['等待人工确认', 'warning'],
  needs_decision: ['确认超时 · 需人工决定', 'danger'],
  adjustment_requested: ['已请求调整方案', 'info'],
  accepted: ['方案已通过', 'success'],
  submitted: ['方案已提交', 'info'],
  cancelled: ['方案已取消', 'danger'],
};
const planFirstStatusNotes = {
  awaiting_confirmation: '计划达到高风险阈值，正在等待人工确认、调整或取消。等待期间任务不会自动继续；确认、调整或取消前不会修改代码或产生外部状态变更。',
  needs_decision: '方案确认等待已超过 30 分钟，任务已转为需人工决定，不会自动确认或继续运行。请确认、调整或取消方案。',
  adjustment_requested: '已提交调整说明，任务将重新排队按说明提交修订方案；修订计划提交并获确认前仍不会修改代码。',
  accepted: '方案已通过，任务将继续执行。',
  submitted: '方案已提交（透明直通模式，任务会自动继续）。',
  cancelled: '任务已按取消方案的决定结束。',
};
let planFirstView = { key: '', adjustOpen: false, draft: '', error: '', notice: '', busy: false };
let planFirstLast = null;

function resetTaskPlanFirst() {
  planFirstView = { key: '', adjustOpen: false, draft: '', error: '', notice: '', busy: false };
  planFirstLast = null;
}

function planFirstAwaiting(task) {
  const status = task?.status, code = task?.error_code;
  return (status === 'waiting_coordination' && code === 'plan_first_confirmation')
    || (status === 'needs_help' && (code === 'plan_first_confirmation' || code === 'plan_first_timeout'));
}

function planFirstErrorText(err) {
  const code = err?.code;
  if (code === 'plan_first_adjustment_required') return '请填写调整说明后再提交。';
  if (code === 'invalid_plan_first_instruction') return '调整说明不能为空且不能超过 16000 字。';
  if (code === 'invalid_plan_first_action') return '不支持的方案操作，请刷新任务后重试。';
  if (code === 'task_not_awaiting_plan') return '任务已不在等待方案确认状态，已刷新最新状态。';
  if (err?.status === 400) return '请求参数无效，请检查后重试。';
  if (err?.status === 401) return '登录已过期，请重新登录后再操作。';
  if (err?.status === 403) return '当前账号无权处理该任务的方案确认。';
  if (err?.status === 404) return '任务不存在或不在当前项目范围内。';
  if (err?.status === 409) return '任务已不在等待方案确认状态，已刷新最新状态。';
  return typeof readErrorText === 'function' ? readErrorText(err) : (err?.message || '操作失败');
}

async function planFirstDecide(action, instruction) {
  if (planFirstView.busy || !planFirstView.key) return;
  const id = planFirstView.key;
  planFirstView.busy = true;
  planFirstView.error = '';
  planFirstView.notice = '';
  const render = () => {
    if (planFirstLast) renderTaskPlanFirst(planFirstLast.progress, planFirstLast.task, planFirstLast.options);
  };
  render();
  try {
    const body = action === 'adjust' ? { action, instruction } : { action };
    await api('/api/tasks/' + encodeURIComponent(id) + '/plan-first', 'POST', body);
    planFirstView.adjustOpen = false;
    planFirstView.draft = '';
    planFirstView.notice = action === 'confirm' ? '已确认方案，任务将重新排队继续执行。'
      : action === 'adjust' ? '已提交调整说明，任务将重新排队修订方案。' : '已取消任务。';
  } catch (err) {
    planFirstView.error = planFirstErrorText(err);
  } finally {
    planFirstView.busy = false;
    render();
  }
  if (typeof refreshTask === 'function') await refreshTask();
}

function renderTaskPlanFirst(progress, task, options = {}) {
  const host = typeof $ === 'function' ? $('task-plan-first') : null;
  if (!host) return;
  const state = progress?.plan_first;
  if (!state) {
    host.hidden = true;
    host.replaceChildren();
    host.dataset.signature = '';
    planFirstLast = null;
    return;
  }
  const id = String(task?.id || progress?.task_id || '');
  if (planFirstView.key !== id) planFirstView = { key: id, adjustOpen: false, draft: '', error: '', notice: '', busy: false };
  planFirstLast = { progress, task, options };
  const canManage = options.canManage !== false;
  const awaiting = planFirstAwaiting(task);
  const signature = JSON.stringify([id, state, task?.status, task?.error_code, canManage, awaiting, planFirstView.adjustOpen, planFirstView.busy, planFirstView.error, planFirstView.notice]);
  host.hidden = false;
  if (host.dataset.signature === signature) return;
  host.dataset.signature = signature;
  host.replaceChildren();

  const head = element('div', '', 'task-plan-first-head');
  head.append(element('h3', '方案对齐检查点', 'task-plan-first-title'));
  const meta = element('div', '', 'task-plan-first-meta');
  const [statusLabel, tone] = planFirstStatusLabels[state.status] || [state.status || '状态未知', ''];
  meta.append(badge(statusLabel, tone));
  meta.append(badge(state.mode === 'confirm' ? '高风险先确认' : '透明直通', 'info'));
  if (state.assessment?.high_risk) meta.append(badge('高风险', 'danger'));
  else if (state.assessment) meta.append(badge('低风险', 'success'));
  if (state.timeout_at && (state.status === 'awaiting_confirmation' || state.status === 'needs_decision')) {
    meta.append(element('span', '确认截止 ' + timestamp(state.timeout_at), 'muted'));
  }
  head.append(meta);
  host.append(head);

  const status = element('p', planFirstStatusNotes[state.status] || '方案检查点状态已记录。', 'task-plan-first-status');
  status.dataset.testid = 'task-plan-first-status';
  host.append(status);

  if (state.adjustment) {
    const adjustment = element('p', '调整说明：' + state.adjustment, 'task-plan-first-adjustment');
    adjustment.dataset.testid = 'task-plan-first-adjustment';
    host.append(adjustment);
  }

  const plan = state.plan || {};
  const assessment = state.assessment || {};
  const planBox = element('div', '', 'task-plan-first-plan');
  planBox.dataset.testid = 'task-plan-first-plan';
  const addRow = (label, value) => {
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) return;
    const row = element('div', '', 'task-plan-first-row');
    row.append(element('span', label, 'task-plan-first-key'));
    if (Array.isArray(value)) {
      const list = element('ul', '', 'task-plan-first-list');
      for (const item of value) list.append(element('li', String(item)));
      row.append(list);
    } else row.append(element('span', String(value), 'task-plan-first-value'));
    planBox.append(row);
  };
  addRow('目标理解', plan.understanding);
  if (plan.files?.length) {
    const row = element('div', '', 'task-plan-first-row');
    row.append(element('span', '拟改文件', 'task-plan-first-key'));
    const list = element('ul', '', 'task-plan-first-files');
    for (const file of plan.files) {
      const item = element('li', '');
      item.append(element('code', file));
      list.append(item);
    }
    row.append(list);
    planBox.append(row);
  }
  addRow('预计改动行数', typeof plan.estimated_changed_lines === 'number' ? `${plan.estimated_changed_lines} 行` : '');
  addRow('风险原因', assessment.reasons);
  addRow('验证计划', plan.verification);
  addRow('关键假设', plan.assumptions);
  addRow('不确定点', plan.uncertainties);
  if (plan.estimated_changed_lines !== undefined || assessment.changed_files !== undefined) {
    const assessmentText = `风险评估：${assessment.high_risk ? '高风险' : '非高风险'} · 拟改 ${assessment.changed_files ?? plan.files?.length ?? 0} 个文件 · 预计 ${assessment.estimated_changed_lines ?? plan.estimated_changed_lines ?? 0} 行`;
    const assessmentRow = element('p', assessmentText, 'muted task-plan-first-assessment');
    assessmentRow.dataset.testid = 'task-plan-first-assessment';
    planBox.prepend(assessmentRow);
  }
  host.append(planBox);

  if (planFirstView.error) {
    const error = element('p', planFirstView.error, 'view-error task-plan-first-feedback');
    error.dataset.testid = 'task-plan-first-error';
    error.setAttribute('role', 'alert');
    host.append(error);
  }
  if (planFirstView.notice) {
    const notice = element('p', planFirstView.notice, 'task-plan-first-feedback task-plan-first-notice');
    notice.dataset.testid = 'task-plan-first-notice';
    notice.setAttribute('role', 'status');
    host.append(notice);
  }

  if (!awaiting) {
    if (canManage === false && state.status === 'awaiting_confirmation') {
      const note = element('p', '当前账号只读，无法处理方案确认；请由具备任务管理权限的成员操作。', 'muted');
      note.dataset.testid = 'task-plan-first-readonly';
      host.append(note);
    }
    return;
  }
  if (!canManage) {
    const note = element('p', '当前账号只读，无法处理方案确认；请由具备任务管理权限的成员操作。', 'muted');
    note.dataset.testid = 'task-plan-first-readonly';
    host.append(note);
    return;
  }

  const actions = element('div', '', 'actions task-plan-first-actions');
  actions.dataset.testid = 'task-plan-first-actions';
  const confirm = button(planFirstView.busy ? '正在处理…' : '按此方案执行', () => { void planFirstDecide('confirm'); });
  confirm.dataset.testid = 'task-plan-first-confirm';
  confirm.disabled = planFirstView.busy;
  const adjust = button('调整方案', () => {
    planFirstView.adjustOpen = !planFirstView.adjustOpen;
    planFirstView.error = '';
    planFirstView.notice = '';
    renderTaskPlanFirst(progress, task, options);
  });
  adjust.dataset.testid = 'task-plan-first-adjust';
  adjust.setAttribute('aria-expanded', String(planFirstView.adjustOpen));
  adjust.disabled = planFirstView.busy;
  const cancel = button('取消任务', () => {
    void (async () => {
      const ok = await askConfirm({
        title: '取消任务？',
        body: ['取消方案将终止该任务，不会继续执行；已有记录保留供审计。'],
        action: '确认取消',
        danger: true,
      });
      if (ok) await planFirstDecide('cancel');
    })();
  }, 'quiet task-plan-first-cancel');
  cancel.dataset.testid = 'task-plan-first-cancel';
  cancel.disabled = planFirstView.busy;
  actions.append(confirm, adjust, cancel);
  host.append(actions);

  if (planFirstView.adjustOpen) {
    const form = element('form', '', 'task-plan-first-adjust');
    form.dataset.testid = 'task-plan-first-adjust-form';
    const label = element('label', '调整说明（任务重新排队后 Manager 按此提交修订方案）');
    const area = element('textarea');
    area.name = 'instruction';
    area.rows = 3;
    area.maxLength = 16000;
    area.dataset.testid = 'task-plan-first-instruction';
    area.value = planFirstView.draft;
    area.placeholder = '说明需要调整的范围、方案或验证要求';
    area.addEventListener('input', () => { planFirstView.draft = area.value; });
    label.append(area);
    form.append(label);
    const row = element('div', '', 'actions');
    const submit = element('button', planFirstView.busy ? '正在提交…' : '提交调整说明');
    submit.type = 'submit';
    submit.dataset.testid = 'task-plan-first-adjust-submit';
    submit.disabled = planFirstView.busy;
    const back = button('收起', () => {
      planFirstView.adjustOpen = false;
      planFirstView.error = '';
      renderTaskPlanFirst(progress, task, options);
    });
    row.append(submit, back);
    form.append(row);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const instruction = area.value.trim();
      if (!instruction) {
        planFirstView.draft = area.value;
        planFirstView.error = '请填写调整说明后再提交。';
        planFirstView.notice = '';
        renderTaskPlanFirst(progress, task, options);
        const field = host.querySelector?.('[data-testid="task-plan-first-instruction"]');
        field?.focus?.();
        return;
      }
      planFirstView.draft = area.value;
      void planFirstDecide('adjust', instruction);
    });
    host.append(form);
  }
}
