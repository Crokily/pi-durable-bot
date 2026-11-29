import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const norm = s => s.trim().toLowerCase();
const nonempty = s => typeof s === 'string' && s.trim().length > 0;
export function qualify(input) {
  if (!input || input.mode !== 'draft_only' || !nonempty(input.companyId) ||
      !nonempty(input.industry) || !nonempty(input.country) ||
      !Array.isArray(input.candidates) || input.candidates.length > 1000) {
    throw new Error('Invalid draft qualification request');
  }
  const seen = new Set();
  const leads = [];
  for (const c of input.candidates) {
    if (!c || c.companyId !== input.companyId || !nonempty(c.name) ||
        !nonempty(c.industry) || !nonempty(c.country) || !nonempty(c.evidenceUrl)) {
      throw new Error('Invalid candidate or company scope mismatch');
    }
    const url = new URL(c.evidenceUrl);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('HTTPS evidence URL required');
    const key = norm(c.name);
    if (seen.has(key)) throw new Error('Duplicate candidate name');
    seen.add(key);
    const score = (norm(c.industry) === norm(input.industry) ? 60 : 0) +
      (norm(c.country) === norm(input.country) ? 40 : 0);
    leads.push({ name: c.name.trim(), evidenceUrl: url.href, score,
      recommendation: score === 100 ? 'review' : 'not_matched' });
  }
  leads.sort((a,b) => b.score - a.score || a.name.localeCompare(b.name, 'en'));
  return { companyId: input.companyId, status: 'draft', evidenceVerified: false,
    approvalRequired: true, leads };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(qualify(JSON.parse(readFileSync(0, 'utf8'))), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
