export type A05FixtureAnonymous = Readonly<{
  allowedTools: readonly ['project.counts'];
  summary: Readonly<{ assetCount: 3; metricCount: 1; completedSteps: 0 }>;
}>;
export type A05ReadinessFixture =
  | {caseId:'A03';state:'verified';anonymous:A05FixtureAnonymous}
  | {caseId:'A03';state:'unavailable'|'mismatch';anonymous:null};
export interface A05ReadinessView {
  projectId:string;
  scope:'built-in-fixture';
  status:'blocked';
  evidence:'offline-preflight';
  provider:'disabled';
  approval:'not-requested';
  quote:'not-configured';
  canDispatch:false;
  realCalls:0;
  fixture:A05ReadinessFixture;
}
