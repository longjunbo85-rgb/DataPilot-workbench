/** Private local ticket. Not sent to the provider and never a payment approval. */
export interface A05LinkTicket {
  protocol:'a05-detached-ticket-v1';projectId:string;runId:string;
  revision:number;generation:number;head:string;nonce:string;expiresAt:number;
}
export type A05LinkMode='simulated'|'companion-attested';
export type A05LinkFailure='transport'|'http'|'envelope'|'usage'|'overrun'|'advice'|'stopped-after-claim';
export type A05LinkReport={kind:'review';advice:'metric.verify';usage:{
  prompt:number;completion:number;total:number;cached:number
}} | {kind:'held';reason:A05LinkFailure};
export interface A05LinkStatus {
  runId:string;
  stage:'issued'|'expired'|'superseded'|'claimed'|'held'|'registered'|'quarantined';
  mode:A05LinkMode|null;
  report:A05LinkReport|null;
  receiptSha256:string|null;
  /** This status is a local receipt record, never proof of a live request. */
  externallyVerified:false;
  workbenchExternalRequests:0;
}
