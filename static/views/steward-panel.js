// Steward panel of one pull request (#47): whether the steward is paused on it and why, its action budget, its recent
// actions and the way a person resumes it. The panel reads `GET /api/repositories/:id/steward/pull-requests/:n` and
// resumes through `POST .../resume`. Who may read or resume is decided by the service (the author of the pull request, or
// a project administrator), so a refusal is shown as one neutral sentence, never as the panel's content and never as a
// failed read: the page says nothing about a pull request the reader is not allowed to see.

let stewardPanelSequence = 0;

const STEWARD_CAPABILITY_LABELS = {
  ci_failure_watch: '看 CI 失败',
  conflict_sync: '同步冲突',
  simple_review_fix: '落实简单的检视意见',
};

// What the ledger says about an action, in the wording the pull request uses: the two gates (the project's switch and
// the person's own consent) read as one, and the service already joins them (`steward_unauthorized`).
const STEWARD_REFUSAL_TEXT = {
  steward_unauthorized: 'steward 未获授权改动这个 PR，没有做任何改动',
  fork_pull_request: 'steward 不改动来自 fork 的 PR，没有做任何改动',
  paused: '这个 PR 已暂停，没有执行',
  failure_breaker_tripped: '连续失败自动暂停，没有执行',
  daily_action_budget_exhausted: '这个 PR 今天的动作数已用完，没有执行',
  hourly_push_budget_exhausted: '仓库本小时的推送数已用完，没有执行',
  hourly_push_budget_unconfirmed: '无法确认仓库本小时的推送用量，没有执行',
  write_error: '写入出错，结果未能确认',
  push_in_flight: '上一次推送还没有结果，没有执行',
};

const STEWARD_RESULT_TEXT = {
  allowed: '已放行', pushed: '已推送', suggested: '已留下建议评论，没有推送', cancelled: '已取消',
  failed: '推送失败', unknown: '写入结果未能确认', stopped: '已停止', denied: '没有执行',
};

function stewardActionText(action) {
  return STEWARD_REFUSAL_TEXT[action.reason] || STEWARD_RESULT_TEXT[action.result] || String(action.result);
}

/** The pause as a person reads it: which of the two kinds it is, the marker the ledger keeps, and what it means. */
function stewardPauseView(pause, budgets) {
  if (pause.kind === 'failure_breaker') {
    return {
      label: '连续失败自动暂停', tone: 'warning', marker: pause.paused_by,
      note: `steward 在这个 PR 上连续 ${budgets.consecutive_failures.limit} 次动作失败，因此自动暂停。恢复之前，steward 不会再向这个 PR 推送或评论。`,
      // The run of failures starts over after the row that stopped it, so during this pause there is no count to show.
      showsFailures: false,
    };
  }
  return {
    label: '人工暂停', tone: 'warning', marker: pause.paused_by,
    note: `由 ${pause.paused_by} 于 ${timestamp(pause.paused_at)} 暂停。恢复之前，steward 不会再向这个 PR 推送或评论。`,
    showsFailures: true,
  };
}

function stewardActionRow(action) {
  const row = element('li', '', 'steward-panel-action');
  const when = element('time', timestamp(action.created_at), 'muted');
  when.dateTime = String(action.created_at);
  row.dataset.result = String(action.result);
  row.append(
    when,
    element('span', STEWARD_CAPABILITY_LABELS[action.kind] || String(action.kind), 'steward-panel-action-kind'),
    element('span', stewardActionText(action), 'steward-panel-action-text'),
  );
  return row;
}

/**
 * The steward panel of pull request `prNumber` of project `repositoryId`. `heading` is the tag of its title, chosen by the
 * page that mounts it. `onChange` runs after a resume changed the pause, with the panel read again.
 */
function renderStewardPullRequestPanel(repositoryId, prNumber, { heading = 'h3', onChange = () => {} } = {}) {
  const panel = element('section', '', 'steward-panel');
  const titleId = `steward-panel-title-${++stewardPanelSequence}`;
  panel.setAttribute('aria-labelledby', titleId);
  panel.dataset.repositoryId = String(repositoryId);
  panel.dataset.prNumber = String(prNumber);
  const address = `/api/repositories/${encodeURIComponent(repositoryId)}/steward/pull-requests/${encodeURIComponent(prNumber)}`;
  let read = 0, busy = false;
  // What the last resume came to, announced as it changes. It is written back after every read, so it survives the read
  // that follows a resume.
  const status = element('p', '', 'steward-panel-status');
  status.setAttribute('role', 'status');

  const draw = value => {
    const pause = value.pause ? stewardPauseView(value.pause, value.budgets) : null;
    const head = element('div', '', 'steward-panel-head');
    const title = element(heading, 'steward 面板');
    title.id = titleId;
    head.append(title, badge(pause ? pause.label : '未暂停', pause ? pause.tone : 'success'));
    panel.append(head);

    const usage = element('div', '', 'steward-panel-usage');
    usage.append(facts([
      ['今日动作', `${value.budgets.pull_request_actions.used} / ${value.budgets.pull_request_actions.limit}`],
      ['连续失败', pause && !pause.showsFailures ? null : `${value.budgets.consecutive_failures.used} / ${value.budgets.consecutive_failures.limit}`],
      // The project's hour is read by project administrators alone; the service leaves it out for an author.
      ['本小时推送', value.budgets.repository_pushes ? `${value.budgets.repository_pushes.used} / ${value.budgets.repository_pushes.limit}` : null],
      ['暂停于', value.pause ? timestamp(value.pause.paused_at) : null],
    ]));
    panel.append(usage);
    if (pause) {
      const note = element('p', pause.note, 'steward-panel-note');
      note.append(element('span', `暂停标记：${pause.marker}`, 'muted steward-panel-marker'));
      panel.append(note);
    }

    if (value.can_resume) {
      const actions = element('div', '', 'steward-panel-actions');
      const resume = button('恢复 steward', async () => {
        if (busy) return;
        busy = true;
        resume.disabled = true;
        status.className = 'steward-panel-status';
        status.setAttribute('role', 'status');
        status.textContent = '正在恢复…';
        try {
          await api(`${address}/resume`, 'POST', {});
          status.textContent = pause.label === '连续失败自动暂停'
            ? '已恢复：steward 可以继续处理这个 PR，连续失败数从 0 重新计数。'
            : '已恢复：steward 可以继续处理这个 PR。';
          status.className = 'steward-panel-status steward-panel-status-ok';
          panel.append(status);
          await load();
          onChange();
        } catch (error) {
          status.textContent = `没有恢复：${readErrorText(error)}`;
          status.className = 'steward-panel-status view-error';
          status.setAttribute('role', 'alert');
          panel.append(status);
          resume.disabled = false;
        }
        busy = false;
      }, '');
      actions.append(resume);
      panel.append(actions);
    }

    panel.append(status);
    panel.append(element('h4', '最近的 steward 动作'));
    if (!value.actions.length) panel.append(element('p', 'steward 还没有对这个 PR 做过任何动作。', 'muted'));
    else {
      const list = element('ul', '', 'steward-panel-actions-list');
      for (const action of value.actions) list.append(stewardActionRow(action));
      panel.append(list);
    }
  };

  const load = async () => {
    const version = ++read;
    panel.replaceChildren(consoleState('正在读取 steward 状态…', '', { tone: 'loading' }));
    try {
      const value = await api(address);
      if (version !== read) return;
      panel.replaceChildren();
      draw(value);
    } catch (error) {
      if (version !== read) return;
      panel.replaceChildren();
      // The reader is neither the author nor a project administrator: one sentence, and nothing about the pull request.
      if (error.status === 403) panel.append(element('p', '只有这个 PR 的作者和项目管理员能查看 steward 状态。', 'muted steward-panel-refused'));
      else panel.append(consoleState('steward 状态读取失败', readErrorText(error), { tone: 'error', retry: load }));
    }
  };
  void load();
  return panel;
}


/** The direct address of the steward panel of pull request `prNumber` of project `repositoryId`. */
function stewardPanelAddress(repositoryId, prNumber) {
  return `#/projects/${encodeURIComponent(repositoryId)}/overview/steward.${Number(prNumber)}`;
}
