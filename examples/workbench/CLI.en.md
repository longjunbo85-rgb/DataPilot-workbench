# Three local reproduction checks

[中文](CLI.md) · [Workbench walkthrough](README.en.md)

These commands cover the **1.0.0-rc.1** public source examples, not formal release acceptance. They use only the included synthetic data; no account, API key, model, or business database is needed. The first two call the built application through local Fastify injection, with in-memory SQLite and a newly allocated temporary workspace. They do not launch a browser or listen on a port.

## Setup

Install Node.js 24. Run `npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/` and `npm run build:backend` once from the repository root. Installing dependencies normally needs the npm registry; running the checks does not need internet access. Use a checkout containing this page for the first two examples; the initial public snapshot did not include them. The contract check does not use the new helper.

| Example | Command | Expected success | Rejection to verify |
| --- | --- | --- | --- |
| One equipment booking sheet | `node examples/workbench/smoke.mjs single` | Exit 0 and `PASS`. Six rows become five after removing one exact duplicate. The original six remain readable; one same-ID conflict and one blank amount remain open. | The helper first tries an unconfirmed apply. HTTP 400 is required, and the current version must stay unchanged. |
| Venue roster and check-in | `node examples/workbench/smoke.mjs compare` | Exit 0 and `PASS`. Three equal pairs, one differing pair, one left-only and one right-only. R12 is on physical line 4 on both sides. 007 and 7 remain distinct. | Selecting the same table for both roles must return HTTP 422 without producing a result. |
| Independent contract reconciliation | `node examples/verify-contracts/verify.ts` | Exit 0 and `PASS A`. Contracts CNY 150, received CNY 50, rate 33.33%. | Add `--inflated`: expect `REJECT A` and exit **1** for the intentionally wrong CNY 250 candidate with unchanged CNY 50 receipts. |

The first two return exit 0 only if the expected rejections also work. The single-table derived version exists only in the disposable synthetic workspace. The contract verifier does not start the workbench. Do not swap in your own CSVs: the helper refuses altered fixture bytes.
