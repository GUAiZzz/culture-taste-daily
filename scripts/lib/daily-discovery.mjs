import { isAllowedHealthUrl, safePublicRequest } from './health-url-safety.mjs';
import { workspaceTimestamp } from './editorial-workspace.mjs';
import { observe } from './daily-recovery.mjs';

export async function collectRoute(url, request = safePublicRequest) {
  const result = await observe(async () => {
    const response = await request(url, { signal: AbortSignal.timeout(9000),
      headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'CultureTasteDaily/1.0' } });
    const type = response.headers.get('content-type');
    if (response.status !== 200 || !/^(text\/html|application\/xhtml\+xml)/i.test(type)) {
      await response.body.cancel();
      throw new Error('HTTP ' + response.status);
    }
    const html = (await response.body.sample()).replace(/<(script|style)\b[^>]*>[^]*?<\/\1>/gi,'');
    const title = html.match(/<title[^>]*>([^<]{1,300})<\/title>/i)?.[1]?.trim();
    if (!title || /attention required|verify you are human|captcha|challenge|域名拦截|access denied|just a moment/i.test(title))
      throw new Error('ACCESS_LIMITED');
    const links = new Map();
    for (const match of html.matchAll(/<a\b[^>]*?\bhref=["']([^"'<> ]{1,500})["'][^>]*>([^]{1,1000}?)<\/a>/gi)) {
      try {
        const link = new URL(match[1], url);
        link.hash = ''; link.search = '';
        if (link.origin !== new URL(url).origin || !isAllowedHealthUrl(link.href) || link.pathname === '/'
          || /\/(?:login|account|checkout|cart|auth|signin|register|logout)\b/i.test(link.pathname)) continue;
        const label = match[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0,150);
        if (label) links.set(link.href, label);
        if (links.size === 60) break;
      } catch { /* ignore malformed anchors */ }
    }
    return { title, links: [...links] };
  });
  return { url, checked_at: workspaceTimestamp(), ...result, discovery_only: true };
}

// A network success is not a scan decision, a fact check or a source credit.
export async function discover(subjects, previous, persist, read = collectRoute, current = () => true) {
  const rows = new Map(previous.map(item => [item.id,item]));
  // A dated attempt is complete even when access was limited. Resume only
  // subjects with no saved attempt. Selected links have separate health checks.
  const pending = subjects.filter(subject => !rows.has(subject.id)
    && (!subject.scan_status || subject.scan_status === 'PENDING'));
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (pending.length && current()) {
      const { id, routes } = pending.shift();
      const attempts = [];
      for (const route of routes) {
        const hit = await read(route.url);
        attempts.push(hit);
        if (hit.status === 'OK') break;
      }
      rows.set(id, { id, attempts });
      await persist([...rows.values()]);
    }
  }));
  return [...rows.values()];
}
