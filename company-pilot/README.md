# Executive company pilot
Additive, dependency-free example. No gateway, channel, timer or outbox changes. Node 24+ per parent project.
Run `node --test company-pilot/qualify.test.mjs` and `npm run check`, `npm test` before merging.
Use `node company-pilot/qualify.mjs < input.json` with the following synthetic input:
```json
{"companyId":"demo","mode":"draft_only","industry":"chemicals","country":"India","candidates":[{"companyId":"demo","name":"Example Buyer","industry":"chemicals","country":"India","evidenceUrl":"https://example.com/"}]}
```
Scoring: exact case-insensitive industry match 60, country match 40; 100 means human review, not verified qualification. Duplicate names fail closed. No network calls, storage, outreach or CRM writes. Evidence URL syntax is checked, not its truth. Company ID consistency is not authentication.
For Pots, initialize a terminal-only bot on an isolated VM using the upstream setup guide. Review company-pilot/AGENTS.md and provide it as the bot's operating instructions; provide skills/company-operating/SKILL.md and the workflow in a readable workspace. Verify skill discovery explicitly; no automatic registration is added. Do not copy secrets into the repository. The configuration is a template, not an enforced sandbox.
Before production, implement authenticated tenant-scoped APIs, approval enforcement, audit logging, evidence verification, and OS/network isolation. Keep the pilot synthetic until reviewed.
