// The /rattle page: which of Charter's rules Rattle has checked, and which are still plain TypeScript.
// The rows are docs/rattle-checks.json. scripts/rattle-page.mjs renders them into the page at build time, so it
// needs no script in the browser. Every value is escaped here.
import { esc } from './format.js';

export interface Check {
  id: string;
  rule: string;
  state: 'proved' | 'rattle' | 'typescript' | 'by_hand';
  kind?: number;
  setting?: string;
  /** A rule of the host in Rattle: part of that program, so it has no setting. */
  alwaysOn?: boolean;
  spec?: string;
  source: string;
  says: string;
  doesNotSay?: string;
}

export const REPO_BLOB = 'https://github.com/drew-dot-com/charter/blob/main/';

export const CLOSING =
  "Rattle is a research preview from Anthropic, and its authors say not to use it to verify untrusted code. Charter is not affiliated with Anthropic. A rule on this page was checked for the numbers the program is sent; the records behind those numbers are kept by code that Rattle has not proved. No proof here says anything about speed, timing, or Rattle's own bugs.";

const SECTIONS: { state: Check['state']; heading: string }[] = [
  { state: 'proved', heading: 'Rules Rattle has checked' },
  { state: 'rattle', heading: 'Rattle, with no proof' },
  { state: 'typescript', heading: 'Still TypeScript' },
  { state: 'by_hand', heading: 'Done by hand' },
];

function renderRow(c: Check, commit: string): string {
  const parts = [`<h3>${esc(c.rule)}</h3>`, `<p>${esc(c.says)}</p>`];
  if (c.doesNotSay) parts.push(`<p>${esc(c.doesNotSay)}</p>`);
  if (c.state === 'proved') {
    if (!c.spec) throw new Error(`rattle-checks: proved row "${c.id}" has no spec link`);
    if (!c.setting === !c.alwaysOn) throw new Error(`rattle-checks: proved row "${c.id}" needs a setting, or alwaysOn, and not both`);
    if (!commit) throw new Error(`rattle-checks: proved row "${c.id}" has no compiler commit to name`);
    parts.push(
      c.setting
        ? `<p>This check decides only while the setting <code>${esc(c.setting)}</code> is <code>on</code>.</p>`
        : '<p>This check is part of the host in Rattle and is always on there. A host that runs the TypeScript version does not have it.</p>',
      `<p>What was checked is in <a href="${esc(REPO_BLOB + c.spec)}">${esc(c.spec)}</a>. The commit of the Rattle compiler that built the program: <code>${esc(commit)}</code>.</p>`,
    );
  }
  return `<li>${parts.join('')}</li>`;
}

/** `commit`: the Rattle compiler's commit (core/bin/built.json, `rattle`). A proved row cannot be shown without it. */
export function renderChecks(rows: Check[], commit = ''): string {
  const out: string[] = [];
  for (const s of SECTIONS) {
    const mine = rows.filter((r) => r.state === s.state);
    if (mine.length === 0) continue;
    out.push(`<section><h2>${esc(s.heading)}</h2><ul class="checks">${mine.map((r) => renderRow(r, commit)).join('')}</ul></section>`);
  }
  out.push(`<p>${esc(CLOSING)}</p>`);
  return out.join('');
}
