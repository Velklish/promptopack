export type WorkspaceHookStateLocation = 'default' | 'agents';
export interface WorkspaceHookStateScope {
  root: string;
  stateLocation?: WorkspaceHookStateLocation;
}
export interface WorkspaceHookDiagnostic {
  readonly code: 'preference-conflict';
  readonly target: 'claude';
  readonly field: 'enableProjectServers' | 'disabledSkills';
}
export interface WorkspacePreferences {
  enableProjectServers?: boolean;
  disabledSkills?: readonly string[];
}
