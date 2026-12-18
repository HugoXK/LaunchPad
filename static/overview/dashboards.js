// Project overview configurable dashboards (#54 slice 2): renders the saved "delivery" / "ops" layout
// resolved by GET /api/repositories/:id/overview-dashboards/:dashboard. Read-only in the console: writes go
// through the management assistant's preview/apply/cancel commands.

function renderOverviewDashboardTrend(series) {
  const points = (Array.isArray(series) ? series : [])
    .map(p => ({ label: String(p?.label ?? ''), value: typeof p?.value === 'number' && Number.isFinite(p.value) ? p.value : null }))
    .filter(p => p.value !== null);
  const box = element('div', '', 'overview-dashboard-trend');
  if (points.length < 2) {
    box.append(element('p', points.length ? '趋势数据点不足，暂无法绘制趋势' : '暂无趋势数据', 'overview-dashboard-muted'));
    return box;
  }
  const width = 240, height = 64, pad = 6;
  const values = points.map(p => p.value);
  const min = Math.min(...values), max = Math.max(...values);
  const span = max - min || 1;
  const coords = points.map((p, i) => {
    const x = pad + (i / (points.length - 1)) * (width - pad * 2);
    const y = height - pad - ((p.value - min) / span) * (height - pad * 2);
    return `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}`;
  });
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('class', 'overview-dashboard-trend-svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `趋势图，${points.length} 个数据点`);
  const line = document.createElementNS(ns, 'polyline');
  line.setAttribute('points', coords.join(' '));
  line.setAttribute('class', 'overview-dashboard-trend-line');
  svg.append(line);
  box.append(svg);
  box.append(element('p', `${points[0].label} → ${points[points.length - 1].label} · 最新 ${points[points.length - 1].value}`, 'overview-dashboard-muted'));
  return box;
}

function createOverviewDashboardPanel({ repositoryId, dashboard, alive, onRevoke }) {
  const isDelivery = dashboard === 'delivery';
  const section = element('div', '', 'overview-dashboard-panel');
  section.dataset.testid = isDelivery ? 'delivery-custom-dashboard' : 'ops-dashboard';
  const state = { data: null, loading: true, error: null, window: '7d', reqSeq: 0 };
  const live = () => (typeof alive === 'function' ? alive() : true);

  async function load() {
    const seq = ++state.reqSeq;
    if (!state.data) {
      state.loading = true;
      render();
    }
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/overview-dashboards/${dashboard}?window=${encodeURIComponent(state.window)}`);
      if (!live() || seq !== state.reqSeq) return;
      state.data = data;
      state.loading = false;
      state.error = null;
      render();
    } catch (err) {
      if (!live() || seq !== state.reqSeq) return;
      if (typeof onRevoke === 'function' && onRevoke(err)) return;
      state.loading = false;
      state.error = err;
      render();
    }
  }

  function renderHeader(data) {
    const head = element('div', '', 'overview-card-head overview-dashboard-head');
    const titleBox = element('div', '', 'delivery-title-box');
    titleBox.append(element('p', isDelivery ? '项目自定义交付指标布局' : '项目自定义现网指标布局', 'overview-eyebrow'));
    const titleWrap = element('div', '', 'delivery-title-wrap');
    titleWrap.append(element('h2', isDelivery ? '交付指标看板' : '现网指标', 'overview-card-title'));
    if (data) {
      const rev = Number(data.revision || 0);
      titleWrap.append(badge(rev > 0 ? `第 ${rev} 版` : '默认空布局', rev > 0 ? 'info' : ''));
    }
    titleBox.append(titleWrap);
    const controls = element('div', '', 'delivery-controls');
    if (isDelivery && data) {
      const bar = element('div', '', 'overview-filter-bar');
      for (const [key, label] of [['7d', '近 7 天'], ['30d', '近 30 天'], ['90d', '近 90 天']]) {
        const btn = button(label, () => {
          if (state.window === key) return;
          state.window = key;
          void load();
        }, 'quiet workbench-filter-pill');
        btn.setAttribute('aria-pressed', String(state.window === key));
        btn.dataset.overviewDashboardWindow = key;
        bar.append(btn);
      }
      controls.append(bar);
    }
    head.append(titleBox, controls);
    return head;
  }

  function renderItem(item) {
    const card = element('article', '', `overview-dashboard-widget${item.span === 'full' ? ' is-full' : ''}${item.available ? '' : ' is-missing'}`);
    card.dataset.testid = 'overview-dashboard-widget';
    card.dataset.itemId = item.item_id;
    card.dataset.metricId = item.metric_id;
    const head = element('div', '', 'overview-dashboard-widget-head');
    head.append(element('h3', item.title, 'overview-dashboard-widget-title'));
    head.append(badge(item.chart_type === 'trend' ? '趋势' : '数值', 'info'));
    card.append(head);
    if (!item.available) {
      const warn = element('p', `缺少数据源：${item.missing_reason || '暂无内部数据源'}`, 'overview-dashboard-warning');
      warn.setAttribute('role', 'status');
      warn.dataset.testid = 'overview-dashboard-missing-source';
      card.append(warn);
      card.append(element('p', `${item.metric.label} · 指标目录已登记，数据接入后可展示`, 'overview-dashboard-muted'));
      return card;
    }
    if (item.chart_type === 'trend') {
      card.append(renderOverviewDashboardTrend(item.series));
    } else {
      card.append(element('p', String(item.display_value ?? '—'), 'overview-dashboard-value'));
    }
    const sub = element('p', `${item.metric.label} · ${item.metric.unit}`, 'overview-dashboard-muted');
    card.append(sub);
    return card;
  }

  function render() {
    if (!live()) return;
    if (state.loading && !state.data) {
      section.replaceChildren(consoleState('正在读取项目看板配置…', '', { tone: 'loading' }));
      return;
    }
    if (state.error && !state.data) {
      const box = element('div', '', 'overview-card');
      const errP = element('p', `看板配置暂时无法读取：${readErrorText(state.error)}`, 'view-error');
      errP.setAttribute('role', 'alert');
      box.append(errP, button('重新加载看板配置', () => void load(), 'quiet'));
      section.replaceChildren(box);
      return;
    }
    const data = state.data;
    if (!data) return;
    const nodes = [renderHeader(data)];
    if (state.error) {
      const errP = element('p', `刷新看板失败：${readErrorText(state.error)}`, 'view-error');
      errP.setAttribute('role', 'alert');
      nodes.push(errP);
    }
    const items = Array.isArray(data.items) ? data.items : [];
    if (!items.length) {
      if (isDelivery) {
        nodes.push(consoleState('尚未配置自定义交付指标', '当前使用下方默认交付健康面板；可通过管理助手添加、移除或调整图表，预览后应用到当前项目。'));
      } else {
        nodes.push(consoleState('暂无现网数据源', '现网指标（可用性、延迟、线上故障趋势等）尚无内部数据采集源；可在管理助手预览布局，接入数据源后再应用。'));
        const catalog = (Array.isArray(data.catalog) ? data.catalog : []).filter(metric => !metric.available);
        if (catalog.length) {
          const list = element('ul', '', 'overview-dashboard-catalog');
          list.dataset.testid = 'ops-missing-catalog';
          for (const metric of catalog) {
            const li = element('li', '');
            li.append(element('strong', metric.label), ` — ${metric.missing_reason || '暂无内部数据源'}`);
            list.append(li);
          }
          nodes.push(list);
        }
      }
    } else {
      if (data.missing_sources?.length) {
        const banner = element('div', '', 'overview-dashboard-banner');
        banner.setAttribute('role', 'status');
        banner.dataset.testid = 'overview-dashboard-missing-banner';
        banner.append(element('strong', `当前有 ${data.missing_sources.length} 个图表缺少数据源`));
        nodes.push(banner);
      }
      const grid = element('div', '', 'overview-dashboard-grid');
      for (const item of items) grid.append(renderItem(item));
      nodes.push(grid);
    }
    const footer = element('p', `内部项目看板配置，不会自动对外公开。${data.updated_at ? `最近更新：${data.updated_at}` : ''}`, 'overview-dashboard-footer');
    nodes.push(footer);
    section.replaceChildren(...nodes);
  }

  render();
  return { section, load };
}
