/**
 * JMC Studio ATLAS — Canonical Studio Channel State (Fase 4 — Studio One Logic).
 *
 * Single source of truth for every channel's monitoring, recording, routing, and plugin state.
 * Eliminates the legacy `monitorMode` vs `inputMonitorEnabled` duality and per-camera localStorage overrides.
 *
 * Strict UI Invariants:
 *  1. SELECT_TRACK / SELECT_CAMERA NEVER mutates `monitorEnabled`, `recArmed`, or MIDI routing.
 *  2. `monitorEnabled` (MON) can ONLY be toggled from the Mixer channel strip (`source === 'mixer'`).
 *  3. Loading/unloading a plugin or opening/closing its editor NEVER mutates `monitorEnabled`
 *     or creates a duplicate audio instance.
 */
import type { TrackState } from './studio';

export interface CanonicalInputRoute {
  deviceId: string;
  mode: 'mono' | 'stereo';
  channelL: number; // 0-based physical input index (UMC1820 In 1 = 0)
  channelR: number;
}

export interface CanonicalPluginSlot {
  slotId: string;
  instanceId?: string;
  path: string;
  name: string;
  vendor: string;
  classIndex: number;
  isInstrument: boolean;
  bypassed: boolean;
  editorOpen: boolean;
  stateBase64?: string;
}

export interface CanonicalChannelState {
  trackId: number;
  name: string;
  kind: 'audio' | 'instrument';
  recArmed: boolean;
  monitorEnabled: boolean;
  muted: boolean;
  solo: boolean;
  gain: number;
  pan: number;
  inputRoute: CanonicalInputRoute;
  outputBusId: string;
  instrument: CanonicalPluginSlot | null;
  inserts: CanonicalPluginSlot[];
}

export interface CanonicalStudioStoreState {
  selectedTrackId: number | null;
  selectedCameraId: number | null;
  channels: Record<number, CanonicalChannelState>;
}

export type CanonicalStudioAction =
  | { type: 'SELECT_TRACK'; trackId: number | null }
  | { type: 'SELECT_CAMERA'; cameraId: number | null }
  | { type: 'UPSERT_CHANNEL'; channel: CanonicalChannelState }
  | { type: 'SET_MONITOR'; trackId: number; enabled: boolean; source: 'mixer' | 'readonly_panel' }
  | { type: 'SET_REC_ARMED'; trackId: number; armed: boolean }
  | { type: 'SET_MUTE'; trackId: number; muted: boolean }
  | { type: 'SET_SOLO'; trackId: number; solo: boolean }
  | { type: 'SET_INPUT_ROUTE'; trackId: number; inputRoute: CanonicalInputRoute }
  | { type: 'SET_OUTPUT_BUS'; trackId: number; outputBusId: string }
  | { type: 'SET_INSTRUMENT'; trackId: number; instrument: CanonicalPluginSlot | null }
  | { type: 'SET_INSERT'; trackId: number; slotIndex: number; plugin: CanonicalPluginSlot | null }
  | { type: 'SET_EDITOR_OPEN'; trackId: number; isInstrument: boolean; slotIndex: number; open: boolean };

/**
 * Pure reducer enforcing all Fase 4 Studio One invariants.
 */
export function canonicalStudioReducer(
  state: CanonicalStudioStoreState,
  action: CanonicalStudioAction
): CanonicalStudioStoreState {
  switch (action.type) {
    case 'SELECT_TRACK':
      // Invariant 1: Selecting a track NEVER mutates monitorEnabled, recArmed, or routing.
      return { ...state, selectedTrackId: action.trackId };

    case 'SELECT_CAMERA':
      // Invariant 1: Selecting a camera NEVER mutates monitorEnabled, recArmed, or routing.
      return { ...state, selectedCameraId: action.cameraId };

    case 'UPSERT_CHANNEL':
      return {
        ...state,
        channels: { ...state.channels, [action.channel.trackId]: action.channel },
      };

    case 'SET_MONITOR': {
      // Invariant 2: MON can ONLY be changed from the Mixer channel strip.
      if (action.source !== 'mixer') return state;
      const ch = state.channels[action.trackId];
      if (!ch || ch.monitorEnabled === action.enabled) return state;
      return {
        ...state,
        channels: {
          ...state.channels,
          [action.trackId]: { ...ch, monitorEnabled: action.enabled },
        },
      };
    }

    case 'SET_REC_ARMED': {
      const ch = state.channels[action.trackId];
      if (!ch || ch.recArmed === action.armed) return state;
      return {
        ...state,
        channels: {
          ...state.channels,
          [action.trackId]: { ...ch, recArmed: action.armed },
        },
      };
    }

    case 'SET_MUTE': {
      const ch = state.channels[action.trackId];
      if (!ch || ch.muted === action.muted) return state;
      return {
        ...state,
        channels: {
          ...state.channels,
          [action.trackId]: { ...ch, muted: action.muted },
        },
      };
    }

    case 'SET_SOLO': {
      const ch = state.channels[action.trackId];
      if (!ch || ch.solo === action.solo) return state;
      return {
        ...state,
        channels: {
          ...state.channels,
          [action.trackId]: { ...ch, solo: action.solo },
        },
      };
    }

    case 'SET_INPUT_ROUTE': {
      const ch = state.channels[action.trackId];
      if (!ch) return state;
      return {
        ...state,
        channels: {
          ...state.channels,
          [action.trackId]: { ...ch, inputRoute: { ...action.inputRoute } },
        },
      };
    }

    case 'SET_OUTPUT_BUS': {
      const ch = state.channels[action.trackId];
      if (!ch) return state;
      return {
        ...state,
        channels: {
          ...state.channels,
          [action.trackId]: { ...ch, outputBusId: action.outputBusId || 'master' },
        },
      };
    }

    case 'SET_INSTRUMENT': {
      // Invariant 3: Loading/unloading an instrument NEVER modifies monitorEnabled or recArmed.
      const ch = state.channels[action.trackId];
      if (!ch) return state;
      return {
        ...state,
        channels: {
          ...state.channels,
          [action.trackId]: { ...ch, instrument: action.instrument },
        },
      };
    }

    case 'SET_INSERT': {
      // Invariant 3: Loading/unloading an insert NEVER modifies monitorEnabled or recArmed.
      const ch = state.channels[action.trackId];
      if (!ch || action.slotIndex < 0 || action.slotIndex >= 8) return state;
      const nextInserts = [...ch.inserts];
      if (action.plugin) {
        nextInserts[action.slotIndex] = action.plugin;
      } else {
        nextInserts.splice(action.slotIndex, 1);
      }
      return {
        ...state,
        channels: {
          ...state.channels,
          [action.trackId]: { ...ch, inserts: nextInserts },
        },
      };
    }

    case 'SET_EDITOR_OPEN': {
      // Invariant 3: Opening/closing an editor NEVER modifies monitorEnabled or spawns a second instance.
      const ch = state.channels[action.trackId];
      if (!ch) return state;
      if (action.isInstrument && ch.instrument) {
        return {
          ...state,
          channels: {
            ...state.channels,
            [action.trackId]: {
              ...ch,
              instrument: { ...ch.instrument, editorOpen: action.open },
            },
          },
        };
      }
      if (!action.isInstrument && ch.inserts[action.slotIndex]) {
        const nextInserts = [...ch.inserts];
        nextInserts[action.slotIndex] = { ...nextInserts[action.slotIndex], editorOpen: action.open };
        return {
          ...state,
          channels: {
            ...state.channels,
            [action.trackId]: { ...ch, inserts: nextInserts },
          },
        };
      }
      return state;
    }

    default:
      return state;
  }
}

/**
 * Derive a single canonical boolean `monitorEnabled` from legacy TrackState without 'auto' side-effects.
 */
export function resolveCanonicalMonitorEnabled(track: TrackState): boolean {
  if (typeof track.mix.inputMonitorEnabled === 'boolean') {
    return track.mix.inputMonitorEnabled;
  }
  return track.mix.monitorMode === 'on';
}

/**
 * Convert legacy TrackState into CanonicalChannelState.
 */
export function trackToCanonicalChannel(track: TrackState, armedTrackId: number | null): CanonicalChannelState {
  const vsti = track.mix.vstiInstrument;
  const isInst = Boolean(track.midiClip || vsti);
  const route = track.inputRoute;
  const stereo = route ? !route.mono : false;
  const chL = Math.max(0, Number(route?.leftChannel ?? 0) || 0);
  const chR = stereo ? Math.max(0, Number(route?.rightChannel ?? chL + 1) || chL + 1) : chL;

  return {
    trackId: track.id,
    name: track.name,
    kind: isInst ? 'instrument' : 'audio',
    recArmed: armedTrackId === track.id,
    monitorEnabled: resolveCanonicalMonitorEnabled(track),
    muted: Boolean(track.mix.muted),
    solo: Boolean(track.mix.solo),
    gain: Number.isFinite(track.mix.volume) ? track.mix.volume : 1,
    pan: Number.isFinite(track.mix.pan) ? track.mix.pan : 0,
    inputRoute: {
      deviceId: route?.deviceId || 'default',
      mode: stereo ? 'stereo' : 'mono',
      channelL: chL,
      channelR: chR,
    },
    outputBusId: track.mix.busId || 'master',
    instrument: vsti
      ? {
          slotId: vsti.instanceId,
          instanceId: vsti.instanceId,
          path: vsti.pluginPath,
          name: vsti.pluginName,
          vendor: vsti.vendor || 'VST3',
          classIndex: 0,
          isInstrument: true,
          bypassed: Boolean(vsti.bypassed),
          editorOpen: false,
          stateBase64: vsti.stateChunkBase64,
        }
      : null,
    inserts: (track.mix.vstInserts ?? []).map((ins) => ({
      slotId: ins.instanceId,
      instanceId: ins.instanceId,
      path: ins.pluginPath,
      name: ins.pluginName,
      vendor: ins.vendor || 'VST3',
      classIndex: 0,
      isInstrument: false,
      bypassed: Boolean(ins.bypassed),
      editorOpen: false,
      stateBase64: ins.stateChunkBase64,
    })),
  };
}
