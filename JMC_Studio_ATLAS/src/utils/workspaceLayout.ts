/**
 * JMC STUDIO · ATLAS 3.5.0 — ATLAS Precision Workspace Layout Manager.
 * Manages per-workspace contextual dock policies, collapsible desktop sidebar
 * (56px / 184px), responsive safety guards, and clean persistence.
 */

export type WorkspaceId = 'home' | 'record' | 'mix' | 'edit' | 'smart' | 'export' | 'system' | 'piano' | 'rack';

export interface WorkspacePanelState {
  browser: boolean;
  inspector: boolean;
  dock: boolean;
}

export interface WorkspaceLayoutPolicy {
  id: WorkspaceId;
  label: string;
  defaults: WorkspacePanelState;
  allowBrowser: boolean;
  allowInspector: boolean;
  allowDock: boolean;
}

export const WORKSPACE_LAYOUT_STORAGE_KEY = 'jmc.atlas.workspaceLayouts.v351';
export const SIDEBAR_STORAGE_KEY = 'jmc.atlas.sidebarExpanded.v350';

export const WORKSPACE_LAYOUT_POLICIES: Record<WorkspaceId, WorkspaceLayoutPolicy> = {
  home: {
    id: 'home',
    label: 'Inicio',
    defaults: { browser: false, inspector: false, dock: false },
    allowBrowser: false,
    allowInspector: false,
    allowDock: true,
  },
  record: {
    id: 'record',
    label: 'Lienzo',
    defaults: { browser: false, inspector: true, dock: false },
    allowBrowser: true,
    allowInspector: true,
    allowDock: true,
  },
  mix: {
    id: 'mix',
    label: 'Mezcla',
    defaults: { browser: false, inspector: false, dock: false },
    allowBrowser: true,    // U07: Universal JMC Browser accessible on demand in Mezcla (default closed)
    allowInspector: false,
    allowDock: true,
  },
  edit: {
    id: 'edit',
    label: 'Edición',
    defaults: { browser: false, inspector: false, dock: false },
    allowBrowser: true,
    allowInspector: true,
    allowDock: true,
  },
  piano: {
    id: 'piano', label: 'Piano Roll',
    defaults: { browser: false, inspector: false, dock: false },
    allowBrowser: true, allowInspector: false, allowDock: false,
  },
  rack: {
    id: 'rack', label: 'Rack DSP',
    defaults: { browser: false, inspector: false, dock: false },
    allowBrowser: true, allowInspector: false, allowDock: false,
  },
  smart: {
    id: 'smart',
    label: 'Smart Session',
    defaults: { browser: false, inspector: false, dock: false },
    allowBrowser: false,
    allowInspector: false,
    allowDock: true,
  },
  export: {
    id: 'export',
    label: 'Exportación',
    defaults: { browser: false, inspector: false, dock: false },
    allowBrowser: false,
    allowInspector: false,
    allowDock: false,
  },
  system: {
    id: 'system',
    label: 'Sistema',
    defaults: { browser: false, inspector: false, dock: false },
    allowBrowser: false,
    allowInspector: false,
    allowDock: false,
  },
};

export type WorkspaceLayoutMap = Record<WorkspaceId, WorkspacePanelState>;

export function createDefaultWorkspaceLayouts(): WorkspaceLayoutMap {
  return {
    home: { ...WORKSPACE_LAYOUT_POLICIES.home.defaults },
    record: { ...WORKSPACE_LAYOUT_POLICIES.record.defaults },
    mix: { ...WORKSPACE_LAYOUT_POLICIES.mix.defaults },
    edit: { ...WORKSPACE_LAYOUT_POLICIES.edit.defaults },
    piano: { ...WORKSPACE_LAYOUT_POLICIES.piano.defaults },
    rack: { ...WORKSPACE_LAYOUT_POLICIES.rack.defaults },
    smart: { ...WORKSPACE_LAYOUT_POLICIES.smart.defaults },
    export: { ...WORKSPACE_LAYOUT_POLICIES.export.defaults },
    system: { ...WORKSPACE_LAYOUT_POLICIES.system.defaults },
  };
}

export function sanitizeWorkspacePanelState(
  workspace: WorkspaceId,
  candidate?: Partial<WorkspacePanelState> | null
): WorkspacePanelState {
  const policy = WORKSPACE_LAYOUT_POLICIES[workspace] ?? WORKSPACE_LAYOUT_POLICIES.home;
  return {
    browser: policy.allowBrowser ? Boolean(candidate?.browser ?? policy.defaults.browser) : false,
    inspector: policy.allowInspector ? Boolean(candidate?.inspector ?? policy.defaults.inspector) : false,
    dock: policy.allowDock ? Boolean(candidate?.dock ?? policy.defaults.dock) : false,
  };
}

export function loadWorkspaceLayouts(): WorkspaceLayoutMap {
  const defaults = createDefaultWorkspaceLayouts();
  if (typeof window === 'undefined') return defaults;
  try {
    const raw = window.localStorage.getItem(WORKSPACE_LAYOUT_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<Record<WorkspaceId, Partial<WorkspacePanelState>>>;
    const result = createDefaultWorkspaceLayouts();
    for (const id of Object.keys(WORKSPACE_LAYOUT_POLICIES) as WorkspaceId[]) {
      if (parsed && parsed[id]) {
        // S11: Inspector always starts hidden on startup/load; user toggles it explicitly.
        result[id] = sanitizeWorkspacePanelState(id, parsed[id]);
      }
    }
    return result;
  } catch {
    return defaults;
  }
}

export function saveWorkspaceLayouts(layouts: WorkspaceLayoutMap): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WORKSPACE_LAYOUT_STORAGE_KEY, JSON.stringify(layouts));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function loadSidebarExpanded(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return window.innerWidth >= 1440;
  } catch {
    return false;
  }
}

export function saveSidebarExpanded(expanded: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(expanded));
  } catch {
    // Ignore storage errors
  }
}

/**
 * Responsive viewport safety guard: prevents contextual side panels from crushing the
 * primary stage on compact desktop windows (1024px-1366px or Windows 125%-150% DPI scaling).
 */
export function resolveEffectivePanelState(
  workspace: WorkspaceId,
  saved: WorkspacePanelState,
  viewportWidth: number
): WorkspacePanelState {
  const clean = sanitizeWorkspacePanelState(workspace, saved);
  if (viewportWidth < 1024) {
    return { ...clean, inspector: clean.inspector && !clean.browser };
  }
  if (viewportWidth < 1240 && clean.browser && clean.inspector) {
    return { browser: clean.browser, inspector: false, dock: clean.dock };
  }
  return clean;
}
