/**
 * JMC STUDIO · ATLAS 3.4.0 — WORKSPACE RECOVERY
 * WorkspaceLayoutManager: per-workspace layout policies, persistence, responsive safety,
 * and one-click reset. Guarantees each workspace gives maximum visual priority to its
 * primary tool and never duplicates native contextual inspectors.
 */

export type WorkspaceId = 'home' | 'record' | 'mix' | 'edit' | 'smart' | 'export';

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

export const WORKSPACE_LAYOUT_STORAGE_KEY = 'jmc.atlas.workspaceLayouts.v340';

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
    label: 'Grabación',
    defaults: { browser: false, inspector: false, dock: false },
    allowBrowser: true,
    allowInspector: false, // Grabación already owns its native INSPECTOR DE TOMA
    allowDock: true,
  },
  mix: {
    id: 'mix',
    label: 'Mezcla',
    defaults: { browser: false, inspector: false, dock: false },
    allowBrowser: false,   // Mezcla owns PluginBrowserDrawer + full Console
    allowInspector: false, // Mezcla owns its integrated contextual Mix Inspector
    allowDock: false,
  },
  edit: {
    id: 'edit',
    label: 'Edición',
    defaults: { browser: false, inspector: false, dock: false },
    allowBrowser: true,
    allowInspector: true,
    allowDock: true,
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
};

export type WorkspaceLayoutMap = Record<WorkspaceId, WorkspacePanelState>;

export function createDefaultWorkspaceLayouts(): WorkspaceLayoutMap {
  return {
    home: { ...WORKSPACE_LAYOUT_POLICIES.home.defaults },
    record: { ...WORKSPACE_LAYOUT_POLICIES.record.defaults },
    mix: { ...WORKSPACE_LAYOUT_POLICIES.mix.defaults },
    edit: { ...WORKSPACE_LAYOUT_POLICIES.edit.defaults },
    smart: { ...WORKSPACE_LAYOUT_POLICIES.smart.defaults },
    export: { ...WORKSPACE_LAYOUT_POLICIES.export.defaults },
  };
}

export function sanitizeWorkspacePanelState(
  workspace: WorkspaceId,
  candidate?: Partial<WorkspacePanelState> | null
): WorkspacePanelState {
  const policy = WORKSPACE_LAYOUT_POLICIES[workspace];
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

/**
 * Responsive viewport safety guard: prevents side panels from crushing the primary
 * stage on compact screens (e.g. 1024px or split-window desktop views).
 */
export function resolveEffectivePanelState(
  workspace: WorkspaceId,
  saved: WorkspacePanelState,
  viewportWidth: number
): WorkspacePanelState {
  const clean = sanitizeWorkspacePanelState(workspace, saved);
  if (viewportWidth < 1024) {
    return { browser: false, inspector: false, dock: clean.dock };
  }
  if (viewportWidth < 1240 && clean.browser && clean.inspector) {
    return { browser: clean.browser, inspector: false, dock: clean.dock };
  }
  return clean;
}
