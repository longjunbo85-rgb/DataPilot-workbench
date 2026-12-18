import type { DatabaseSync } from 'node:sqlite';
import type { Provider, ProviderInput, Decision } from './types.js';
import { invoke, LOCAL_PROVIDER, simulatedRequest, validateProvider } from './provider.js';
import { normalized, reserve, settle } from './budget.js';

export type * from './types.js';
export { TOOL_NAMES } from './types.js';
export { LOCAL_PROVIDER, simulatedProvider, ollamaTestProvider, SIMULATED_LIMITS } from './provider.js';
export { createBudget, getBudget, listProviderCalls, reconcileExpiredReservations } from './budget.js';

/** Return a name only. The orchestrator must separately authorize and execute its current step.
 * No implicit model fallback. A replay always consults the durable request ledger. */
export async function suggest(db:DatabaseSync,input:ProviderInput,provider:Provider=LOCAL_PROVIDER,
                              signal?:AbortSignal):Promise<Decision> {
  const checked=normalized(input);
  validateProvider(provider);
  const request=provider.kind==='local'?null:simulatedRequest(checked,provider);
  const gate=reserve(db,checked,provider,!!signal?.aborted);
  if (!('deadline' in gate)) return gate;
  if (provider.kind==='local' || !request) throw Error('Invalid provider reservation');
  const outcome=await invoke(provider,request,checked.allowedTools,gate.deadline,signal);
  return settle(db,checked,outcome);
}

export { suggest as selectTool };
