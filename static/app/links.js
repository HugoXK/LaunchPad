// Navigation links are also used by ordinary lists, so keep their DOM helper in the shared base layer.
function consoleLink(href, caption, hint = '') {
  const a = element('a', '', 'console-link'); a.href = href;
  a.append(element('span', caption));
  if (hint) { const note = element('small', hint); note.title = hint; a.append(note); }
  return a;
}
// Shared with the identity page and the onboarding wizard. The general entry is select_target; a wizard URL with suggested_target_id stays on /installations/new/permissions.
function githubAppInstallUrl(slug) {
  if (typeof slug !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(slug)) return '';
  return 'https://github.com/apps/' + encodeURIComponent(slug) + '/installations/select_target';
}
function rewriteGithubAppInstallUrl(url, slug) {
  const fallback = githubAppInstallUrl(slug || '');
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || parsed.username || parsed.password) return fallback || url;
    // Already-installed configure pages (/settings/installations/...) stay as they are.
    const match = /^\/apps\/([A-Za-z0-9][A-Za-z0-9-]{0,99})\/installations\/(new|select_target)(\/permissions)?$/.exec(parsed.pathname);
    if (!match) return url;
    const rewritten = githubAppInstallUrl(match[1]);
    if (!rewritten) return fallback || url;
    const out = new URL(rewritten);
    const target = parsed.searchParams.get('suggested_target_id');
    const state = parsed.searchParams.get('state');
    if (target && /^[0-9]+$/.test(target)) {
      out.pathname = out.pathname.replace(/\/installations\/select_target$/, '/installations/new/permissions');
      out.searchParams.set('suggested_target_id', target);
    }
    if (state && /^[a-f0-9]{48}$/.test(state)) out.searchParams.set('state', state);
    return out.href;
  } catch { return fallback || url; }
}

// #50 S2: normal UI copy uses plain terms; settings/admin pages keep the original engineering term inside a
// collapsible Technical details block so operators can still match logs, docs and API fields.
const technicalTermOriginals = [
  ['项目接入', '安装档案', 'Connection'],
  ['运行占用', '租约', 'Run lease'],
  ['并发名额', '槽位', 'Concurrency slot'],
  ['确认记录', '回执', 'Confirmation'],
  ['权限上限', '能力上限', 'Permission limits'],
];
function technicalDetails(extra) {
  const english = typeof currentLocale === 'function' && currentLocale() === 'en';
  const details = element('details', '', 'technical-details');
  details.dataset.testid = 'technical-details';
  details.append(element('summary', english ? 'Technical details' : '技术详情（Technical details）'));
  const list = element('ul', '');
  const englishOriginals = ['installation archive', 'lease', 'slot', 'receipt', 'capability ceiling'];
  technicalTermOriginals.forEach(([plain, original, term], index) => {
    list.append(element('li', english
      ? `${term} — original term: ${englishOriginals[index]}`
      : `${plain}（${term}）· 原术语「${original}」`));
  });
  details.append(list);
  if (extra) details.append(element('p', extra, 'muted'));
  return details;
}
