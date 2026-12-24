// Personal local executor page (#/identity/assistant, #56): pair this user's own machine as the web management
// assistant's executor. The console shows the one-time pairing code exactly once and manages the routing preference
// and devices; the companion process (companion/launchpad-personal-executor.mjs) consumes the code and runs the CLI.

const PERSONAL_EXECUTOR_HARNESS_NAMES = { codex: 'Codex CLI', claude_code: 'Claude Code CLI' };
// Same threshold the control plane's sweeper uses to call a device offline.
const PERSONAL_EXECUTOR_OFFLINE_MS = 45_000;

function personalExecutorStatus(device) {
  if (device.state !== 'active') return ['已撤销', 'neutral'];
  const seen = Date.parse(device.last_seen_at || '');
  return Number.isFinite(seen) && Date.now() - seen < PERSONAL_EXECUTOR_OFFLINE_MS ? ['在线', 'success'] : ['离线', 'warning'];
}

function personalExecutorPairingCommand(origin, token, harness) {
  return `node launchpad-personal-executor.mjs pair \\\n  --server ${origin} \\\n  --token ${token} \\\n  --harness ${harness}`;
}

async function renderPersonalExecutorsPage(panel, current) {
  panel.replaceChildren(consoleState('正在载入个人本机执行器…', '读取执行器设备与当前偏好。', { tone: 'loading' }));
  let data;
  try { data = await api('/api/personal-assistant'); }
  catch (err) {
    if (current()) panel.replaceChildren(consoleState('无法载入个人本机执行器', readErrorText(err), { tone: 'error', retry: () => renderPersonalExecutorsPage(panel, current) }));
    return;
  }
  if (!current()) return;
  // Pairing codes and pending devices are re-created on demand; a code left on screen from an earlier paint is gone.
  let pairing = null, actionError = '', savedNotice = '', busy = false;
  const preference = data.preference || { mode: 'platform_pi', executor_id: null, revision: 1 };
  const devices = (data.devices || []).filter(d => d.state !== 'revoked');

  const paint = () => {
    if (!current()) return;
    panel.replaceChildren();
    const head = card('个人本机执行器', 'h1');
    head.classList.add('identity-overview');
    head.append(note('把 Web 控制台管理助手的回合交给你自己电脑上已安装并登录的 Codex / Claude Code CLI 执行。只影响 Web 控制台的对话；飞书私聊、定时任务和事件订阅仍由平台助手处理。执行器离线时消息会明确失败，不会悄悄回退到平台模型。'));
    panel.append(head);

    const modeCard = card('执行方式', 'h2');
    const form = element('form', '', 'personal-executor-form');
    const platformInput = element('input'); platformInput.type = 'radio'; platformInput.name = 'personal-assistant-mode'; platformInput.id = 'personal-mode-platform'; platformInput.checked = preference.mode !== 'personal_executor';
    const platformLabel = element('label'); platformLabel.htmlFor = 'personal-mode-platform';
    platformLabel.append(platformInput, element('strong', '平台助手'), note('回合在平台侧运行（飞书等渠道也使用它）。'));
    const personalInput = element('input'); personalInput.type = 'radio'; personalInput.name = 'personal-assistant-mode'; personalInput.id = 'personal-mode-personal'; personalInput.checked = preference.mode === 'personal_executor';
    const personalLabel = element('label'); personalLabel.htmlFor = 'personal-mode-personal';
    personalLabel.append(personalInput, element('strong', '个人本机执行器'), note('回合排队给下方选中的设备，由它在本机执行并流式回复。'));
    const deviceSelect = element('select');
    for (const device of devices) {
      const option = element('option', `${device.label} · ${PERSONAL_EXECUTOR_HARNESS_NAMES[device.harness] || device.harness} · ${personalExecutorStatus(device)[0]}`);
      option.value = device.id;
      option.selected = preference.executor_id === device.id;
      deviceSelect.append(option);
    }
    deviceSelect.disabled = preference.mode !== 'personal_executor' || !devices.length;
    const save = button('保存偏好', async () => {
      if (busy) return;
      busy = true; actionError = ''; savedNotice = ''; paint();
      try {
        const result = await api('/api/personal-assistant/preference', 'PUT', {
          mode: personalInput.checked ? 'personal_executor' : 'platform_pi',
          executor_id: personalInput.checked ? deviceSelect.value : null,
          revision: preference.revision,
        });
        preference.mode = result.preference.mode; preference.executor_id = result.preference.executor_id; preference.revision = result.preference.revision;
        savedNotice = '偏好已保存，Web 控制台的新消息将按此路由。';
      } catch (err) { actionError = readErrorText(err); }
      finally { busy = false; paint(); }
    }, 'btn-primary');
    save.disabled = busy;
    const deviceRow = element('div', '', 'personal-executor-device-row');
    deviceRow.append(element('span', '执行设备'), deviceSelect);
    form.append(platformLabel, personalLabel, devices.length ? deviceRow : note('还没有配对的设备：先在下方新增一台。'), save);
    if (savedNotice) form.append(element('p', savedNotice, 'muted'));
    if (actionError) form.append(element('p', actionError, 'view-error'));
    modeCard.append(form);
    panel.append(modeCard);

    const devicesCard = card('我的设备', 'h2');
    const add = button('＋ 新增设备', async () => {
      if (busy) return;
      busy = true; actionError = ''; paint();
      try {
        const harness = devices.some(d => d.harness === 'claude_code') && !devices.some(d => d.harness === 'codex') ? 'claude_code' : 'codex';
        const created = await api('/api/personal-assistant/devices', 'POST', { label: `我的${PERSONAL_EXECUTOR_HARNESS_NAMES[harness]}`, harness });
        devices.push(created.device);
        pairing = { token: created.pairing_token, harness: created.device.harness, expires_at: created.pairing_expires_at };
      } catch (err) { actionError = readErrorText(err); }
      finally { busy = false; paint(); }
    });
    devicesCard.append(add);
    if (!devices.length) devicesCard.append(note('尚未配对任何设备。'));
    for (const device of devices) {
      const [statusText, tone] = personalExecutorStatus(device);
      const row = element('div', '', 'personal-executor-row');
      const info = element('div', '', 'personal-executor-row-info');
      info.append(element('p', `${device.label} · ${PERSONAL_EXECUTOR_HARNESS_NAMES[device.harness] || device.harness}`), badge(statusText, tone));
      if (device.cli_version) info.append(note(`CLI 版本：${device.cli_version}`));
      info.append(note(`最近在线：${typeof identityTime === 'function' ? identityTime(device.last_seen_at) : (device.last_seen_at || '从未')}`));
      if (device.state === 'active') {
        const revoke = button('撤销', async () => {
          if (busy) return;
          if (!confirm(`撤销设备「${device.label}」？它的回合会立即结束并标记为不可用。`)) return;
          busy = true; actionError = ''; paint();
          try {
            await api('/api/personal-assistant/devices/' + encodeURIComponent(device.id), 'DELETE', { confirm: true });
            const index = devices.indexOf(device); if (index >= 0) devices.splice(index, 1);
            if (preference.executor_id === device.id) { preference.mode = 'platform_pi'; preference.executor_id = null; }
          } catch (err) { actionError = readErrorText(err); }
          finally { busy = false; paint(); }
        }, 'btn-secondary');
        info.append(revoke);
      }
      row.append(info);
      devicesCard.append(row);
    }
    if (pairing) {
      const box = card('配对码（仅显示一次）', 'h3');
      const expires = new Date(pairing.expires_at || Date.now() + 10 * 60_000);
      box.append(note(`在运行本机 CLI 的电脑上执行以下命令完成配对，${Math.max(0, Math.round((expires.getTime() - Date.now()) / 60_000))} 分钟内有效：`));
      box.append(agentTokenCodeBox('配对命令', personalExecutorPairingCommand(location.origin, pairing.token, pairing.harness), '复制命令'));
      box.append(note('配对成功后，运行 `node launchpad-personal-executor.mjs run` 开始接收回合。'));
      devicesCard.append(box);
    }
    if (actionError) devicesCard.append(element('p', actionError, 'view-error'));
    panel.append(devicesCard);

    const help = card('说明', 'h2');
    help.append(advancedHelp('工作原理与边界',
      'Web 控制台发送的消息按上方偏好路由：个人模式下排队给所选设备，设备领取回合后在本机运行 CLI 并把回复流回平台；平台保留会话、消息、工具回执、停止与审计。',
      '每个设备同一时间只执行一个回合；设备离线或忙时新消息会以明确的错误码失败（personal_executor_offline / executor_busy 等），不会静默改由平台模型回答。',
      '设备端文本在写入会话前经过平台的脱敏管线；平台工具（查询与命令）由平台代为执行并返回回执，设备本身拿不到 GitHub 写凭据或模型密钥。'));
    panel.append(help);
  };
  paint();
}
