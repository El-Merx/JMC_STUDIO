import { resolveTrackInsertOrder } from './audio/trackInsertOrder';
import { planRehearsalCountIn } from './utils/rehearsalCountIn';
import { clearTakeMedia } from './utils/takeMedia';
import {warmRecorder} from './utils/recorderPreflight';
import versionInfo from '../version.json';
import { resolveCanonicalMonitorEnabled } from './types/canonicalStudio';
import { nativeMasterClock } from './audio/nativeMasterClock';
import { unifiedEngineClient } from './audio/unifiedEngineClient';
import {mapSequential,recordingAnchor,uiInterval} from "./utils/atlas";
import {AudioPriorityGovernor} from "./utils/audioPriorityGovernor";
import {freezeEligible,freezeSlots,freezeKey,matchesFreeze,freezeRenderTrack,type PreparedFreeze,type FreezeContext} from './utils/smartFreeze';
import { SystemCenter } from './components/SystemCenter';
import { OriginPanel } from './components/OriginPanel';
import { origin } from './utils/originRuntime';
import * as ReactU1 from "react";
import * as JsxU1 from "react/jsx-runtime";
import {createDesktopExtras,captureRoute,inspectMidi,clearInspectedMidi,readRoute,streamMatches} from "./utils/desktopU1.mjs";
import {buildPairedMetricGrid,midiMeterAt,type MeterBeatGrid} from './utils/tempoAnalysis';
import {matchRecordedAudio,plausibleAvMatch} from './utils/avAlign';
import {exportRange,visualPlan,captureVideoTrim,type ExportScope} from './utils/avRange';
import {clipRegions,renderClipAudio,originalClipAudio,playbackClipTrack,hasMovedClips,clipExtent,clipSourceTime,clipVisible,regionStart,type ClipRegion} from './utils/clipEditing';
import {sessionPlaybackPlan,audioEditorTracks,type RenderTiming,type RenderPhase} from './utils/sessionPlayback';
import { recordingStart, trackEnd, type EditorMarker } from './utils/editorMath';
import { RecoveryPanel } from './components/RecoveryPanel';
import { snapshotTrack, restorePcm } from './utils/recovery';
import { cameras, sessionChannels, masterGuide, chooseTempoTrack, migrateBacking, prepareBacking } from './utils/backingTracks';
import { musicRequest, scaleGrid } from './utils/musicClient';
import { exportMasterWav } from './utils/wavExport';
import {readNativeMasterHeader} from './utils/nativeMasterWav';
import { VisualInspector } from './components/VisualInspector';
import { ReferencePanel, type NativeMidiTrackSelection } from './components/ReferencePanel';
import { MidiPianoRollModal } from './components/MidiPianoRollModal';
import { AtlasBrowserDock, type DragPluginPayload } from './components/AtlasBrowserDock';
import { createDefaultDspSlot } from './audio/signalDspRack';
import type { SignalDspProcessorType } from './types/studio';
import { createVst3Instance, deleteVst3Instance, getVst3RackState, openVst3NativeGui, VstHostRequestError } from './utils/vstHostClient';
import {SessionCommandBarrier,retireProjectTracks} from './utils/sessionTransition';
import { AtlasBottomDock, type BottomDockTab } from './components/AtlasBottomDock';
import { AtlasStatusBar } from './components/AtlasStatusBar';
import { SystemWorkspace, type SystemSectionId } from './components/SystemWorkspace';
import {
  WORKSPACE_LAYOUT_POLICIES,
  createDefaultWorkspaceLayouts,
  loadSidebarExpanded,
  loadWorkspaceLayouts,
  resolveEffectivePanelState,
  saveSidebarExpanded,
  saveWorkspaceLayouts,
  type WorkspaceId,
  type WorkspaceLayoutMap,
  type WorkspacePanelState,
} from './utils/workspaceLayout';
import type { ParsedNativeMidiFile } from './utils/midiNative';
import { editGrid, importAudio, wavBlob } from './utils/reference';
import { startNativeRecording, stopNativeRecording, fetchNativeChannelWav, decodeNativeVstiTake, discardNativeRecording } from './utils/signalCoreClient';
import {
  configureAudioDevice,
  getAudioDeviceStatus,
  isUnifiedDeviceActive,
  syncNativeInputTaps,
  syncNativeMaster,
  syncNativeMonitorChannels,
  type NativeMonitorSlotConfig,
} from './utils/audioDeviceClient';
import { outputAspect } from './utils/exportComposition';
import { useCallback, useEffect, useMemo, useRef, useState, useLayoutEffect } from 'react';
import {
  AlertCircle,
  AudioLines,
  Download,
  Home,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Video,
  X,
} from 'lucide-react';
import { studioAudioEngine } from './audio/StudioAudioEngine';
import { midiLiveService } from './audio/midiLiveService';
import { ExportModal } from './components/ExportModal';
import { HardwareModal } from './components/HardwareModal';
import { MixerPanel } from './components/MixerPanel';
import { ProjectsModal } from './components/ProjectsModal';
import { StageToolbar } from './components/StageToolbar';
import { TimelineWaveformBar } from './components/TimelineWaveformBar';
import { TrackTimeline } from './components/TrackTimeline';
import { Maximize, Minimize, Play, Pause } from 'lucide-react';
import { SignalDiagnostics } from "./components/SignalDiagnostics";
import { TopTransportBar } from './components/TopTransportBar';
import { VuMeter } from './components/VuMeter';
import { VideoTile } from './components/VideoTile';
import { useMediaHardware } from './hooks/useMediaHardware';
import {
  createDefaultExportVisual,
  createDefaultMixSettings,
  createInitialTracks,
  type AspectRatio,
  type CountInMode,
  type ChannelMixSettings,
  type CountInState,
  type DurationMode,
  type ExportConfig,
  type ExportVisualSettings,
  type GridTemplate,
  type LoopRange,
  type MasterSettings,
  type MetronomeSettings,
  type TrackState,
  type TransportStatus,
  type VstPluginSlot,
} from './types/studio';
import {
  computeEffectiveAudible,
  computeMidiClipDurationSec,
  computePlaybackStartOffset,
  computeProjectDuration, formatTimecode,
  computeVideoDriftCorrection,
  faderToGain,
} from './utils/audioMath';
import { getGridSpec } from './utils/gridLayout';
import {
  deleteProjectFromDb,
  listSavedProjects,
  loadProjectFromDb,
  saveProjectToDb,
  type SavedProjectRecord,
  type SavedProjectSummary,
} from './utils/projectStorage';
import {
  exportCompositeVideo,
  pickSupportedVideoMimeType,
  triggerBlobDownload,
} from './utils/videoExporter';
import {
  computeWaveformPeaks,
  mixTrackWaveforms,
  normalizeLoopRange,
} from './utils/waveformMath';
import { analyzeReferenceTempo, type ReferenceTempoAnalysis } from './utils/tempoAnalysis';

// Wait for the decoder's first frame, not for an arbitrary fixed pre-roll.
// A defective/missing video must not block the audio transport indefinitely.
function prepareVideoFrame(video:HTMLVideoElement):Promise<boolean>{
  if(!video.seeking&&video.readyState>=2)return Promise.resolve(true);
  return new Promise(resolve=>{
    const clean=()=>{clearTimeout(timer);video.removeEventListener('loadeddata',check);video.removeEventListener('canplay',check);video.removeEventListener('seeked',check);video.removeEventListener('error',fail);};
    const done=(ready:boolean)=>{clean();resolve(ready);};
    const check=()=>{if(!video.seeking&&video.readyState>=2)done(true);};
    const fail=()=>done(false);
    const timer=setTimeout(fail,2500);
    video.addEventListener('loadeddata',check);video.addEventListener('canplay',check);video.addEventListener('seeked',check);video.addEventListener('error',fail);
    video.preload='auto';check();
  });
}
const EMPTY_COUNT_IN: CountInState = {
  active: false,
  currentBar: 0,
  totalBars: 1,
  currentBeat: 0,
  beatsPerBar: 4,
  beatsRemaining: 0,
  displayLabel: '',
  subLabel: '',
};

function sanitizeFilename(name: string): string {
  return (
    name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toLowerCase() || 'pista'
  );
}

function readVideoDuration(url: string): Promise<number> {
  return new Promise((resolve) => {
    const temp = document.createElement('video');
    temp.preload = 'metadata';
    const done = (dur: number) => {
      temp.src = '';
      resolve(Number.isFinite(dur) && dur > 0 ? dur : 0);
    };
    temp.onloadedmetadata = () => {
      if (temp.duration === Infinity) {
        temp.currentTime = 1e6;
        temp.ontimeupdate = () => {
          temp.ontimeupdate = null;
          done(temp.duration);
        };
      } else {
        done(temp.duration);
      }
    };
    temp.onerror = () => done(0);
    temp.src = url;
  });
}

const {InputRoute,PanelGrip}=createDesktopExtras(ReactU1,JsxU1);
export default function App() {
  const [template, setTemplate] = useState<GridTemplate>(4);
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('16:9');
  const [tracks, setTracks] = useState<TrackState[]>(createInitialTracks);
  const [armedTrackId, setArmedTrackId] = useState<number>(0);
  const [forceLiveTrackId, setForceLiveTrackId] = useState<number | null>(null);

  const [durationMode, setDurationMode] = useState<DurationMode>('reference');
  const [fixedDurationSec, setFixedDurationSec] = useState<number>(30);
  const [loopEnabled, setLoopEnabled] = useState<boolean>(true);
  const [status, setStatus] = useState<TransportStatus>('stopped');
  const [currentTimeSec, setCurrentTimeSec] = useState<number>(0);
  const [rehearsalMode, setRehearsalMode] = useState<CountInMode>('off');
  const [rehearsalBeat, setRehearsalBeat] = useState<number | null>(null);
  const rehearsalAbortRef = useRef<AbortController | null>(null);
  const [countInState, setCountInState] = useState<CountInState>(EMPTY_COUNT_IN);
  const [metroBeat, setMetroBeat] = useState<number>(0);

  const [metronome, setMetronome] = useState<MetronomeSettings>({
    enabled: true,
    bpm: 110,
    timeSignature: '4/4',
    volume: 70,
    countInBars: 1,
    countInMode: '1_bar',
    countInSound: true,
    followReferenceTempo: false,
  });

  const [master, setMaster] = useState<MasterSettings>({
    volume: 80,
    reverbRoom: 'small_room',
    compressorEnabled: true,
  });

  // Mixer starts collapsed so the multitrack video grid commands 75-80%+ of the viewport
  const [mixerDock, setMixerDock] = useState<Partial<Record<WorkspaceId, boolean>>>(() => {
    try { return JSON.parse(localStorage.getItem("jmc.canvas.mixer") || "{}") || {}; } catch { return {}; }
  });
  useEffect(() => { try { localStorage.setItem("jmc.canvas.mixer", JSON.stringify(mixerDock)); } catch {} }, [mixerDock]);
  const [workspace, setWorkspace] = useState<WorkspaceId>(()=>{try{return localStorage.getItem('jmc-start-workspace-v2')==='record'?'record':'home';}catch{return 'home';}});
  const [systemSection, setSystemSection] = useState<SystemSectionId>('audio');
  const [sidebarExpanded, setSidebarExpanded] = useState<boolean>(() => loadSidebarExpanded());
  useEffect(() => { saveSidebarExpanded(sidebarExpanded); }, [sidebarExpanded]);
  const [startWorkspace,setStartWorkspace]=useState<'record'|'home'>(()=>{try{return localStorage.getItem('jmc-start-workspace-v2')==='record'?'record':'home';}catch{return 'home';}});
  useEffect(()=>{try{localStorage.setItem('jmc-start-workspace-v2',startWorkspace);}catch{}},[startWorkspace]);
  const [focusMode,setFocusMode]=useState(false);
  const [editMode,setEditMode]=useState<'audio'|'video'|'sync'>('audio');
  const stageRef=useRef<HTMLElement>(null);
  const [fullPreview,setFullPreview]=useState(false);
  const [previewControls,setPreviewControls]=useState(true);
  const previewTimer=useRef<number|undefined>(undefined);
  const fullscreenExitAt=useRef(0);
  const wasFullPreview=useRef(false);
  const revealPreviewControls=useCallback(()=>{setPreviewControls(true);window.clearTimeout(previewTimer.current);previewTimer.current=window.setTimeout(()=>setPreviewControls(false),2600);},[]);
  useEffect(()=>{const changed=()=>{const active=document.fullscreenElement===stageRef.current&&!!stageRef.current;if(wasFullPreview.current&&!active)fullscreenExitAt.current=performance.now();wasFullPreview.current=active;setFullPreview(active);if(active)revealPreviewControls();else{window.clearTimeout(previewTimer.current);setPreviewControls(true);}};document.addEventListener('fullscreenchange',changed);return()=>{document.removeEventListener('fullscreenchange',changed);window.clearTimeout(previewTimer.current);};},[revealPreviewControls]);
  const toggleFullPreview=useCallback(async()=>{try{if(!stageRef.current)return;if(document.fullscreenElement===stageRef.current){await document.exitFullscreen();return;}if(document.fullscreenElement)return;await stageRef.current.requestFullscreen();}catch{setBannerNotice('No se pudo abrir pantalla completa en este entorno.');}},[]);

  const selectImageTake=useCallback((id:number)=>{if(['recording','counting_in','exporting'].includes(statusRef.current)||document.fullscreenElement)return;setSelectedTrackId(id);setWorkspaceLayouts(prev=>({...prev,edit:{...prev.edit,browser:false,inspector:true}}));},[]);

  const [monitorScope,setMonitorScope]=useState<'composition'|'take'>('composition');
  const [audioOnlyPreview,setAudioOnlyPreview]=useState(false);const audioOnlyPreviewRef=useRef(false);
  // Session-only preview cache. Never serialize object URLs or replace source media.
  const [previewProxies,setPreviewProxies]=useState<Record<number,{source:string;url:string}>>({});
  const previewProxiesRef=useRef(previewProxies);
  previewProxiesRef.current=previewProxies;
  const proxyAbortRef=useRef<AbortController|null>(null);
  const [proxyBusy,setProxyBusy]=useState<number|null>(null);
  const [useProxyPreview,setUseProxyPreview]=useState(true);
  const [smartBusy,setSmartBusy]=useState(false);
  const smartBusyRef=useRef(false);
  const onSmartBusy=(busy:boolean)=>{smartBusyRef.current=busy;setSmartBusy(busy);};
  const [theme, setTheme] = useState<'atlas' | 'flagship-violet' | 'flagship-gold' | 'graphite' | 'warm' | 'violet' | 'ocean' | 'forest' | 'rose' | 'obsidian' | 'midnight' | 'copper' | 'aurora' | 'neon' | 'slate' | 'ruby' | 'lavender' | 'sand'>(() => {
    try { const v=localStorage.getItem('jmc-theme'); return v==='atlas'||v==='flagship-violet'||v==='flagship-gold'||v==='graphite'||v==='warm'||v==='violet'||v==='ocean'||v==='forest'||v==='rose'||v==='obsidian'||v==='midnight'||v==='copper'||v==='aurora'||v==='neon'||v==='slate'||v==='ruby'||v==='lavender'||v==='sand'?v:'atlas'; } catch { return 'atlas'; }
  });
  const cycleFlagshipTheme = () => {
    setTheme((cur) => (cur === 'atlas' ? 'flagship-violet' : cur === 'flagship-violet' ? 'flagship-gold' : 'atlas'));
  };
  const flagshipThemeLabel =
    theme === 'flagship-violet' ? 'AI Violet' : theme === 'flagship-gold' ? 'Studio Gold' : theme === 'atlas' ? 'Obsidian Mint' : theme;
  useEffect(() => {
    try { localStorage.setItem('jmc-theme', theme); } catch {}
    void fetch('/api/system/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-jmc-studio': '1' },
      body: JSON.stringify({ theme }),
    }).catch(() => {});
  }, [theme]);
  const switchWorkspace = (mode: WorkspaceId) => {
    if(smartBusyRef.current||statusRef.current==='exporting')return;
    // A legacy Rack destination is an action in Mezcla, never a separate page.
    if(mode==='rack'){mode='mix';setRackOpenRequest(v=>v+1);}
    else if(mode!==workspace)setRackOpenRequest(0);
    if((mode==='home'||mode==='smart'||mode==='export'||mode==='system')&&['recording','counting_in'].includes(statusRef.current))return;
    if(mode!=='edit'&&document.fullscreenElement===stageRef.current&&stageRef.current)void document.exitFullscreen().catch(()=>{});
    if (mode==='piano' && workspace!=='piano') previousPianoWorkspace.current=workspace;
    setWorkspace(mode);
    setReferenceOpen(mode==='smart');setExportModalOpen(mode==='export');

  };
  const openSystemSection = (sec: SystemSectionId) => {
    setSystemSection(sec);
    switchWorkspace('system');
  };
  const [rackOpenRequest, setRackOpenRequest] = useState(0);
  const [recordTimelineOpen,setRecordTimelineOpen]=useState(false);
  const [captureScope,setCaptureScope]=useState<'composition'|'take'>('composition');
  const canDockMixer = workspace === 'record' || workspace === 'piano' || (workspace === 'edit' && editMode !== 'video');
  const openContextRack = () => {
    if (workspace === 'edit' && editMode === 'video') { switchWorkspace('mix'); }
    else if (canDockMixer) { if(workspace==='record')setRecordTimelineOpen(false); setMixerDock(previous => ({...previous, [workspace]: true})); }
    else if (workspace !== 'mix') switchWorkspace('mix');
    setRackOpenRequest(v=>v+1);
  };
  const mixerOpen = workspace === 'mix' || Boolean(canDockMixer && mixerDock[workspace]);
  const toggleMixerView = () => {
    if (workspace === 'mix') switchWorkspace('record');
    else if (canDockMixer) { if(mixerOpen)setRackOpenRequest(0); if(workspace==='record')setRecordTimelineOpen(false); setMixerDock(previous => ({ ...previous, [workspace]: !previous[workspace] })); }
  };
  const [referenceOpen,setReferenceOpen]=useState(false);
  const recordFromRef=useRef(0);
  const [toolbarOpen, setToolbarOpen] = useState<boolean>(true);
  const [hardwareModalOpen, setHardwareModalOpen] = useState<boolean>(false);
  const [exportModalOpen, setExportModalOpen] = useState<boolean>(false);
  const [projectsModalOpen, setProjectsModalOpen] = useState<boolean>(false);
  const [pianoRollTrackId, setPianoRollTrackId] = useState<number | null>(null);
  const previousPianoWorkspace = useRef<WorkspaceId>('edit');
  const openPianoRoll = (id: number) => {
    setPianoRollTrackId(id);
    setSelectedTrackId(id);
    switchWorkspace('piano');
  };
  const [selectedTrackId, setTrackSelection] = useState<number>(0);
  const [rackScope, setRackScope] = useState('track:0');
  const setSelectedTrackId = useCallback((id: number) => {
    setTrackSelection(id);
    setRackScope(`track:${id}`);
  }, []);
  const selectRackScope = (scope: string) => {
    if (scope.startsWith('track:')) setSelectedTrackId(Number(scope.slice(6)));
    else setRackScope(scope);
  };
  const [workspaceLayouts, setWorkspaceLayouts] = useState<WorkspaceLayoutMap>(() => loadWorkspaceLayouts());
  const [viewportWidth, setViewportWidth] = useState<number>(() => (typeof window !== 'undefined' ? window.innerWidth : 1440));
  const [atlasDockTab, setAtlasDockTab] = useState<BottomDockTab>('trace');
  useEffect(() => {
    saveWorkspaceLayouts(workspaceLayouts);
  }, [workspaceLayouts]);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const activeWorkspacePolicy = WORKSPACE_LAYOUT_POLICIES[workspace];
  const activePanels = useMemo<WorkspacePanelState>(
    () => resolveEffectivePanelState(workspace, workspaceLayouts[workspace], viewportWidth),
    [workspace, workspaceLayouts, viewportWidth]
  );
  const canToggleToolDock = activeWorkspacePolicy.allowDock && !(workspace==='edit' && editMode==='video');
  const recordInspector = activePanels.inspector;
  const [clipInspectorHost, setClipInspectorHost] = useState<HTMLDivElement | null>(null);
  const imageInspector = activePanels.inspector;
  const toggleWorkspacePanel = useCallback((panel: keyof WorkspacePanelState) => {
    setWorkspaceLayouts((prev) => {
      const cur = prev[workspace];
      const next={...cur,[panel]:!cur[panel]};
      if(next[panel]&&panel==='browser')next.inspector=false;
      if(next[panel]&&panel==='inspector')next.browser=false;
      return { ...prev, [workspace]: next };
    });
  }, [workspace]);
  const toggleRailPanel = (panel: keyof WorkspacePanelState) => {
    if ((panel==='browser' && !activeWorkspacePolicy.allowBrowser) || (panel==='inspector' && !activeWorkspacePolicy.allowInspector)) {
      switchWorkspace('record');
      setWorkspaceLayouts(prev => ({...prev, record:{...prev.record,[panel]:true,...(panel==='browser'?{inspector:false}:{browser:false})}}));
      return;
    }
    toggleWorkspacePanel(panel);
  };
  const resetActiveWorkspaceLayout = useCallback(() => {
    setWorkspaceLayouts((prev) => ({
      ...prev,
      [workspace]: { ...WORKSPACE_LAYOUT_POLICIES[workspace].defaults },
    }));
  }, [workspace]);
  const resetAllWorkspaceLayouts = useCallback(() => {
    setWorkspaceLayouts(createDefaultWorkspaceLayouts());
  }, []);
  const [inputClipping, setInputClipping] = useState<boolean>(false);
  const [bannerNotice, setBannerNotice] = useState<string | null>(null);

  // Loop A-B range & export visual customization
  const [markers,setMarkers]=useState<EditorMarker[]>([]);
  const [loopRange, setLoopRange] = useState<LoopRange>({
    enabled: false,
    startSec: 0,
    endSec: 0,
  });
  const [exportVisual, setExportVisual] = useState<ExportVisualSettings>(
    createDefaultExportVisual
  );

  // Local IndexedDB sessions state
  const [savedProjects, setSavedProjects] = useState<SavedProjectSummary[]>([]);
  const [currentProjectId, setCurrentProjectId] = useState<string | null>(null);
  const [currentProjectName, setCurrentProjectName] = useState<string>('Nueva sesión');
  const [projectsBusy, setProjectsBusy] = useState<boolean>(false);
  const sessionCommands=useRef(new SessionCommandBarrier());
  const [sessionRevision,setSessionRevision]=useState(0);
  const [projectsStatusMsg, setProjectsStatusMsg] = useState<string | null>(null);

  // Export state
  const [exportProgress, setExportProgress] = useState<number>(0);
  const [exportTiming,setExportTiming]=useState<RenderTiming|null>(null);
  const [exportMixWav,setExportMixWav]=useState<Blob|null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [lastExportFile, setLastExportFile] = useState<{
    blob: Blob;
    filename: string;
  } | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  useEffect(()=>{if(!exportModalOpen){setLastExportFile(null);setExportMixWav(null);}},[exportModalOpen]);

  // Hardware hook (camera, audio input, output sink, Pure Music Mode)
  const hardware = useMediaHardware();

  // Refs for sample-accurate AudioBuffer transport & recording
  const videoElementsRef = useRef<Map<number, HTMLVideoElement>>(new Map());
  const playbackRafRef = useRef<number>(0);
  const playbackStartAudioRef = useRef<number>(0);
  const playbackBaseOffsetRef = useRef<number>(0);
  const scheduledPlayTimersRef = useRef<number[]>([]);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const nativeRecordingSessionRef = useRef<{ id: string; captureVsti: boolean } | null>(null);
  const nativeVideoRecorderRef = useRef<MediaRecorder | null>(null);
  const nativeVideoChunksRef = useRef<Blob[]>([]);
  const nativeVideoStreamRef = useRef<MediaStream | null>(null);
  const nativeVideoMimeRef = useRef<string>('video/webm');
  const nativeVideoStartPerfRef = useRef<number>(0);
  const nativeAudioStartPerfRef = useRef<number>(0);
  const nativeVideoStopPromiseRef = useRef<Promise<Blob | null> | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordDownbeatAudioRef = useRef<number>(0);
  const pendingPcmBufferRef = useRef<AudioBuffer | null>(null);
  const pendingFlushRef=useRef<Promise<AudioBuffer|null>|null>(null);
  const recordCancelledRef = useRef<boolean>(false);
  const recordMaxTimerRef = useRef<number | null>(null);
  const stopRecordingInFlightRef = useRef<boolean>(false);
  const deletingTakeRef = useRef(false);
  const playPreparingRef = useRef(false);
  const playGenerationRef = useRef(0);
  const recordingTrackIdRef = useRef<number | null>(null);
  const preparingRecordingRef=useRef(false);
  const lastDriftFixMsRef = useRef<Map<number, number>>(new Map());
  const [audioSessionKey, setAudioSessionKey] = useState('initial');
  const governorRef=useRef(new AudioPriorityGovernor());

  // ATLAS 4.1.2 P0: Feed authoritative C++ sample clock telemetry into nativeMasterClock.
  // NEVER hard-seek <video> elements from this 100ms HTTP poll — `startPlaybackLoop` is the
  // single smooth audiovisual synchronizer (matching WebAudio playbackRate fluid behavior).
  useEffect(() => {
    let alive = true;
    let inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const res = await fetch('/api/audio/unified/telemetry', { headers: { 'x-jmc-studio': '1' } });
        if (!res.ok) return;
        const data = await res.json();
        if (!alive) return;
        const active = isUnifiedDeviceActive(data);
        const nativeOutput = active || Boolean(data?.owner === 'legacy' && data?.driverOpened && data?.pcmBridgeConnected);
        const key = active
          ? `unified:${data.ownerPid}:${data.sessionEpoch}:${data.telemetry.sampleRate}:${data.telemetry.blockSize}`
          : `${data?.owner || 'none'}:${data?.sessionEpoch || 0}:${data?.effectiveSampleRate || 0}:${data?.effectiveBuffer || 0}`;
        nativeMasterClock.updateFromTelemetry(data?.telemetry ?? null, active);
        governorRef.current.update(key,active,data?.telemetry??null,performance.now());
        studioAudioEngine.setNativeUnifiedEngineActive(active);
        midiLiveService.setAudioSession(key, active ? {
          sampleRate: Number(data.telemetry.sampleRate),
          blockSize: Number(data.telemetry.blockSize),
        } : null, nativeOutput);
        setAudioSessionKey(key);
      } catch {
        /* Do not substitute a driver on a transient control-plane error. */
      } finally {
        inFlight = false;
      }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 100);
    return () => {
      alive = false;
      window.clearInterval(timer);
      governorRef.current.reset();
    };
  }, []);

  // ATLAS 4.1.2 P0: Restore last persisted audio driver on startup; if unavailable, notify explicitly without silent substitution.
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const st = await getAudioDeviceStatus();
        if (!alive || !st) return;
        const req = st.requested;
        if (req && req.backend && req.backend !== 'webaudio') {
          if (st.nativeActive && st.owner === 'unified') {
            studioAudioEngine.setNativeUnifiedEngineActive(true);
            return;
          }
          if (st.state === 'closed') {
            const res = await configureAudioDevice({
              backend: req.backend,
              deviceId: req.deviceId || '',
              outputDeviceId: req.outputDeviceId || '',
              sampleRate: req.sampleRate || 48000,
              bufferSize: req.bufferSize || 128,
              mainOutputPairLeft: req.mainOutputPairLeft ?? 0,
              mainOutputPairRight: req.mainOutputPairRight ?? 1,
              format: req.format || 'float32',
            });
            if (!alive) return;
            if (res.ok && res.status?.nativeActive && res.status.owner === 'unified') {
              studioAudioEngine.setNativeUnifiedEngineActive(true);
              nativeMasterClock.primeOnSeek(0, res.status.active.effectiveSampleRate || req.sampleRate || 48000);
            } else {
              const label = req.deviceId || req.backend.toUpperCase();
              setBannerNotice(
                `Dispositivo guardado no disponible (${label}). Abre Dispositivos para reconectarlo o cambiar explícitamente a WebAudio.`
              );
            }
          }
        }
      } catch {
        /* server offline during initial boot */
      }
    })();
    return () => { alive = false; };
  }, []);
  const referenceBeatGridRef = useRef<MeterBeatGrid | null>(null);

  const cameraTracks = useMemo(() => cameras(tracks, template), [tracks, template]);
  const syncTrack=cameraTracks.find(t=>t.id===selectedTrackId&&t.videoUrl);
  const visualTrack=syncTrack ?? (editMode==='video' ? cameraTracks.find(t=>t.videoUrl) : undefined);
  const activeTracks = useMemo(() => sessionChannels(tracks, template).map(playbackClipTrack), [tracks, template]);
  useEffect(()=>{studioAudioEngine.retainTrackGraphs(new Set(tracks.map(t=>t.id)));},[tracks]);
  const gridSpec = useMemo(() => getGridSpec(template, aspectRatio), [template, aspectRatio]);

  // Keep armedTrackId within visible template bounds
  useEffect(() => {
    if (armedTrackId >= template) {
      setArmedTrackId(0);
    }
  }, [template, armedTrackId]);

  const totalDurationSec = useMemo(
    () => {
      const guide = masterGuide(activeTracks) ?? activeTracks.find((t) => t.audioOnly) ?? chooseTempoTrack(activeTracks);
      const base =
        durationMode === 'reference' && guide
          ? trackEnd(guide)
          : computeProjectDuration(activeTracks, durationMode, fixedDurationSec);
      const movedMax = activeTracks
        .filter(hasMovedClips)
        .map((t) => (t.startSec ?? 0) + t.mix.syncOffsetMs / 1000 + clipExtent(t));
      const midiMax = activeTracks
        .filter((t) => Boolean(t.midiClip?.notes?.length))
        .map((t) => (t.startSec ?? 0) + Math.max(t.durationSec || 0, computeMidiClipDurationSec(t.midiClip)));
      return Math.max(base, ...movedMax, ...midiMax);
    },
    [activeTracks, durationMode, fixedDurationSec]
  );

  const hasAnyTakes = useMemo(
    () => activeTracks.some((t) => Boolean(t.videoUrl || t.audioBuffer || (t.midiClip && t.midiClip.notes.length > 0))),
    [activeTracks]
  );

  const armedTrack = activeTracks[armedTrackId] ?? activeTracks[0];

  // Composite master waveform peaks for TimelineWaveformBar
  const masterWaveformPeaks = useMemo(() => {
    const bucketCount = 190;
    if (!hasAnyTakes || totalDurationSec <= 0) {
      return new Float32Array(bucketCount);
    }
    const inputs = activeTracks
      .map((track, idx) => {
        if (!track.audioBuffer) return null;
        const ch0 = track.audioBuffer.getChannelData(0);
        return {
          peaks: origin()?.peaks(track.audioBuffer, bucketCount, computeWaveformPeaks) ?? computeWaveformPeaks(ch0, bucketCount),
          offsetSec: (track.startSec??0)+track.mix.syncOffsetMs / 1000,
          durationSec: track.audioBuffer.duration,
          audible: computeEffectiveAudible(idx, activeTracks),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    if (inputs.length === 0) {
      return new Float32Array(bucketCount);
    }
    return mixTrackWaveforms(inputs, totalDurationSec, bucketCount);
  }, [activeTracks, hasAnyTakes, totalDurationSec]);

  // Keep refs synced for RAF callbacks
  const activeTracksRef = useRef(activeTracks);
  activeTracksRef.current = activeTracks;
  const totalDurationRef = useRef(totalDurationSec);
  totalDurationRef.current = totalDurationSec;
  const loopEnabledRef = useRef(loopEnabled);
  loopEnabledRef.current = loopEnabled;
  const loopRangeRef = useRef(loopRange);
  loopRangeRef.current = loopRange;
  const statusRef = useRef(status);
  statusRef.current = status;
  useEffect(()=>{
    if(status!=='stopped'&&status!=='paused')proxyAbortRef.current?.abort();
  },[status]);
  useEffect(()=>{
    const stale=Object.entries(previewProxiesRef.current).filter(([id,p])=>!tracks.some(t=>t.id===Number(id)&&t.videoUrl===p.source));
    if(!stale.length)return;
    for(const [,p] of stale)URL.revokeObjectURL(p.url);
    setPreviewProxies(prev=>{
      const next={...prev};
      for(const [id,p] of stale)if(next[Number(id)]?.url===p.url)delete next[Number(id)];
      return next;
    });
  },[tracks]);
  useEffect(()=>()=>{proxyAbortRef.current?.abort();for(const p of Object.values(previewProxiesRef.current))URL.revokeObjectURL(p.url);},[]);
  const preparePreviewProxy=useCallback(async(trackId:number)=>{
    if(proxyAbortRef.current||!['stopped','paused'].includes(statusRef.current))return;
    const t=activeTracksRef.current.find(x=>x.id===trackId);
    if(!t?.blob||!t.videoUrl||!t.audioBuffer||t.audioOnly)return;
    const controller=new AbortController();proxyAbortRef.current=controller;setProxyBusy(trackId);
    try{
      const r=await fetch('/api/native-render/proxy',{
        method:'POST',headers:{'x-jmc-studio':'1','Content-Type':'application/octet-stream'},
        body:t.blob,signal:controller.signal
      });
      if(!r.ok){const error=await r.json().catch(()=>null);throw Error(error?.message||'No se pudo crear el proxy.');}
      const blob=await r.blob();controller.signal.throwIfAborted();
      if(!['stopped','paused'].includes(statusRef.current)||!activeTracksRef.current.some(x=>x.id===trackId&&x.videoUrl===t.videoUrl))return;
      const url=URL.createObjectURL(blob);
      const old=previewProxiesRef.current[trackId];if(old)URL.revokeObjectURL(old.url);
      setPreviewProxies(prev=>({...prev,[trackId]:{source:t.videoUrl!,url}}));
      setUseProxyPreview(true);
      setBannerNotice('Proxy 480p preparado. La exportación conserva el video original.');
    }catch(e){
      if(!controller.signal.aborted)setBannerNotice(e instanceof Error?e.message:String(e));
    }finally{
      if(proxyAbortRef.current===controller){proxyAbortRef.current=null;setProxyBusy(null);}
    }
  },[]);
  const toggleProxyPreview=useCallback(()=>{
    if(!['stopped','paused'].includes(statusRef.current))return;
    setUseProxyPreview(v=>!v);
  },[]);
  const handlePreviewLoaded=useCallback((id:number,el:HTMLVideoElement)=>{
    if(!['stopped','paused'].includes(statusRef.current))return;
    const t=activeTracksRef.current.find(x=>x.id===id);if(!t)return;
    const p=visualPlan(playbackBaseOffsetRef.current,t);
    try{el.currentTime=Math.max(0,Math.min(p.mediaTimeSec,Number.isFinite(el.duration)?Math.max(0,el.duration-.03):p.mediaTimeSec));}catch{}
  },[]);
  const metronomeRef = useRef(metronome);
  metronomeRef.current = metronome;
  const freezeContextRef=useRef<FreezeContext>({room:master.reverbRoom,bpm:metronome.bpm,timeSignature:metronome.timeSignature,followReferenceTempo:metronome.followReferenceTempo??false});
  freezeContextRef.current={room:master.reverbRoom,bpm:metronome.bpm,timeSignature:metronome.timeSignature,followReferenceTempo:metronome.followReferenceTempo??false};
  const freezeCache=useRef(new Map<number,PreparedFreeze>());
  const [frozenIds,setFrozenIds]=useState<ReadonlySet<number>>(new Set());
  const [freezingId,setFreezingId]=useState<number|null>(null);
  const freezeRenderAbort=useRef<AbortController|null>(null);
  const readFreezeStates=useCallback(async(t:TrackState)=>{
    const states=[];
    for(const slot of freezeSlots(t)){
      const response=await getVst3RackState(slot.instanceId);
      if(!response.ok||!response.stateBase64)throw Error('No se pudo capturar estado VST3 de '+slot.pluginName+'.');
      states.push([slot.instanceId,response.stateBase64]);
    }
    return JSON.stringify(states);
  },[]);
  const discardFreeze=useCallback(async(id:number)=>{
    const old=freezeCache.current.get(id);
    if(!old)return;
    freezeCache.current.delete(id);setFrozenIds(new Set(freezeCache.current.keys()));
    if(studioAudioEngine.isNativeUnifiedEngineActive())await unifiedEngineClient.clearFrozenClip(id).catch(()=>{});
    await unifiedEngineClient.releaseStagedAudioBuffer(old.pcm).catch(()=>{});
  },[]);
  useEffect(()=>{
    for(const [id,f] of freezeCache.current){
      const t=activeTracks.find(x=>x.id===id);
      if(!matchesFreeze(t,freezeContextRef.current,f))void discardFreeze(id);
    }
  },[activeTracks,master.reverbRoom,metronome.bpm,metronome.timeSignature,metronome.followReferenceTempo,discardFreeze]);
  useEffect(()=>()=>{freezeRenderAbort.current?.abort();},[]);
  const toggleAudioFreeze=useCallback(async(id:number)=>{
    if(!['stopped','paused'].includes(statusRef.current)||playPreparingRef.current||preparingRecordingRef.current||deletingTakeRef.current)return;
    if(freezeCache.current.has(id)){
      await discardFreeze(id);setBannerNotice('Freeze retirado. La pista conserva su audio DRY y sus efectos.');return;
    }
    const t=activeTracksRef.current.find(x=>x.id===id);
    if(!t||!freezeEligible(t)||!t.audioBuffer)return;
    if(!studioAudioEngine.isNativeUnifiedEngineActive()){
      setBannerNotice('Freeze requiere el motor nativo activo. Selecciona ASIO o WASAPI en Dispositivos.');return;
    }
    if(t.mix.monitorMode==='on'||(t.mix.monitorMode==null&&t.mix.inputMonitorEnabled)){
      setBannerNotice('Desactiva MON y cierra las ventanas VST de esta pista antes de congelarla.');return;
    }
    const key=freezeKey(t,freezeContextRef.current),source=t.audioBuffer;
    // Limit the extra retained PCM per session; the original stays untouched.
    const held=[...freezeCache.current.values()].reduce((sum,f)=>sum+f.pcm.length*8,0);
    if(held+Math.ceil(source.duration*48000)*8>256*1024*1024){
      setBannerNotice('Freeze supera el presupuesto de 256 MiB de PCM de sesión. Descongela otra pista.');return;
    }
    const controller=new AbortController();freezeRenderAbort.current=controller;
    playPreparingRef.current=true;setFreezingId(id);
    try{
      const states=await readFreezeStates(t);
      setBannerNotice('Preparando Freeze de '+t.name+' (el original DRY se conserva)…');
      const pcm=await studioAudioEngine.renderOfflineSignalMix([freezeRenderTrack(t)],0,source.duration,
        {buses:[],masterDsp:[],masterVst:[],masterVolume:1,signal:controller.signal});
      const current=activeTracksRef.current.find(x=>x.id===id);
      if(!current||current.audioBuffer!==source||freezeKey(current,freezeContextRef.current)!==key||await readFreezeStates(current)!==states)
        throw Error('La toma o su cadena de efectos cambió durante Freeze. Vuelve a intentarlo.');
      let peak=0;for(let ch=0;ch<pcm.numberOfChannels;ch++)for(const value of pcm.getChannelData(ch)){if(!Number.isFinite(value))throw Error('Freeze produjo PCM no finito.');peak=Math.max(peak,Math.abs(value));}
      if(peak<=1e-8)throw Error('Freeze produjo silencio. Se conserva el original y no se activa el caché.');
      if(held+pcm.length*8>256*1024*1024)throw Error('Freeze supera el presupuesto PCM de sesión.');
      controller.signal.throwIfAborted();
      freezeCache.current.set(id,{source,key,states,pcm});
      setFrozenIds(new Set(freezeCache.current.keys()));
      setBannerNotice('Freeze preparado: '+t.name+'. Se activa al reproducir con la pista desarmada y MON OFF. Exportación usa los originales y los efectos.');
    }catch(e){if(!controller.signal.aborted)setBannerNotice(e instanceof Error?e.message:String(e));}
    finally{playPreparingRef.current=false;setFreezingId(null);if(freezeRenderAbort.current===controller)freezeRenderAbort.current=null;}
  },[discardFreeze,readFreezeStates]);

  /**
   * In overdub mode the first recorded layer is the musical master. Detect its
   * beat grid and make the click follow that performance instead of letting a
   * fixed BPM slowly walk away from a live take.
   */
  const syncMetronomeToGuide = useCallback((excludeTrackId: number | null, positionSec = 0): ReferenceTempoAnalysis | null => {
    if (!metronomeRef.current.followReferenceTempo) {
      referenceBeatGridRef.current = null;
      return null;
    }

    const referenceTracks = activeTracksRef.current.filter(
      (track) => track.id !== excludeTrackId && (Boolean(track.videoUrl) || Boolean(track.referenceInfo?.grid))
    );
    const guide = chooseTempoTrack(referenceTracks, excludeTrackId);

    if (!guide || (!guide.referenceInfo?.grid && !guide.audioBuffer)) {
      referenceBeatGridRef.current = null;
      if (referenceTracks.length > 0) {
        setBannerNotice(
          'La guía no tiene mapa métrico ni audio decodificado para seguir su pulso. El clic usará el BPM manual.'
        );
      }
      return null;
    }

    const analysis = guide.referenceInfo?.grid
      ? guide.referenceInfo.grid
      : guide.audioBuffer
      ? analyzeReferenceTempo(originalClipAudio(guide.audioBuffer))
      : null;
    if (!analysis || (analysis.confidence < 0.16 && !(guide.referenceInfo?.source==='neural'&&analysis.confidenceMeasured===false) && !guide.referenceInfo?.midi)) {
      referenceBeatGridRef.current = null;
      setBannerNotice(
        'No pude detectar un pulso estable en la primera capa. La guía seguirá sonando, pero el clic conservará el BPM manual. Puedes apagar el clic si no coincide.'
      );
      return null;
    }

    const guideOffsetSec = (guide.startSec??0)+guide.mix.syncOffsetMs / 1000;
    const guideTrimSec = guide.audioOnly ? Math.max(0, guide.trimStartSec || 0) : 0;
    const shiftSec = -guideTrimSec + guideOffsetSec + (metronomeRef.current.clickOffsetMs??0)/1000;
    // F02: Convert beat positions into project timeline while preserving exact meterBeats pairing
    const paired = buildPairedMetricGrid(analysis.beatTimesSec, analysis.meterBeats, shiftSec);
    if (!paired) {
      referenceBeatGridRef.current = null;
      return null;
    }
    referenceBeatGridRef.current = paired;
    const currentSettings = metronomeRef.current;
    const beats = referenceBeatGridRef.current;
    const metric = midiMeterAt(beats,beats.meterBeats,positionSec);
    const nextBeat = beats.findIndex(t=>t>positionSec+0.001);
    const interval = nextBeat>0 ? beats[nextBeat]-beats[nextBeat-1] : nextBeat===0 && beats.length>1 ? beats[1]-beats[0] : 0;
    const localBpm = metric ? Math.min(240,Math.max(40,metric.quarterBpm)) : guide.referenceInfo && interval>0 ? Math.min(240,Math.max(40,Math.round(600/interval)/10)) : analysis.bpm;
    if (Math.abs(currentSettings.bpm - localBpm) >= 0.1) {
      const updated = { ...currentSettings, bpm: localBpm };
      metronomeRef.current = updated;
      setMetronome(updated);
      studioAudioEngine.updateMetronomeSettings(updated);
    }

    setBannerNotice(
      `Clic siguiendo «${guide.name}»: ${localBpm.toFixed(1)} BPM · ${guide.referenceInfo?.midi?(metric?'Mapa MIDI · compás variable/automático':'Mapa MIDI antiguo · reimporta para leer compases'):guide.referenceInfo?.source==='manual'?'Ajuste manual':guide.referenceInfo?.source==='neural'?'IA · verifica el pulso':`Estimación ${Math.round(analysis.confidence*100)}% (no es exactitud)`}. La guía manda sobre el tempo.`
    );
    return analysis;
  }, []);

  // ATLAS 4.1.2 P1: Single authoritative metronome sync for native C++ engine (ASIO/WASAPI)
  // Supports variable MIDI tempo/meter maps (e.g. Historia Negra 3/4 -> 4/4) and guarantees instant mute on disable.
  const syncNativeMetronome = useCallback((settings: MetronomeSettings) => {
    if (!studioAudioEngine.isNativeUnifiedEngineActive()) return;
    const sr = Math.max(8000, nativeMasterClock.getSnapshot().sampleRate || hardware.settings.sampleRatePreferred || 48000);
    const [numStr, denStr] = String(settings.timeSignature || '4/4').split('/');
    const sigNum = Math.max(1, Number(numStr) || 4);
    const sigDen = Math.max(1, Number(denStr) || 4);
    const bpm = settings.bpm || 120;
    const gain = Math.max(0, Math.min(2, faderToGain(settings.volume ?? 70) * 0.65));
    void unifiedEngineClient.setTempo(bpm, sigNum, sigDen).catch(() => {});
    const grid = settings.followReferenceTempo ? referenceBeatGridRef.current : null;
    if (grid && grid.length > 0) {
      const meters = grid.meterBeats;
      const beats = grid.map((sec, idx) => ({
        samplePos: Math.max(0, Math.round(sec * sr)),
        downbeat: meters && meters[idx] ? meters[idx].beat === 1 : idx % sigNum === 0,
      }));
      void unifiedEngineClient.setMetronomeGrid(beats).catch(() => {});
    } else {
      void unifiedEngineClient.setMetronomeGrid([]).catch(() => {});
    }
    void unifiedEngineClient.setMetronome(Boolean(settings.enabled), gain).catch(() => {});
  }, [hardware.settings.sampleRatePreferred]);

  // Load saved local sessions list on mount
  const updateMetronomeFromControl = useCallback((patch: Partial<MetronomeSettings>, alignTap = false) => {
    const old = metronomeRef.current;
    const next = {...old, ...patch};
    const playing = statusRef.current === 'playing';
    const nativeActive = studioAudioEngine.isNativeUnifiedEngineActive();
    const now = playing ? studioAudioEngine.getAudioCurrentTime() : 0;
    const position = playing
      ? (nativeActive
          ? nativeMasterClock.getInterpolatedProjectTimeSec()
          : playbackBaseOffsetRef.current + Math.max(0, now - playbackStartAudioRef.current))
      : 0;
    if (alignTap && playing) next.manualPhaseSec = position - (next.clickOffsetMs??0)/1000;
    metronomeRef.current = next; setMetronome(next); studioAudioEngine.updateMetronomeSettings(next);

    // Always cancel WebAudio metronome immediately when disabled or when native engine owns audio!
    if (!next.enabled || nativeActive) {
      studioAudioEngine.stopMetronome(true);
    }
    if (!next.enabled) {
      setMetroBeat(0);
    }

    if (nativeActive) {
      if (next.followReferenceTempo !== old.followReferenceTempo || (next.enabled && !old.enabled)) {
        syncMetronomeToGuide(null, position);
      }
      syncNativeMetronome(next);
      if (!next.followReferenceTempo && old.followReferenceTempo) setBannerNotice('Clic MANUAL · el mapa AUTO permanece intacto.');
      return;
    }

    const changed = old.enabled!==next.enabled || old.followReferenceTempo!==next.followReferenceTempo || old.clickOffsetMs!==next.clickOffsetMs || (!next.followReferenceTempo && (old.bpm!==next.bpm || old.manualPhaseSec!==next.manualPhaseSec || old.timeSignature!==next.timeSignature));
    if (!playing || !changed) return;
    studioAudioEngine.stopMetronome(true);
    if (!next.enabled) {setMetroBeat(0);return;}
    // AUTO always rebuilds the original reference map; MANUAL clears the old grid.
    syncMetronomeToGuide(null, position);
    const anchor=studioAudioEngine.getAudioCurrentTime()+.04;
    const projectAtAnchor=playbackBaseOffsetRef.current+Math.max(0,anchor-playbackStartAudioRef.current);
    studioAudioEngine.startMetronome((beat)=>setMetroBeat(beat),.04,anchor,projectAtAnchor,referenceBeatGridRef.current);
    if (!next.followReferenceTempo && old.followReferenceTempo) setBannerNotice('Clic MANUAL · el mapa AUTO permanece intacto.');
  }, [syncMetronomeToGuide, syncNativeMetronome]);

  const refreshSavedProjects = useCallback(async () => {
    try {
      const list = await listSavedProjects();
      setSavedProjects(list);
    } catch {
      // IndexedDB unavailable in private sandbox
    }
  }, []);

  useEffect(() => {
    void refreshSavedProjects();
  }, [refreshSavedProjects]);

  // Sync Web Audio Engine master, metronome, and per-track DSP parameters
  useEffect(() => {
    studioAudioEngine.updateMasterSettings(master);
  }, [master]);

  useEffect(() => {
    studioAudioEngine.updateMetronomeSettings(metronome);
    if (!metronome.enabled) {
      studioAudioEngine.stopMetronome(true);
    }
    syncNativeMetronome(metronome);
  }, [metronome, syncNativeMetronome, audioSessionKey]);

  useEffect(() => {
    activeTracks.forEach((track, idx) => {
      const audible = computeEffectiveAudible(idx, activeTracks);
      studioAudioEngine.updateTrackMix(track.id, track.mix, audible);
    });
  }, [activeTracks]);

  const clearScheduledTimers = useCallback(() => {
    for (const id of scheduledPlayTimersRef.current) {
      window.clearTimeout(id);
    }
    scheduledPlayTimersRef.current = [];
    if (playbackRafRef.current) {
      cancelAnimationFrame(playbackRafRef.current);
      playbackRafRef.current = 0;
    }
    if (recordMaxTimerRef.current !== null) {
      window.clearTimeout(recordMaxTimerRef.current);
      recordMaxTimerRef.current = null;
    }
  }, []);

  const pauseAllVideos = useCallback(() => {
    videoElementsRef.current.forEach((el) => {
      el.pause();
      el.playbackRate=1;
    });
  }, []);

  // Register/unregister recorded video elements with Web Audio DSP (only attach fallback audio if no AudioBuffer)
  const handleVideoElementMount = useCallback(
    (trackId: number, el: HTMLVideoElement | null) => {
      if (el) {
        videoElementsRef.current.set(trackId, el);
        const current = activeTracksRef.current;
        const idx = current.findIndex((t) => t.id === trackId);
        if (idx >= 0) {
          const track = current[idx];
          if (!track.audioBuffer) {
            studioAudioEngine.attachVideoElement(trackId, el);
          }
          const audible = computeEffectiveAudible(idx, current);
          studioAudioEngine.updateTrackMix(trackId, track.mix, audible);
        }
      } else {
        const previous=videoElementsRef.current.get(trackId);
        if(previous){previous.pause();studioAudioEngine.detachVideoElement(trackId,previous);}
        videoElementsRef.current.delete(trackId);
      }
    },
    []
  );

  /**
   * Cue backing <video> visuals cleanly (without broken WebM audio seeking).
   */
  const cueVideosForPlayback = useCallback(
    (fromTimeSec: number, excludeTrackId: number | null) => {
      const current = activeTracksRef.current;
      current.forEach((track) => {
        if (track.id === excludeTrackId || !track.videoUrl) return;
        const el = videoElementsRef.current.get(track.id);
        if (!el) return;

        el.pause();
        el.loop = false;
        el.playbackRate=1;
        el.muted = Boolean(track.audioBuffer);

        const plan = visualPlan(fromTimeSec,track);
        const desiredVisual = plan.shouldPlay ? plan.mediaTimeSec : 0;
        const rawDur =
          Number.isFinite(el.duration) && el.duration > 0 ? el.duration : track.durationSec;
        const safeTarget = Math.min(Math.max(0, desiredVisual), Math.max(0, rawDur - 0.04));

        if (Math.abs(el.currentTime - safeTarget) > 0.03) {
          try {
            el.currentTime = safeTarget;
          } catch {
            // Ignore unseekable
          }
        }
      });
    },
    []
  );

  /**
   * Schedules sample-accurate AudioBuffer playback for all active tracks on the EXACT
   * `anchorAudioTime` (shared with the Web Audio metronome for 0.000ms drift!).
   */
  // Persistent global SIGNAL LIVE realtime audio & physical MIDI service (REV-01)
  const [nativeDuplexActive, setNativeDuplexActive] = useState<boolean>(() => midiLiveService.getSnapshot().nativeDuplexActive);
  const [inputRouteVersion, setInputRouteVersion] = useState(0);
  useEffect(() => {
    const onRouteChanged = () => setInputRouteVersion((v) => v + 1);
    window.addEventListener('jmc:input-route-changed', onRouteChanged);
    return () => window.removeEventListener('jmc:input-route-changed', onRouteChanged);
  }, []);

  useEffect(() => {
    midiLiveService.start();
    const unsub = midiLiveService.subscribe((snap) => {
      setNativeDuplexActive(Boolean(snap.nativeDuplexActive));
    });
    return unsub;
  }, []);

  useEffect(() => {
    if(sessionCommands.current.transitioning)return;
    let cancelled = false;
    const routeTasks = activeTracks.map((t) =>
      t.isInstrumentTrack || t.midiClip || t.mix.vstiInstrument
        ? midiLiveService.syncTrackToEngine(t, t.id === armedTrackId)
        : midiLiveService.syncAudioMonitorTrack(t, t.id === armedTrackId)
    );
    void sessionCommands.current.track(Promise.allSettled(routeTasks)).then((results) => {
      if (cancelled) return;
      const failed = results.flatMap((r, i) =>
        r.status !== 'fulfilled' || !r.value ? [activeTracks[i].name] : []
      );
      if (failed.length) setBannerNotice(`No se pudo sincronizar el motor de audio: ${failed.join(', ')}. Revisa SIGNAL TRACE.`);
    });

    // BUG-010/011: Decouple live MIDI target track from camera armedTrackId so selecting a camera never breaks MIDI playing
    const isMidiOrVsti = (t: TrackState) =>
      Boolean(t.isInstrumentTrack || t.midiClip || t.mix.vstiInstrument);
    const selectedMidiTrack =
      activeTracks.find((t) => t.id === armedTrackId && isMidiOrVsti(t)) ??
      activeTracks.find((t) => isMidiOrVsti(t) && (t.mix.monitorMode === 'on' || t.mix.inputMonitorEnabled)) ??
      activeTracks.find((t) => isMidiOrVsti(t));
    void sessionCommands.current.track(midiLiveService.setSelectedTrack(selectedMidiTrack?.id ?? null));

    // BUG-018: Single source of truth for physical input routing (readRoute -> track.inputRoute -> hardware.settings.channelMode)
    // Strict mono channel isolation by default: selecting Input 1 mono NEVER reads or sums Input 2.
    const chMode = hardware.settings.channelMode;
    const isAudioMonitored = (t: TrackState) => {
      if (t.isInstrumentTrack) return false;
      const monMode = t.mix.monitorMode ?? (t.mix.inputMonitorEnabled ? 'on' : 'off');
      return monMode === 'on' || (monMode === 'auto' && t.id === armedTrackId);
    };
    const monitoredAudioTracks = activeTracks.filter(isAudioMonitored);

    const resolveTrackInputChannels = (t: TrackState) => {
      // Priority 1: Per-camera/per-track saved physical route in desktopU1 (0-based left/right)
      const savedSlotRoute = readRoute(t.id);
      if (savedSlotRoute && Number.isInteger(savedSlotRoute.left) && Number.isInteger(savedSlotRoute.right)) {
        const inL = Math.max(0, savedSlotRoute.left as number);
        const inR = Math.max(0, savedSlotRoute.right as number);
        const stereo = inL !== inR;
        return { stereo, monoSum: false, inL, inR };
      }
      // Priority 2: Explicit track.inputRoute (1-based leftChannel/rightChannel)
      if (t.inputRoute?.leftChannel != null) {
        const inL = Math.max(0, t.inputRoute.leftChannel - 1);
        const rawR = t.inputRoute.rightChannel != null ? Math.max(0, t.inputRoute.rightChannel - 1) : inL;
        const stereo = !t.inputRoute.mono && rawR !== inL;
        return { stereo, monoSum: false, inL, inR: stereo ? rawR : inL };
      }
      // Priority 3: Global hardware channelMode (never silently force mono_sum unless explicitly selected)
      if (Boolean(t.mix.stereoInput) || chMode === 'stereo') {
        return { stereo: true, monoSum: false, inL: 0, inR: 1 };
      }
      if (chMode === 'mono_right') {
        return { stereo: false, monoSum: false, inL: 1, inR: 1 };
      }
      if (chMode === 'mono_sum') {
        return { stereo: false, monoSum: true, inL: 0, inR: 1 };
      }
      return { stereo: false, monoSum: false, inL: 0, inR: 0 };
    };

    const nativeSlots: NativeMonitorSlotConfig[] = [];
    const activeFxTaps: Array<{
      enabled: boolean;
      trackId: number;
      inputChL: number;
      inputChR: number;
      stereo: boolean;
      monoSum: boolean;
    }> = [];

    monitoredAudioTracks.slice(0, 16).forEach((t, idx) => {
      const { stereo, monoSum, inL, inR } = resolveTrackInputChannels(t);
      const hasVstFx = Boolean(
        t.mix.vstInserts?.some((v) => !v.isInstrument && v.enabled && !v.bypassed && v.pluginPath)
      );
      const canTapFx = hasVstFx && !t.mix.muted && activeFxTaps.length < 8;
      if (canTapFx) {
        activeFxTaps.push({
          enabled: true,
          trackId: t.id,
          inputChL: inL,
          inputChR: inR,
          stereo,
          monoSum,
        });
      }
      nativeSlots.push({
        slot: idx,
        trackId: t.id,
        enabled: !t.mix.muted,
        stereo,
        monoSum,
        extFxBypass: canTapFx, // Only bypass dry C++ sum on tracks actively tapped into Node VST3 FX chain
        inputChL: inL,
        inputChR: inR,
        gain: faderToGain(t.mix.volume),
        pan: t.mix.pan,
        muted: Boolean(t.mix.muted),
        solo: Boolean(t.mix.solo),
        eqLow: t.mix.eqLow ?? 0,
        eqMid: t.mix.eqMid ?? 0,
        eqHigh: t.mix.eqHigh ?? 0,
        comp: Boolean(t.mix.compEnabled),
        reverb: Math.max(0, Math.min(1, (t.mix.reverbSend ?? 0) / 100)),
      });
    });

    void sessionCommands.current.track(Promise.resolve(syncNativeMonitorChannels(nativeSlots)));

    if (studioAudioEngine.isNativeUnifiedEngineActive()) {
      for (const t of activeTracks) {
        void sessionCommands.current.track(unifiedEngineClient
          .configureTrack({
            trackId: t.id,
            outputBusId: t.mix.busId === 'master' ? '' : t.mix.busId ?? '',
            muted: Boolean(t.mix.muted),
            solo: Boolean(t.mix.solo),
            gain: faderToGain(t.mix.volume),
            pan: t.mix.pan,
          }))
          .catch(() => {});
      }
    }

    if (nativeDuplexActive) {
      // BUG-012: Native ASIO/WASAPI full-duplex owns monitoring; NEVER engage WebAudio ScriptProcessorNode
      studioAudioEngine.configureLiveInputMonitor({ mode: 'off', gain: 0, trackId: null });
      void sessionCommands.current.track(Promise.resolve(syncNativeInputTaps(activeFxTaps)));
    } else {
      // WebAudio compatibility mode when no native ASIO/WASAPI duplex engine is open
      void sessionCommands.current.track(Promise.resolve(syncNativeInputTaps([])));
      const monitoredAudioTrack = monitoredAudioTracks[0] ?? null;
      if (!monitoredAudioTrack) {
        studioAudioEngine.configureLiveInputMonitor({ mode: 'off', gain: 0, trackId: null });
      } else {
        const hasVstFx = Boolean(
          monitoredAudioTrack.mix.vstInserts?.some((v) => !v.isInstrument && v.enabled && !v.bypassed && v.pluginPath)
        );
        if (hasVstFx) {
          void midiLiveService.ensureAudioOutput();
          studioAudioEngine.configureLiveInputMonitor({
            mode: 'vst3',
            gain: 0, // Zero dry pass-through in WebAudio when VST3 host returns wet signal
            trackId: monitoredAudioTrack.id,
            onBlock: (tid, l, r) => {
              midiLiveService.sendMonitorAudioBlock(tid, l, r);
            },
          });
        } else {
          // Section 12 / BUG-004 strict contract: Mute ALWAYS silences monitoring too
          const effGain = monitoredAudioTrack.mix.muted
            ? 0
            : faderToGain(monitoredAudioTrack.mix.volume);
          studioAudioEngine.configureLiveInputMonitor({
            mode: 'direct',
            gain: effGain,
            pan: monitoredAudioTrack.mix.pan,
            trackId: monitoredAudioTrack.id,
          });
        }
      }
    }
    return () => { cancelled = true; };
  }, [activeTracks, armedTrackId, hardware.settings.channelMode, nativeDuplexActive, inputRouteVersion, audioSessionKey,sessionRevision]);

  useEffect(() => {
    if (hardware.settings.audioOutputDeviceId) {
      void midiLiveService.applyOutputSink(hardware.settings.audioOutputDeviceId);
    }
  }, [hardware.settings.audioOutputDeviceId]);

  useEffect(() => {
    if(sessionCommands.current.transitioning)return;
    let active = true;
    void sessionCommands.current.track(midiLiveService.syncMasterToEngine(master)).catch(error => {
      if (active) setBannerNotice(error instanceof Error ? error.message : 'No se pudo sincronizar la mezcla.');
    });
    void syncNativeMaster({
      gain: faderToGain(master.volume),
      muted: master.volume <= 0,
    });
    return () => { active = false; };
  }, [master, audioSessionKey,sessionRevision]);

  const confirmedTrackDspSigRef = useRef<Map<number, string>>(new Map());
  const trackDspSeqRef = useRef<Map<number, number>>(new Map());

  useEffect(() => {
    confirmedTrackDspSigRef.current.clear();
  }, [nativeDuplexActive, audioSessionKey]);

  useEffect(() => {
    if (!nativeDuplexActive||sessionCommands.current.transitioning) return;
    let cancelled = false;
    const room = master.reverbRoom ?? 'hall';

    for (const track of activeTracks) {
      const inserts: Array<Record<string, unknown>> = [];
      const mix = track.mix;
      if (mix.eqLow || mix.eqMid || mix.eqHigh) {
        inserts.push({
          id: `__legacy_eq_${track.id}`,
          dspType: 'parametric_eq',
          bypassed: false,
          wet: 1,
          params: {
            lowFreq: 160,
            lowGain: mix.eqLow,
            midFreq: 1000,
            midGain: mix.eqMid,
            midQ: 1.1,
            highFreq: 4200,
            highGain: mix.eqHigh,
          },
        });
      }
      if (mix.compEnabled) {
        inserts.push({
          id: `__legacy_comp_${track.id}`,
          dspType: 'compressor',
          bypassed: false,
          wet: 1,
          params: { thresholdDb: -18, ratio: 3.5, attackMs: 10, releaseMs: 120, makeupDb: 2 },
        });
      }
      const vstSlots = (mix.vstInserts ?? []).filter(v => !v.isInstrument && v.enabled && v.pluginPath);
      const order = resolveTrackInsertOrder(mix.dspChain ?? [], mix.vstInserts ?? [], mix.inserts);
      let beforeVstSlot = 0;
      for (const item of order) {
        if (item.kind === 'vst3') {
          const idx = vstSlots.findIndex(v => v.instanceId === item.vst.instanceId);
          if (idx >= 0) beforeVstSlot = Math.max(beforeVstSlot, idx + 1);
          continue;
        }
        const slot = item.dsp;
        if (!slot.enabled) continue;
        inserts.push({
          id: slot.id,
          dspType: slot.type,
          bypassed: false,
          wet: Math.max(0, Math.min(1, (slot.dryWet ?? 100) / 100)),
          params: slot.params ?? {},
          beforeVstSlot,
        });
      }
      if ((mix.reverbSend ?? 0) > 0) {
        const roomSize = room === 'hall' ? 0.84 : room === 'plate' ? 0.72 : 0.45;
        const damping = room === 'hall' ? 0.35 : room === 'plate' ? 0.25 : 0.55;
        const preDelayMs = room === 'hall' ? 22 : room === 'plate' ? 10 : 6;
        inserts.push({
          id: `__legacy_rev_${track.id}`,
          beforeVstSlot: 1024, // after all currently loaded track VST3 slots
          dspType: 'reverb',
          bypassed: false,
          wet: Math.max(0, Math.min(1, mix.reverbSend / 100)),
          params: { roomSize, damping, preDelayMs },
        });
      }

      const sig = JSON.stringify(inserts);
      if (confirmedTrackDspSigRef.current.get(track.id) === sig) continue;
      const nextSeq = (trackDspSeqRef.current.get(track.id) ?? 0) + 1;
      trackDspSeqRef.current.set(track.id, nextSeq);

      void sessionCommands.current.track((async () => {
        const maxAttempts = 3;
        let lastErr = '';
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          if (cancelled || sessionCommands.current.transitioning || trackDspSeqRef.current.get(track.id) !== nextSeq) return;
          try {
            const ack = await unifiedEngineClient.configureTrackDspRack(track.id, inserts);
            if (cancelled || sessionCommands.current.transitioning || trackDspSeqRef.current.get(track.id) !== nextSeq) return;
            if (ack && ack.ok !== false) {
              confirmedTrackDspSigRef.current.set(track.id, sig);
              return;
            }
            lastErr = ack?.error || 'ACK negativo del motor DSP';
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
          if (attempt < maxAttempts) {
            await new Promise((r) => window.setTimeout(r, attempt === 1 ? 150 : 400));
          }
        }
        if (!cancelled && trackDspSeqRef.current.get(track.id) === nextSeq) {
          console.error(`[ATLAS DSP] Error sincronizando rack DSP pista ${track.id}:`, lastErr);
          setBannerNotice(`No se pudo aplicar DSP nativo en ${track.name}: ${lastErr}`);
        }
      })());
    }

    return () => { cancelled = true; };
  }, [activeTracks, master.reverbRoom, nativeDuplexActive, audioSessionKey,sessionRevision]);

  useEffect(() => {
    const [numStr, denStr] = String(metronome.timeSignature || '4/4').split('/');
    midiLiveService.syncTransportToEngine({
      playing: status === 'playing' || status === 'recording',
      tempo: metronome.bpm || 120,
      sigNum: Number(numStr) || 4,
      sigDen: Number(denStr) || 4,
    });
    if (status === 'stopped' || status === 'paused') {
      midiLiveService.stopRealtimeMidiPlayback();
    }
  }, [status, metronome.bpm, metronome.timeSignature]);

  // S09: Optional reversible Freeze/Bounce of a MIDI+VSTi track to WAV while preserving original midiClip
  const handleBounceMidiTrackToWav = useCallback(async (trackId: number) => {
    if (!['stopped', 'paused'].includes(statusRef.current)) return;
    const tr = activeTracksRef.current.find((t) => t.id === trackId);
    if (!tr?.midiClip?.notes?.length) return;
    const hasVsti = Boolean(tr.mix.vstiInstrument || tr.mix.vstInserts?.some((v) => v.isInstrument && v.enabled && !v.bypassed));
    if (!hasVsti) {
      setBannerNotice(`Asigna primero un instrumento VSTi a "${tr.name}" en Mezcla antes de congelar a WAV.`);
      return;
    }
    try {
      setBannerNotice(`Renderizando pista MIDI "${tr.name}" a WAV (conservando clip MIDI reversible)…`);
      const dur = Math.max(0.5, computeMidiClipDurationSec(tr.midiClip) + 0.5);
      const rendered = await studioAudioEngine.renderOfflineSignalMix([tr], 0, dur, { masterVolume: 1 });
      const blob = wavBlob(rendered);
      const url = URL.createObjectURL(blob);
      setTracks((prev) =>
        prev.map((t) =>
          t.id === trackId
            ? { ...t, audioBuffer: rendered, blob, videoUrl: url, durationSec: rendered.duration }
            : t
        )
      );
      setBannerNotice(`Pista "${tr.name}" congelada a WAV (${rendered.duration.toFixed(1)} s). El clip MIDI original se conserva intacto.`);
    } catch (e) {
      setBannerNotice(e instanceof Error ? e.message : `No se pudo congelar la pista MIDI "${tr.name}".`);
    }
  }, []);

  // U04: Internal VSTi / Master digital audio source for AV recording (zero Windows loopback, zero click bleed)
  const [recordAudioSource, setRecordAudioSource] = useState<string>('physical'); // 'physical' | 'master_vsti' | 'vsti:<trackId>'
  const internalCaptureStreamRef = useRef<MediaStream | null>(null);

  // U05: Unified Track Lifecycle (Recolor, Duplicate, Delete with informed confirmation & clean VSTi release)
  const handleRecolorTrack = useCallback((trackId: number, nextColor: string) => {
    setTracks((prev) => prev.map((t) => (t.id === trackId ? { ...t, accentColor: nextColor } : t)));
  }, []);

  const handleDuplicateTrack = useCallback((trackId: number) => {
    if (['recording', 'counting_in', 'exporting'].includes(statusRef.current)) return;
    const src = tracks.find((t) => t.id === trackId);
    if (!src) return;
    const nextId = tracks.reduce((m, t) => Math.max(m, t.id), 7) + 1;
    const copyName = `${src.name} (Copia)`;
    const cloned: TrackState = {
      ...src,
      id: nextId,
      name: copyName,
      blob: null,
      videoUrl: null,
      audioBuffer: src.audioBuffer,
      midiClip: src.midiClip ? { ...src.midiClip, name: copyName, notes: src.midiClip.notes.map((n) => ({ ...n })), controls: src.midiClip.controls.map((c) => ({ ...c })) } : undefined,
      mix: {
        ...src.mix,
        vstiInstrument: null, // Never alias the same VST3 instanceId across two tracks
        vstInserts: [],
      },
    };
    setTracks((prev) => [...prev, cloned]);
    setSelectedTrackId(nextId);
    setBannerNotice(`Pista "${copyName}" duplicada.`);
  }, [tracks]);

  const releaseTakeCache = useCallback((trackId: number) => {
    const buffer = activeTracksRef.current.find(track => track.id === trackId)?.audioBuffer;
    void unifiedEngineClient.releaseStagedAudioBuffer(buffer).catch(() => {});
  }, []);

  const deleteTakeMedia = useCallback(async (track: TrackState) => {
    if (studioAudioEngine.isNativeUnifiedEngineActive()) {
      await unifiedEngineClient.clearAudioClips(track.id);
    }
    studioAudioEngine.stopTrackBuffer(track.id);
    releaseTakeCache(track.id);
    const element = videoElementsRef.current.get(track.id);
    element?.pause();
    if (track.videoUrl) URL.revokeObjectURL(track.videoUrl);
    if (track.proxyVideoUrl?.startsWith('blob:') && track.proxyVideoUrl !== track.videoUrl) {
      URL.revokeObjectURL(track.proxyVideoUrl);
    }
    setTracks(prev => prev.map(candidate => candidate.id === track.id && candidate.blob === track.blob ? clearTakeMedia(candidate) : candidate));
    referenceBeatGridRef.current = null;
  }, [releaseTakeCache]);

  const handleDeleteTrackUnified = useCallback(async (trackId: number) => {
    if (deletingTakeRef.current || playPreparingRef.current || preparingRecordingRef.current) return;
    if (!['stopped', 'paused'].includes(statusRef.current)) {
      setBannerNotice('Detén la reproducción o grabación antes de eliminar una pista.');
      return;
    }
    const t = tracks.find((x) => x.id === trackId);
    if (!t) return;
    const hasContent = Boolean(t.blob || t.videoUrl || t.audioBuffer || (t.midiClip?.notes.length ?? 0) > 0);
    if (hasContent) {
      const msg = t.isInstrumentTrack
        ? `¿Eliminar la pista MIDI/VSTi "${t.name}" (${t.midiClip?.notes.length ?? 0} notas)?\nSe liberará su instrumento virtual. Los archivos fuente en disco no se borran.`
        : `¿Eliminar "${t.name}" de la sesión?\nLos archivos fuente en disco se conservarán intactos.`;
      if (!window.confirm(msg)) return;
    }
    deletingTakeRef.current = true;
    try {
      if (trackId >= 8 || t.isInstrumentTrack) {
        if (studioAudioEngine.isNativeUnifiedEngineActive()) {
          await unifiedEngineClient.sendCommand('remove_track', { trackId });
        }
        await midiLiveService.deleteTrackRoute(trackId);
        studioAudioEngine.releaseTrackGraph(trackId);
        releaseTakeCache(trackId);
        if (t.videoUrl) URL.revokeObjectURL(t.videoUrl);
        setTracks((prev) => prev.filter((x) => x.id !== trackId));
        if (recordAudioSource === `vsti:${trackId}`) {
          setRecordAudioSource('physical');
          setBannerNotice(`La pista fuente "${t.name}" fue eliminada. Selecciona otra fuente de audio antes de grabar.`);
        } else {
          setBannerNotice(`Pista "${t.name}" eliminada de la sesión (archivos en disco conservados).`);
        }
        if (selectedTrackId === trackId) {
          const fallback = tracks.find((x) => x.id !== trackId);
          if (fallback) setSelectedTrackId(fallback.id);
        }
        referenceBeatGridRef.current = null;
      } else {
        await deleteTakeMedia(t);
        setBannerNotice(`Toma de cámara "${t.name}" limpiada.`);
      }
    } catch (error) {
      setBannerNotice(`No se pudo eliminar la toma: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      deletingTakeRef.current = false;
    }
  }, [tracks, selectedTrackId, recordAudioSource, deleteTakeMedia, releaseTakeCache]);

  // U06/U07: Single authoritative VSTi/VST3/DSP assignment shared across Browser, Estudio & Mezcla
  const handleAssignVstToTrack = useCallback(
    async (trackId: number, pluginPath: string, classIndex: number, name: string, isInstrument: boolean) => {
      if (['recording', 'counting_in', 'exporting'].includes(statusRef.current)) {
        setBannerNotice('No se pueden insertar plugins mientras la grabación o exportación está activa.');
        return;
      }
      const tr = activeTracksRef.current.find((t) => t.id === trackId);
      if (!tr) return;
      try {
        setBannerNotice(`Cargando ${isInstrument ? 'VSTi' : 'VST3'} "${name}" en ${tr.name}…`);
        const res = await createVst3Instance({
          pluginPath,
          classIndex,
          trackId,
          slotIndex: isInstrument ? 0 : (tr.mix.vstInserts ?? []).filter(v => !v.isInstrument && v.enabled && v.pluginPath).length,
          sampleRate: 48000,
        });
        const inst = res.instance;
        const slot = {
          instanceId: inst.instanceId,
          pluginUid: `${pluginPath}#${classIndex}`,
          pluginPath,
          pluginName: inst.name || name,
          vendor: inst.vendor || '',
          isInstrument: Boolean(isInstrument || inst.instrument),
          enabled: true,
          bypassed: false,
          latencySamples: inst.latencySamples || 0,
          parameters: {},
        };
        setTracks((prev) =>
          prev.map((t) => {
            if (t.id !== trackId) return t;
            if (isInstrument) {
              return {
                ...t,
                mix: {
                  ...t.mix,
                  vstiInstrument: slot,
                  monitorMode: t.mix.monitorMode === 'off' ? 'off' : 'on',
                  inputMonitorEnabled: t.mix.monitorMode !== 'off',
                },
              };
            }
            const prevVst = t.mix.vstInserts ?? [];
            const prevIns = t.mix.inserts ?? [];
            return {
              ...t,
              mix: {
                ...t.mix,
                vstInserts: [...prevVst, slot],
                inserts: [...prevIns, { id: slot.instanceId, kind: 'vst3', vst: slot }],
              },
            };
          })
        );
        if (isInstrument) {
          void midiLiveService.ensureAudioOutput();
          void midiLiveService.setSelectedTrack(trackId);
        }
        setBannerNotice(`${isInstrument ? 'Instrumento VSTi' : 'Efecto VST3'} "${slot.pluginName}" cargado en ${tr.name}.`);
        let autoOpen = true;
        try { autoOpen = localStorage.getItem('jmc.atlas.autoOpenPluginGui') !== 'false'; } catch {}
        if (autoOpen) {
          void openVst3NativeGui(slot.instanceId).catch(() => {});
        }
      } catch (e) {
        setBannerNotice(e instanceof Error ? e.message : `No se pudo cargar "${name}".`);
      }
    },
    []
  );

  const handleAssignDspToTrack = useCallback(
    (trackId: number, dspType: string) => {
      if (['recording', 'counting_in', 'exporting'].includes(statusRef.current)) {
        setBannerNotice('No se pueden insertar efectos DSP durante una grabación activa.');
        return;
      }
      const tr = activeTracksRef.current.find((t) => t.id === trackId);
      if (!tr) return;
      const slot = createDefaultDspSlot(dspType as SignalDspProcessorType);
      setTracks((prev) =>
        prev.map((t) => {
          if (t.id !== trackId) return t;
          const prevDsp = t.mix.dspChain ?? [];
          const prevIns = t.mix.inserts ?? [];
          return {
            ...t,
            mix: {
              ...t.mix,
              dspChain: [...prevDsp, slot],
              inserts: [...prevIns, { id: slot.id, kind: 'dsp', dsp: slot }],
            },
          };
        })
      );
      setBannerNotice(`DSP "${slot.type}" insertado en ${tr.name}.`);
    },
    []
  );

  const handleCreateInstrumentTrackWithVsti = useCallback(
    (payload: DragPluginPayload) => {
      if (['recording', 'counting_in', 'exporting'].includes(statusRef.current)) return;
      const nextId = activeTracksRef.current.reduce((m, t) => Math.max(m, t.id), 7) + 1;
      const name = payload.name || `Instrumento ${nextId}`;
      setTracks((prev) => [
        ...prev,
        {
          id: nextId,
          name,
          accentColor: '#AB91E8',
          mirrored: false,
          fitMode: 'cover',
          zoom: 1,
          blob: null,
          videoUrl: null,
          audioBuffer: null,
          durationSec: 4,
          trimStartSec: 0,
          startSec: 0,
          source: 'recorded',
          audioOnly: true,
          isInstrumentTrack: true,
          midiClip: { name, ppq: 480, notes: [], controls: [] },
          mix: { ...createDefaultMixSettings(), monitorMode: 'on', inputMonitorEnabled: true, midiInputDeviceId: 'all', midiInputChannel: 0 },
        },
      ]);
      setSelectedTrackId(nextId);
      if (payload.path) {
        setTimeout(() => {
          void handleAssignVstToTrack(nextId, payload.path!, payload.index ?? 0, payload.name, true);
        }, 60);
      }
    },
    [handleAssignVstToTrack]
  );

  const handleDropPluginOnTrack = useCallback(
    (trackId: number, payload: DragPluginPayload) => {
      if (['recording', 'counting_in', 'exporting'].includes(statusRef.current)) {
        setBannerNotice('Arrastrar plugins está bloqueado durante grabación activa.');
        return;
      }
      const tr = activeTracksRef.current.find((t) => t.id === trackId);
      if (!tr) return;
      if (payload.kind === 'dsp' && payload.dspType) {
        handleAssignDspToTrack(trackId, payload.dspType);
        return;
      }
      if (payload.kind === 'vst3' && payload.path) {
        void handleAssignVstToTrack(trackId, payload.path, payload.index ?? 0, payload.name, false);
        return;
      }
      if (payload.kind === 'vsti' && payload.path) {
        if (!tr.isInstrumentTrack && !tr.midiClip) {
          if (window.confirm(`"${tr.name}" es una pista de audio/cámara. ¿Crear una nueva pista VSTi para "${payload.name}"?`)) {
            handleCreateInstrumentTrackWithVsti(payload);
          } else {
            setBannerNotice(`Destino incompatible: "${payload.name}" es un instrumento VSTi y requiere una pista MIDI/VSTi.`);
          }
          return;
        }
        if (tr.mix.vstiInstrument) {
          const replace = window.confirm(
            `"${tr.name}" ya tiene "${tr.mix.vstiInstrument.pluginName}".\nPulsa Aceptar para REEMPLAZARLO por "${payload.name}", o Cancelar para conservarlo.`
          );
          if (!replace) return;
        }
        void handleAssignVstToTrack(trackId, payload.path, payload.index ?? 0, payload.name, true);
      }
    },
    [handleAssignDspToTrack, handleAssignVstToTrack, handleCreateInstrumentTrackWithVsti]
  );

  const getUnifiedSampleRate = useCallback(() => {
    const tele = nativeMasterClock.getSnapshot();
    return tele && tele.sampleRate > 0 ? tele.sampleRate : (hardware.settings.sampleRatePreferred ?? 48000);
  }, [hardware.settings.sampleRatePreferred]);

  /**
   * ATLAS 4.1.1: Stage all active audio clips (recordings, imported WAV/MP3, video audio,
   * stems, trimmed/moved clipRegions) and track mix controls into the native C++ unified engine.
   * AudioBuffers are uploaded once and cached in WeakMap for instant subsequent Play/Seek.
   */
  const syncSessionToUnifiedEngine = useCallback(
    async (tracksToSync: TrackState[], excludeTrackId: number | null,strict=false) => {
      const sr = getUnifiedSampleRate();
      const candidates = tracksToSync.filter((t) => t.id !== excludeTrackId);

      // Clear the previous take before overdub while leaving the input, inserts and monitor live.
      if (excludeTrackId !== null) await unifiedEngineClient.clearAudioClips(excludeTrackId);

      // Sync tempo, metronome (including variable MIDI meter map), and loop range to native C++ master clock
      syncMetronomeToGuide(excludeTrackId, playbackBaseOffsetRef.current);
      syncNativeMetronome(metronomeRef.current);
      const dur = totalDurationRef.current;
      const lr = loopRangeRef.current;
      const loopOn = Boolean(loopEnabledRef.current || lr.enabled);
      const loopStartSec = lr.enabled && lr.endSec > lr.startSec + 0.2 ? Math.max(0, lr.startSec) : 0;
      const loopEndSec = lr.enabled && lr.endSec > lr.startSec + 0.2 ? Math.min(dur, lr.endSec) : dur;
      await unifiedEngineClient
        .setLoop(loopOn && loopEndSec > loopStartSec + 0.1, Math.round(loopStartSec * sr), Math.round(loopEndSec * sr))
        .catch(e => {if(strict)throw e;});

      // Bounded staging: never encode and upload all eight full PCM tracks concurrently.
      await mapSequential(candidates, async (t) => {
          const isInst = Boolean(t.mix.vstiInstrument);
          const gain = faderToGain(t.mix.volume);
          // Partial configure_track: NEVER touches monitorEnabled, recArmed, or hardware chL/chR!
          await unifiedEngineClient
            .configureTrack({
              trackId: t.id,
              outputBusId: t.mix.busId === 'master' ? '' : t.mix.busId ?? '',
              kind: isInst ? 'instrument' : 'audio',
              muted: Boolean(t.mix.muted),
              solo: Boolean(t.mix.solo),
              gain,
              pan: t.mix.pan,
            })
            .catch(e => {if(strict)throw e;});

          if (!isInst && t.audioBuffer) {
            // activeTracks already contains timeline PCM, including region moves, gaps and fades.
            const clipKey = `t${t.id}-${t.recordedAtMs ?? 0}-${t.audioBuffer.length}-${Math.round(t.audioBuffer.sampleRate)}`;
            const wavPath = await unifiedEngineClient.ensureAudioBufferStaged(clipKey, t.audioBuffer);
            const baseStartSec = (t.startSec ?? 0) + (t.mix.syncOffsetMs || 0) / 1000;
            await unifiedEngineClient.loadAudioClip({
              trackId: t.id,
              clipId: clipKey,
              wavPath,
              startSample: Math.round(Math.max(0, baseStartSec) * sr),
              trimStartSample: Math.round(Math.max(0, -baseStartSec) * sr),
              clearExisting: true,
            });
            const cached=freezeCache.current.get(t.id);
            if(cached){
              try{
                if(!matchesFreeze(t,freezeContextRef.current,cached)||await readFreezeStates(t)!==cached.states){
                  await discardFreeze(t.id);
                  setBannerNotice('Freeze invalidado: cambió la toma o el estado VST de '+t.name+'.');
                }else{
                  const frozenPath=await unifiedEngineClient.ensureAudioBufferStaged(clipKey+'-freeze',cached.pcm);
                  await unifiedEngineClient.setFrozenClip(t.id,frozenPath,
                    Math.round(Math.max(0,baseStartSec)*sr),Math.round(Math.max(0,-baseStartSec)*sr));
                }
              }catch(e){
                await unifiedEngineClient.clearFrozenClip(t.id).catch(()=>{});
                setBannerNotice('Freeze no activo en '+t.name+': '+(e instanceof Error?e.message:String(e))+' Reproduciendo la toma original con efectos.');
              }
            }
          } else if (!isInst) {
            await unifiedEngineClient.clearAudioClips(t.id);
          }
      });
    },
    [getUnifiedSampleRate, syncMetronomeToGuide, syncNativeMetronome,readFreezeStates,discardFreeze]
  );

  const scheduleAllTrackAudio = useCallback(
    (
      fromTimeSec: number,
      anchorAudioTime: number,
      excludeTrackId: number | null
    ) => {
      const candidates = activeTracksRef.current.filter((t) => t.id !== excludeTrackId);
      // Fire realtime blockwise VSTi MIDI clip playback immediately (zero offline prerender wait!)
      // In ATLAS 4.1.1 unified mode, server/signal-live-engine pushes notes & controls directly to C++ set_clip_midi.
      const midiReady = midiLiveService.startRealtimeMidiPlayback(candidates, fromTimeSec).then((res) => {
        const hasOtherAudio = candidates.some((t) => Boolean(t.audioBuffer || t.videoUrl));
        if (res.failedTracks.length > 0) {
          const preview = res.failedTracks.slice(0, 3).join(', ');
          const extra = res.failedTracks.length > 3 ? ` (+${res.failedTracks.length - 3})` : '';
          setBannerNotice(`Atención VSTi: no se pudo iniciar reproducción en ${preview}${extra}. Revisa SIGNAL TRACE.`);
        } else if (res.missingVstiTracks.length > 0 && res.started === 0 && !hasOtherAudio) {
          const preview = res.missingVstiTracks.slice(0, 3).join(', ');
          const extra = res.missingVstiTracks.length > 3 ? ` (+${res.missingVstiTracks.length - 3})` : '';
          setBannerNotice(`Transporte MIDI activo · Asigna un instrumento VSTi en Mezcla para escuchar: ${preview}${extra}.`);
        }
        return res;
      });

      // The native transport needs the clip acknowledgement before its first callback.
      if (studioAudioEngine.isNativeUnifiedEngineActive()) {
        return midiReady;
      }

      const audioOnlySignalTracks = candidates.filter((t) => Boolean(t.audioBuffer) && (t.mix.vstInserts?.length || t.mix.dspChain?.length));
      const signalGraphTrackIds = new Set<number>();
      if (audioOnlySignalTracks.length > 0 && studioAudioEngine.usesSignalGraph(audioOnlySignalTracks)) {
        let maxEndSec = fromTimeSec + 1;
        for (const t of audioOnlySignalTracks) {
          signalGraphTrackIds.add(t.id);
          const baseEnd = (t.startSec ?? 0) + (t.audioBuffer?.duration ?? t.durationSec ?? 0);
          if (baseEnd > maxEndSec) maxEndSec = baseEnd;
          for (const reg of t.clipRegions ?? []) {
            const re = (reg.timelineStart ?? reg.start) + (reg.end - reg.start);
            if (re > maxEndSec) maxEndSec = re;
          }
        }
        const remaining = Math.max(0.25, maxEndSec - fromTimeSec);
        void studioAudioEngine
          .startSignalGraphPlayback(audioOnlySignalTracks, fromTimeSec, remaining, anchorAudioTime)
          .catch((e) => {
            console.error('SIGNAL Graph playback error:', e);
            setBannerNotice(e instanceof Error ? e.message : 'Error reproduciendo grafo SIGNAL/VST3.');
          });
      }
      for(const {track,audible,buffer,plan} of sessionPlaybackPlan(candidates, fromTimeSec)){
        if(track.id===excludeTrackId || signalGraphTrackIds.has(track.id))continue;
        studioAudioEngine.updateTrackMix(track.id,track.mix,audible);
        if(buffer&&plan?.shouldPlay)studioAudioEngine.startTrackBuffer(track.id,buffer,anchorAudioTime+plan.delayBeforePlaySec,plan.mediaTimeSec);
      }
    },
    []
  );

  /**
   * Starts visual <video> playback synced to `anchorAudioTime` (muted when AudioBuffer is active,
   * or routed via MediaElementSource fallback if a track has no decoded AudioBuffer).
   */
  const launchTrackVisuals = useCallback(
    (
      fromTimeSec: number,
      anchorAudioTime: number,
      excludeTrackId: number | null
    ) => {
      const current = activeTracksRef.current.filter(track => track.id !== excludeTrackId);
      const nowAudio = studioAudioEngine.getAudioCurrentTime();

      current.forEach((track, idx) => {
        if (track.id === excludeTrackId || !track.videoUrl) return;
        if(audioOnlyPreviewRef.current&&excludeTrackId===null&&track.audioBuffer)return;
        const el = videoElementsRef.current.get(track.id);
        if (!el) return;
        if(hasMovedClips(track))return; // moved segments use the shared timeline clock below

        if (!track.audioBuffer && !studioAudioEngine.isNativeUnifiedEngineActive()) {
          studioAudioEngine.attachVideoElement(track.id, el);
          const audible = computeEffectiveAudible(idx, current);
          studioAudioEngine.updateTrackMix(track.id, track.mix, audible);
          el.muted = false;
        } else {
          el.muted = true;
        }

        const plan = visualPlan(fromTimeSec,track);
        if (!plan.shouldPlay) return;

        const nativeActive = studioAudioEngine.isNativeUnifiedEngineActive();
        const previewClock = excludeTrackId === null && track.audioBuffer ? studioAudioEngine.getAudibleAudioTime() : nowAudio;
        const delaySec = nativeActive
          ? plan.delayBeforePlaySec
          : Math.max(0, anchorAudioTime - previewClock) + plan.delayBeforePlaySec;
        if (delaySec > 0.012) {
          const timer = window.setTimeout(() => {
            if (statusRef.current === 'playing' || statusRef.current === 'recording') {
              void el.play().catch(() => {});
            }
          }, Math.round(delaySec * 1000));
          scheduledPlayTimersRef.current.push(timer);
        } else {
          void el.play().catch(() => {});
        }
      });
    },
    []
  );

  // Only edited/moved cameras need segment-aware seeking. No changes to the audio clock.
  const movedRegionRef=useRef(new WeakMap<HTMLVideoElement,number>());
  const syncMovedVideo=useCallback((track:TrackState,time:number)=>{if(!hasMovedClips(track)||!track.videoUrl||track.audioOnly)return;const el=videoElementsRef.current.get(track.id);if(!el||el.seeking||el.readyState<2)return;const local=clipSourceTime(track,time),p=visualPlan(time,track),at=Math.min(p.mediaTimeSec,Number.isFinite(el.duration)?Math.max(0,el.duration-.03):p.mediaTimeSec);try{if(local===null||p.delayBeforePlaySec>.01){if(!el.paused)el.pause();movedRegionRef.current.delete(el);if(p.shouldPlay&&Math.abs(el.currentTime-at)>.04)el.currentTime=at;return;}const projectLocal=time-(track.startSec??0)-track.mix.syncOffsetMs/1000,region=track.clipRegions?.findIndex(r=>projectLocal>=regionStart(r)&&projectLocal<regionStart(r)+r.end-r.start)??-1,changed=movedRegionRef.current.get(el)!==region,drift=at-el.currentTime; movedRegionRef.current.set(el,region);if((changed&&Math.abs(drift)>.025)||Math.abs(drift)>.12){el.playbackRate=1;el.currentTime=at;}else{const rate=Math.abs(drift)<.02?1:1+Math.max(-.04,Math.min(.04,drift*.5));if(Math.abs(el.playbackRate-rate)>.005)el.playbackRate=rate;}if(el.paused&&!el.seeking)void el.play().catch(()=>{});}catch{}},[]);
  const stopAll = useCallback(() => {
    if(statusRef.current==='exporting'){exportAbortRef.current?.abort();return;}
    playGenerationRef.current++;
    rehearsalAbortRef.current?.abort();
    setRehearsalBeat(null);
    clearScheduledTimers();
    studioAudioEngine.stopMetronome();
    studioAudioEngine.stopAllTrackBuffers();
    studioAudioEngine.cancelPcmCapture();
    if (studioAudioEngine.isNativeUnifiedEngineActive()) {
      nativeMasterClock.markStopped(0);
      void unifiedEngineClient.transportStop().catch(() => {});
      void unifiedEngineClient.transportSeek(0).catch(() => {});
      midiLiveService.stopRealtimeMidiPlayback();
    }
    setMetroBeat(0);
    setCountInState(EMPTY_COUNT_IN);

    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      if (statusRef.current === 'counting_in') {
        recordCancelledRef.current = true;
      }
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // Ignore
      }
    }
    if (nativeVideoRecorderRef.current && nativeVideoRecorderRef.current.state !== 'inactive') {
      try {
        nativeVideoRecorderRef.current.stop();
      } catch {
        // Ignore
      }
    }

    pauseAllVideos();
    activeTracksRef.current.forEach((track, idx) => {
      const el = videoElementsRef.current.get(track.id);
      if (el && track.videoUrl) {
        const audible = computeEffectiveAudible(idx, activeTracksRef.current);
        studioAudioEngine.updateTrackMix(track.id, track.mix, audible);
        try {
          el.currentTime = 0;
        } catch {
          // Ignore
        }
      }
    });

    setStatus('stopped');
    statusRef.current = 'stopped';
    setCurrentTimeSec(0);
    playbackBaseOffsetRef.current = 0;
    setForceLiveTrackId(null);
  }, [clearScheduledTimers, pauseAllVideos]);

  // Playback progress loop driven by the active Master Clock (native C++ sample clock when unified, AudioContext in WebAudio mode)
  const startPlaybackLoop = useCallback(
    (fromSec: number, anchorAudioTime: number) => {
      playbackStartAudioRef.current = anchorAudioTime;
      playbackBaseOffsetRef.current = fromSec;
      lastDriftFixMsRef.current.clear();
      let lastUi=0; let lastVisual=0;

      const tick = () => {
        if (statusRef.current !== 'playing') return;
        const nativeActive = studioAudioEngine.isNativeUnifiedEngineActive();
        const elapsed = nativeActive
          ? nativeMasterClock.getInterpolatedProjectTimeSec()
          : playbackBaseOffsetRef.current +
            Math.max(0, studioAudioEngine.getAudioCurrentTime() - playbackStartAudioRef.current);
        const visualElapsed = nativeActive
          ? nativeMasterClock.getInterpolatedAudibleTimeSec()
          : playbackBaseOffsetRef.current + Math.max(0, studioAudioEngine.getAudibleAudioTime() - playbackStartAudioRef.current);
        const dur = totalDurationRef.current;
        const lr = loopRangeRef.current;
        const activeLoopEnd =
          lr.enabled && lr.endSec > lr.startSec + 0.2 ? Math.min(dur, lr.endSec) : dur;
        const activeLoopStart =
          lr.enabled && lr.endSec > lr.startSec + 0.2 ? Math.max(0, lr.startSec) : 0;

        if (activeLoopEnd > 0 && (loopEnabledRef.current||lr.enabled?elapsed:visualElapsed) >= activeLoopEnd) {
          if (loopEnabledRef.current || lr.enabled) {
            if (nativeActive) {
              // C++ engine wraps loop natively; prime clock and re-cue videos cleanly on wrap
              nativeMasterClock.primeOnSeek(activeLoopStart, getUnifiedSampleRate());
              cueVideosForPlayback(activeLoopStart, null);
              lastDriftFixMsRef.current.clear();
              setCurrentTimeSec(activeLoopStart);
              playbackRafRef.current = requestAnimationFrame(tick);
              return;
            }
            clearScheduledTimers();
            studioAudioEngine.stopAllTrackBuffers();
            studioAudioEngine.stopMetronome();
            pauseAllVideos();
            cueVideosForPlayback(activeLoopStart, null);
            lastDriftFixMsRef.current.clear();

            const nextAnchor = studioAudioEngine.getAudioCurrentTime() + 0.05;
            playbackStartAudioRef.current = nextAnchor;
            playbackBaseOffsetRef.current = activeLoopStart;
            setCurrentTimeSec(activeLoopStart);

            scheduleAllTrackAudio(activeLoopStart, nextAnchor, null);
            launchTrackVisuals(activeLoopStart, nextAnchor, null);
            if (metronomeRef.current.enabled) {
              studioAudioEngine.startMetronome(
                (beat) => setMetroBeat(beat),
                0.05,
                nextAnchor,
                activeLoopStart,
                referenceBeatGridRef.current
              );
            }
            playbackRafRef.current = requestAnimationFrame(tick);
            return;
          } else {
            stopAll();
            return;
          }
        }

        // Audio remains the master; small visual drift is corrected by playback rate rather than repeated seeks.
        const nowPerfMs = performance.now();
        if(nowPerfMs-lastVisual>=80){
          lastVisual=nowPerfMs;
          activeTracksRef.current.forEach(track=>{
            const el=videoElementsRef.current.get(track.id);
            if(hasMovedClips(track)){if(!audioOnlyPreviewRef.current&&(nativeActive||studioAudioEngine.getAudibleAudioTime()>=playbackStartAudioRef.current))syncMovedVideo(track,visualElapsed);return;}if(!el||el.paused||el.seeking||el.readyState<2||!track.audioBuffer)return;
            const plan=visualPlan(visualElapsed,track);const target=plan.shouldPlay&&plan.delayBeforePlaySec===0?Math.min(plan.mediaTimeSec,Number.isFinite(el.duration)?Math.max(0,el.duration-.03):plan.mediaTimeSec):null;
            const drift=target===null?0:target-el.currentTime;
            try{
              if(Math.abs(drift)>.10&&el.readyState>=3&&nowPerfMs-(lastDriftFixMsRef.current.get(track.id)??0)>1500){
                lastDriftFixMsRef.current.set(track.id,nowPerfMs); el.playbackRate=1;
                el.currentTime=Math.max(0,Math.min(target!,Number.isFinite(el.duration)?Math.max(0,el.duration-.03):track.durationSec));
              }else{const rate=Math.abs(drift)<.02?1:1+Math.max(-.04,Math.min(.04,drift*.5));if(Math.abs(el.playbackRate-rate)>.005)el.playbackRate=rate;}
            }catch{}
          });
        }
        if(nowPerfMs-lastUi>=governorRef.current.uiInterval(uiInterval(),nowPerfMs)){lastUi=nowPerfMs;setCurrentTimeSec(visualElapsed);}
        playbackRafRef.current = requestAnimationFrame(tick);
      };

      playbackRafRef.current = requestAnimationFrame(tick);
    },
    [
      clearScheduledTimers,
      cueVideosForPlayback,
      launchTrackVisuals,
      pauseAllVideos,
      scheduleAllTrackAudio,
      syncMovedVideo,
      stopAll,
    ]
  );

  // Seek / Scrub playhead (works seamlessly both paused and live while playing)
  const handleSeek = useCallback(
    (targetSec: number) => {
      if (!hasAnyTakes || statusRef.current === 'recording' || statusRef.current === 'counting_in' || statusRef.current === 'exporting') {
        return;
      }
      const clamped = Math.min(Math.max(0, targetSec), Math.max(0, totalDurationRef.current));
      setCurrentTimeSec(clamped);
      playbackBaseOffsetRef.current = clamped;

      if (studioAudioEngine.isNativeUnifiedEngineActive()) {
        const sr = getUnifiedSampleRate();
        nativeMasterClock.primeOnSeek(clamped, sr);
        void unifiedEngineClient.transportSeek(Math.round(clamped * sr)).catch(() => {});
        cueVideosForPlayback(clamped, null);
        if (statusRef.current === 'playing') {
          launchTrackVisuals(clamped, studioAudioEngine.getAudioCurrentTime(), null);
        } else if (statusRef.current === 'stopped' && clamped > 0.01) {
          setStatus('paused');
          statusRef.current = 'paused';
        }
        return;
      }

      if (statusRef.current === 'playing') {
        clearScheduledTimers();
        studioAudioEngine.stopAllTrackBuffers();
        studioAudioEngine.stopMetronome();
        pauseAllVideos();
        cueVideosForPlayback(clamped, null);

        const nextAnchor = studioAudioEngine.getAudioCurrentTime() + 0.04;
        scheduleAllTrackAudio(clamped, nextAnchor, null);
        launchTrackVisuals(clamped, nextAnchor, null);
        if (metronomeRef.current.enabled) {
          studioAudioEngine.startMetronome(
            (beat) => setMetroBeat(beat),
            0.04,
            nextAnchor,
            clamped,
            referenceBeatGridRef.current
          );
        }
        startPlaybackLoop(clamped, nextAnchor);
      } else {
        cueVideosForPlayback(clamped, null);
        if (statusRef.current === 'stopped' && clamped > 0.01) {
          setStatus('paused');
          statusRef.current = 'paused';
        }
      }
    },
    [
      clearScheduledTimers,
      cueVideosForPlayback,
      getUnifiedSampleRate,
      hasAnyTakes,
      launchTrackVisuals,
      pauseAllVideos,
      scheduleAllTrackAudio,
      startPlaybackLoop,
    ]
  );

  // Rewind playhead cleanly to 00:00.0 (keeps playing if currently playing, or resets to start if paused/stopped)
  const handleRewindToStart = useCallback(() => {
    handleSeek(0);
  }, [handleSeek]);

  const handleSetLoopA = useCallback(() => {
    if (totalDurationSec <= 0) return;
    setLoopRange((prev) => {
      const targetEnd = prev.enabled && prev.endSec > currentTimeSec + 0.3 ? prev.endSec : totalDurationSec;
      const norm = normalizeLoopRange(currentTimeSec, targetEnd, totalDurationSec);
      return { enabled: true, ...norm };
    });
    setLoopEnabled(true);
  }, [currentTimeSec, totalDurationSec]);

  const handleSetLoopB = useCallback(() => {
    if (totalDurationSec <= 0) return;
    setLoopRange((prev) => {
      const targetStart = prev.enabled && prev.startSec < currentTimeSec - 0.3 ? prev.startSec : 0;
      const norm = normalizeLoopRange(targetStart, currentTimeSec, totalDurationSec);
      return { enabled: true, ...norm };
    });
    setLoopEnabled(true);
  }, [currentTimeSec, totalDurationSec]);

  const handleClearLoopRange = useCallback(() => {
    setLoopRange({ enabled: false, startSec: 0, endSec: 0 });
  }, []);

  const handlePlayPause = useCallback(async () => {
    if (sessionCommands.current.transitioning || playPreparingRef.current || deletingTakeRef.current || preparingRecordingRef.current || !hasAnyTakes || status === 'exporting' || status === 'recording' || status === 'counting_in') {
      return;
    }

    if (status === 'playing') {
      clearScheduledTimers();
      studioAudioEngine.stopAllTrackBuffers();
      studioAudioEngine.stopMetronome();
      if (studioAudioEngine.isNativeUnifiedEngineActive()) {
        nativeMasterClock.markStopped(currentTimeSec);
        void unifiedEngineClient.transportStop().catch(() => {});
        midiLiveService.stopRealtimeMidiPlayback();
      }
      setMetroBeat(0);
      pauseAllVideos();
      playbackBaseOffsetRef.current = currentTimeSec;
      setStatus('paused');
      statusRef.current = 'paused';
      return;
    }

    let startFrom =
      status === 'paused' && currentTimeSec < totalDurationSec - 0.1
        ? currentTimeSec
        : loopRange.enabled
        ? loopRange.startSec
        : 0;
    if (loopRange.enabled && (startFrom < loopRange.startSec || startFrom >= loopRange.endSec - 0.05)) {
      startFrom = loopRange.startSec;
    }

    const generation = ++playGenerationRef.current;
    playPreparingRef.current = true;
    let rehearsal: AbortController | undefined;
    const countIn = async () => {
      if (rehearsalMode === 'off') return;
      if (generation !== playGenerationRef.current) return;
      syncMetronomeToGuide(null, startFrom);
      rehearsal = new AbortController();
      rehearsalAbortRef.current = rehearsal;
      const settings = metronomeRef.current;
      const ticks = planRehearsalCountIn(
        rehearsalMode, startFrom, settings.bpm, settings.timeSignature, referenceBeatGridRef.current,
      );
      await studioAudioEngine.playRehearsalCountIn(ticks, rehearsal.signal, tick => setRehearsalBeat(tick.beat));
      setRehearsalBeat(null);
    };
    try {
      // ATLAS 4.1.2: Native Unified C++ Engine playback path (SINGLE audio engine, ZERO WebAudio output!)
      if (studioAudioEngine.isNativeUnifiedEngineActive()) {
        clearScheduledTimers();
        studioAudioEngine.stopAllTrackBuffers();
        studioAudioEngine.stopMetronome();
        cueVideosForPlayback(startFrom, null);
        try {
          await syncSessionToUnifiedEngine(activeTracksRef.current, null);
          if (generation !== playGenerationRef.current) return;
          const sr = getUnifiedSampleRate();
          // Push MIDI clips to C++ engine via signal-live-engine (no_vsti_stream fixed!)
          const staged = await scheduleAllTrackAudio(startFrom, 0, null);
          if (staged?.failedTracks.length) throw new Error(`Falló la carga MIDI: ${staged.failedTracks.join(', ')}`);
          await unifiedEngineClient.transportSeek(Math.round(startFrom * sr));
          const ready=await Promise.all(activeTracksRef.current.filter(t=>t.videoUrl&&!t.audioOnly&&visualPlan(startFrom,t).shouldPlay).map(t=>{
            const el=videoElementsRef.current.get(t.id);return el?prepareVideoFrame(el):Promise.resolve(true);
          }));
          if(ready.some(r=>!r))setBannerNotice('Un video no confirmó el primer fotograma; el audio mantiene su reloj nativo.');
          await countIn();
          if (generation !== playGenerationRef.current) return;
          await unifiedEngineClient.transportPlay();
          if (generation !== playGenerationRef.current) {
            await unifiedEngineClient.transportStop();
            return;
          }
          nativeMasterClock.primeOnPlay(startFrom, sr);
          statusRef.current = 'playing';
          setStatus('playing');
          launchTrackVisuals(startFrom, studioAudioEngine.getAudioCurrentTime(), null);
          startPlaybackLoop(startFrom, studioAudioEngine.getAudioCurrentTime());
        } catch (err) {
          if (!rehearsal?.signal.aborted) setBannerNotice(`Error iniciando reproducción nativa: ${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }

      await studioAudioEngine.ensureContextAsync();
      if(hardware.settings.audioOutputDeviceId&&!(await studioAudioEngine.setAudioOutputDevice(hardware.settings.audioOutputDeviceId)))setBannerNotice("Salida guardada no disponible; revisa Dispositivos.");
      if (generation !== playGenerationRef.current) return;
      syncMetronomeToGuide(null, startFrom);
      clearScheduledTimers();
      studioAudioEngine.stopAllTrackBuffers();
      cueVideosForPlayback(startFrom, null);

      await countIn();
      if (generation !== playGenerationRef.current) return;
      // Share the playback anchor between audio, visuals and the ongoing click.
      const anchorAudioTime = studioAudioEngine.getAudioCurrentTime() + 0.05;

      statusRef.current = 'playing';
      setStatus('playing');
      scheduleAllTrackAudio(startFrom, anchorAudioTime, null);
      launchTrackVisuals(startFrom, anchorAudioTime, null);
      if (metronomeRef.current.enabled) {
        studioAudioEngine.startMetronome(
          (beat) => setMetroBeat(beat),
          0.05,
          anchorAudioTime,
          startFrom,
          referenceBeatGridRef.current
        );
      }
      startPlaybackLoop(startFrom, anchorAudioTime);
    } catch (error) {
      if (!rehearsal?.signal.aborted) setBannerNotice(error instanceof Error ? error.message : String(error));
    } finally {
      rehearsalAbortRef.current = null;
      setRehearsalBeat(null);
      playPreparingRef.current = false;
    }
  }, [
    clearScheduledTimers,
    cueVideosForPlayback,
    currentTimeSec,
    getUnifiedSampleRate,
    hasAnyTakes,
    launchTrackVisuals,
    pauseAllVideos,
    scheduleAllTrackAudio,
    startPlaybackLoop,
    status,
    syncSessionToUnifiedEngine,
    totalDurationSec,
    loopRange,
    rehearsalMode,
    syncMetronomeToGuide,hardware.settings.audioOutputDeviceId,
  ]);

  // Stop active recording cleanly and freeze exact PCM capture at the stop instant
  const stopRecordingTake = useCallback(async () => {
    if (stopRecordingInFlightRef.current) return;
    stopRecordingInFlightRef.current = true;
    if (recordMaxTimerRef.current !== null) {
      window.clearTimeout(recordMaxTimerRef.current);
      recordMaxTimerRef.current = null;
    }
    studioAudioEngine.stopMetronome();
    studioAudioEngine.stopAllTrackBuffers();
    pauseAllVideos();
    setMetroBeat(0);
    setCountInState(EMPTY_COUNT_IN);

    if (statusRef.current === 'counting_in') {
      recordCancelledRef.current = true;
      studioAudioEngine.cancelPcmCapture();
      pendingPcmBufferRef.current = null;
      if(mediaRecorderRef.current?.state==='recording'){mediaRecorderRef.current.stop();return;}
      stopRecordingInFlightRef.current = false;
      stopAll();
      return;
    }

    // Native SIGNAL CORE (ASIO / WASAPI / Multichannel) coordinated audiovisual stop & commit
    if (nativeRecordingSessionRef.current) {
      const { id: sessionId, captureVsti } = nativeRecordingSessionRef.current;
      nativeRecordingSessionRef.current = null;
      if (studioAudioEngine.isNativeUnifiedEngineActive()) {
        void unifiedEngineClient.transportStop().catch(() => {});
        midiLiveService.stopRealtimeMidiPlayback();
      }
      try {
        // Coordinated stop: stop video MediaRecorder and native C++ PCM capture simultaneously
        const vidRec = nativeVideoRecorderRef.current;
        const vidStopPromise = nativeVideoStopPromiseRef.current;
        nativeVideoRecorderRef.current = null;
        nativeVideoStopPromiseRef.current = null;
        if (vidRec && vidRec.state !== 'inactive') {
          try { vidRec.stop(); } catch { /* ignore */ }
        }

        const [stopped, capturedVideoBlob] = await Promise.all([
          stopNativeRecording(sessionId),
          vidStopPromise ? vidStopPromise.catch(() => null) : Promise.resolve(null),
        ]);

        // Release any dedicated video-only stream opened solely for this ASIO/WASAPI take
        if (nativeVideoStreamRef.current && nativeVideoStreamRef.current !== hardware.liveStream) {
          nativeVideoStreamRef.current.getTracks().forEach((tr) => tr.stop());
        }
        nativeVideoStreamRef.current = null;

        if ((stopped.result?.overrunFrames ?? 0) > 0) {
          throw Error('La grabación perdió muestras. Se conservó la toma anterior.');
        }
        const channels = stopped.result?.files ?? [];
        const recordedAt = Date.now();
        const startOffsetSec = recordFromRef.current;
        const decodedEntries: {
          channel: number;
          blob: Blob;
          audioBuffer: AudioBuffer;
          durationSec: number;
        }[] = [];

        for (const ch of channels) {
          const wavAb = await fetchNativeChannelWav(sessionId, ch.channel);
          const wavBlobObj = new Blob([wavAb], { type: 'audio/wav' });
          const audioBuffer = captureVsti
            ? decodeNativeVstiTake(wavAb)
            : await studioAudioEngine.decodeAudioBlob(wavBlobObj);
          if (!audioBuffer) {
            throw new Error(`No se pudo decodificar el canal nativo In ${ch.channel + 1}.`);
          }
          decodedEntries.push({
            channel: ch.channel + 1, // BUG-008: C++ returns 0-based hardware index; UI & inputRoute are 1-based (In 1 = ch 0)
            blob: wavBlobObj,
            audioBuffer,
            durationSec: audioBuffer.duration,
          });
        }

        const latencyCompSec = captureVsti ? 0 : Math.max(0, (hardware.settings.recordingLatencyCompMs ?? 0) / 1000);
        const avDeltaSec =
          nativeVideoStartPerfRef.current > 0 && nativeAudioStartPerfRef.current > 0
            ? Math.max(0, Math.min(2, (nativeAudioStartPerfRef.current - nativeVideoStartPerfRef.current) / 1000))
            : 0;
        const hasValidVideo = Boolean(capturedVideoBlob && capturedVideoBlob.size > 256);
        const realVideoUrl = hasValidVideo && capturedVideoBlob ? URL.createObjectURL(capturedVideoBlob) : null;
        const targetTrackId = recordingTrackIdRef.current;
        const previousTake = activeTracksRef.current.find(track => track.id === targetTrackId);
        if (!hasValidVideo && previousTake?.videoUrl && !previousTake.audioOnly) {
          throw Error('No se obtuvo un video válido. Se conservó la toma audiovisual anterior.');
        }

        if (decodedEntries.length > 0) {
          if (targetTrackId !== null) releaseTakeCache(targetTrackId);
          setTracks((prev) => {
            const next = [...prev];
            let maxId = next.reduce((m, t) => Math.max(m, t.id), 7);
            const palette = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#f97316', '#22d3ee', '#c084fc'];
            let assignedToTarget = false;

            for (const entry of decodedEntries) {
              const trimOffset = Math.min(latencyCompSec, Math.max(0, entry.durationSec - 0.05));
              // Non-destructive rule: assign primary channel to the armed camera slot (even on re-record of that slot)
              const targetIdx =
                !assignedToTarget && targetTrackId != null
                  ? next.findIndex((t) => t.id === targetTrackId)
                  : -1;

              if (targetIdx >= 0) {
                assignedToTarget = true;
                const prevTrack = next[targetIdx];
                if (realVideoUrl && prevTrack.videoUrl) {
                  try { URL.revokeObjectURL(prevTrack.videoUrl); } catch { /* ignore */ }
                }
                next[targetIdx] = {
                  ...clearTakeMedia(prevTrack),
                  zoom: prevTrack.zoom,
                  fitMode: prevTrack.fitMode,
                  visualFx: prevTrack.visualFx,
                  // NEVER put a WAV blob URL into videoUrl! Only real WebM video goes into videoUrl.
                  blob: hasValidVideo && capturedVideoBlob ? capturedVideoBlob : entry.blob,
                  videoUrl: realVideoUrl ?? null,
                  audioOnly: false,
                  nativeVstiWav: captureVsti ? entry.blob : undefined,
                  audioBuffer: entry.audioBuffer,
                  durationSec: entry.durationSec,
                  trimStartSec: hasValidVideo ? Math.max(0, avDeltaSec + trimOffset) : trimOffset,
                  startSec: startOffsetSec,
                  recordedAtMs: recordedAt,
                  source: 'recorded',
                  clipRegions: undefined,
                  inputRoute: captureVsti ? prevTrack.inputRoute : prevTrack.inputRoute ?? {
                    deviceId: hardware.settings.nativeAudioDeviceId || hardware.settings.audioDriverBackend || 'native',
                    leftChannel: entry.channel,
                    rightChannel: entry.channel,
                    mono: true,
                  },
                };
              } else {
                const wavUrl = URL.createObjectURL(entry.blob);
                maxId += 1;
                const takeNum = next.filter((t) => t.source === 'recorded').length + 1;
                next.push({
                  id: maxId,
                  name: `Toma ${takeNum} · In ${entry.channel} (${hardware.settings.audioDriverBackend?.toUpperCase() || 'SIGNAL'})`,
                  accentColor: palette[(entry.channel - 1) % palette.length],
                  mirrored: false,
                  fitMode: 'cover',
                  zoom: 1,
                  blob: entry.blob,
                  videoUrl: wavUrl,
                  audioBuffer: entry.audioBuffer,
                  durationSec: entry.durationSec,
                  trimStartSec: trimOffset,
                  startSec: startOffsetSec,
                  recordedAtMs: recordedAt,
                  source: 'recorded',
                  audioOnly: true,
                  inputRoute: {
                    deviceId: hardware.settings.nativeAudioDeviceId || hardware.settings.audioDriverBackend || 'native',
                    leftChannel: entry.channel,
                    rightChannel: entry.channel,
                    mono: true,
                  },
                  mix: createDefaultMixSettings(),
                });
              }
            }
            return next;
          });
          const channelsLabel = captureVsti ? 'PCM VSTi estéreo' : `${decodedEntries.length} canal(es) PCM`;
          setBannerNotice(
            hasValidVideo
              ? `Toma audiovisual nativa completada (${channelsLabel} + video WebM · ${decodedEntries[0].durationSec.toFixed(2)} s · ΔAV ${(avDeltaSec * 1000).toFixed(0)} ms).`
              : `Captura nativa de audio finalizada sin video (${channelsLabel} · ${decodedEntries[0].durationSec.toFixed(2)} s · comp ${(latencyCompSec * 1000).toFixed(1)} ms).`
          );
        } else {
          if (realVideoUrl) URL.revokeObjectURL(realVideoUrl);
          setBannerNotice('Captura nativa detenida sin muestras grabadas.');
        }
      } catch (e) {
        setBannerNotice(
          `Error finalizando captura nativa SIGNAL CORE: ${e instanceof Error ? e.message : String(e)}`
        );
      } finally {
        if (nativeVideoStreamRef.current && nativeVideoStreamRef.current !== hardware.liveStream) {
          nativeVideoStreamRef.current.getTracks().forEach((track) => track.stop());
        }
        nativeVideoStreamRef.current = null;
        void discardNativeRecording(sessionId).catch(() => {});
        stopRecordingInFlightRef.current = false;
        stopAll();
      }
      return;
    }

    // Flush the final AudioWorklet quantum before stopping the video recorder.
    const roundTripCompSec =
      studioAudioEngine.getHardwareOutputLatencySec() +
      hardware.settings.recordingLatencyCompMs / 1000;
    // Start PCM flush and stop the recorder in the same JS turn. onstop awaits the flush.
    pendingFlushRef.current=studioAudioEngine.stopPcmCapture(recordDownbeatAudioRef.current+roundTripCompSec).catch(()=>null);

    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        stopRecordingInFlightRef.current = false;
        stopAll();
      }
    } else {
      stopRecordingInFlightRef.current = false;
      stopAll();
    }
  }, [hardware.settings.audioDriverBackend, hardware.settings.nativeAudioDeviceId, hardware.settings.recordingLatencyCompMs, pauseAllVideos, stopAll, releaseTakeCache]);

  // Pre-roll stage (~300ms BEFORE downbeat):
  // Starts raw Web Audio PCM capture slightly early so sample 0 is ready with zero startup gap.
  // Backing tracks + ongoing metronome are triggered inside MediaRecorder.onstart for exact sync.
  const handleCountInPreRoll = useCallback((downbeatAudioTime: number) => {
    recordCancelledRef.current = false;
    recordDownbeatAudioRef.current = downbeatAudioTime;
    pendingPcmBufferRef.current = null;pendingFlushRef.current=null;
    studioAudioEngine.startPcmCapture();
  }, []);

  // Downbeat handoff: starts MediaRecorder and triggers backing tracks + metronome inside `onstart`
  // so encoder initialization latency never creates an offset between guide tracks and the new take!
  const enterRecordingDownbeat = useCallback(
    (targetTrackId: number, liveStream: MediaStream, downbeatAudioTime: number) => {
      stopRecordingInFlightRef.current = false;
      recordingTrackIdRef.current = targetTrackId;

      const videoTracks = liveStream.getVideoTracks();
      const processedAudioStream =
        recordAudioSource !== 'physical' && internalCaptureStreamRef.current?.getAudioTracks().length
          ? internalCaptureStreamRef.current
          : studioAudioEngine.getProcessedRecordAudioStream();
      const audioTracks =
        processedAudioStream && processedAudioStream.getAudioTracks().length > 0
          ? processedAudioStream.getAudioTracks()
          : liveStream.getAudioTracks();

      const recordStream = new MediaStream([...videoTracks, ...audioTracks]);
      const { mimeType } = pickSupportedVideoMimeType('webm_vp8');

      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(recordStream, {
          mimeType,
          videoBitsPerSecond: 3_500_000,
          audioBitsPerSecond: 192_000,
        });
      } catch {
        try { recorder = new MediaRecorder(recordStream); } catch(error) { console.error("JMC REC create",error);setBannerNotice(`No se pudo preparar la cámara: ${error instanceof Error?error.message:String(error)}`);stopAll();return; }
      }

      recordChunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          recordChunksRef.current.push(ev.data);
        }
      };

      let backingTriggered = false;
      let recorderStartAudio=studioAudioEngine.getAudioCurrentTime();
      let recorderReady=false;
      const triggerSyncedBackingAndClock = () => {
        if (backingTriggered || statusRef.current !== 'counting_in' || !recorderReady) return;
        backingTriggered = true;

        // Single master reference: AudioContext.currentTime captured right when MediaRecorder confirms onstart!
        try {
        const now=studioAudioEngine.getAudioCurrentTime();
        const actualStartAudio = recordingAnchor(downbeatAudioTime,now);
        if(actualStartAudio===null){stopRecordingInFlightRef.current=recorder.state!=='inactive';recordCancelledRef.current=true;setBannerNotice('La cámara no estuvo lista antes del pulso 1. Toma cancelada sin reemplazar la anterior; reintenta.');stopAll();return;}
        statusRef.current='recording';setStatus('recording');setCountInState(EMPTY_COUNT_IN);
        recordDownbeatAudioRef.current = actualStartAudio;

        // Launch all backing tracks (AudioBuffers + muted <video> visuals) + ongoing metronome on the EXACT same timestamp
        scheduleAllTrackAudio(recordFromRef.current, actualStartAudio, targetTrackId);
        launchTrackVisuals(recordFromRef.current, actualStartAudio, targetTrackId);
        if (metronomeRef.current.enabled) {
          studioAudioEngine.startMetronome(
            (beat) => setMetroBeat(beat),
            0.02,
            actualStartAudio,
            recordFromRef.current,
            referenceBeatGridRef.current
          );
        }

        // Determine auto-stop target duration (master reference or fixed limit)
        const existingOtherTakes = activeTracksRef.current.filter(
          (t) => t.id !== targetTrackId && Boolean(t.videoUrl) && t.durationSec > 0
        );
        let autoStopSec = 0;
        if (durationMode === 'reference' && existingOtherTakes.length > 0) {
          autoStopSec = trackEnd(masterGuide(existingOtherTakes) ?? existingOtherTakes.find(t=>t.audioOnly) ?? chooseTempoTrack(existingOtherTakes) ?? existingOtherTakes[0]) - recordFromRef.current;
        } else if (durationMode === 'fixed' && fixedDurationSec > 0) {
          autoStopSec = fixedDurationSec;
        }

        // Free recording needs a finite guard while PCM is retained in RAM.
        if (autoStopSec <= 0) { autoStopSec = 600; setBannerNotice('Grabación libre: límite de seguridad de 10 minutos por toma.'); }
        if (autoStopSec > 0) {
          recordMaxTimerRef.current = window.setTimeout(() => {
            void stopRecordingTake();
          }, Math.round((autoStopSec + Math.max(0,actualStartAudio-studioAudioEngine.getAudioCurrentTime())) * 1000));
        }

        // Live timecode locked to exact AudioContext clock
        let lastRecUi=0,lastRecVisual=0;
        const recTick = () => {
          if (statusRef.current !== 'recording') return;
          const elapsed = Math.max(
            0,
            studioAudioEngine.getAudioCurrentTime() - actualStartAudio
          );
          const now=performance.now();if(now-lastRecVisual>=80){lastRecVisual=now;for(const t of activeTracksRef.current)if(t.id!==armedTrackId)syncMovedVideo(t,recordFromRef.current+elapsed);}if(now-lastRecUi>=governorRef.current.uiInterval(uiInterval(),now)){lastRecUi=now;setCurrentTimeSec(recordFromRef.current+elapsed);}
          playbackRafRef.current = requestAnimationFrame(recTick);
        };
        playbackRafRef.current = requestAnimationFrame(recTick);
        } catch(error) { recordCancelledRef.current=true;console.error("JMC REC handoff",error);setBannerNotice(`No se pudo iniciar la toma: ${error instanceof Error?error.message:String(error)}`);stopAll(); }
      };

      recorder.onstart = () => {
        recorderReady=true;
        const wait=Math.max(0,(downbeatAudioTime-studioAudioEngine.getAudioCurrentTime()-.09)*1000);
        scheduledPlayTimersRef.current.push(window.setTimeout(triggerSyncedBackingAndClock,wait));
      };
      recorder.onerror=()=>{recordCancelledRef.current=true;setBannerNotice('No se pudo iniciar la captura de cámara. Reintenta.');if(recorder.state!=='inactive')recorder.stop();else stopAll();};

      recorder.onstop = async () => {
        try {
        stopRecordingInFlightRef.current = true;
        const wasCancelled = recordCancelledRef.current;
        if(mediaRecorderRef.current===recorder)mediaRecorderRef.current=null;
        recordCancelledRef.current = false;

        if (wasCancelled || recordChunksRef.current.length === 0) {
          recordChunksRef.current=[];
          pendingPcmBufferRef.current = null;
          studioAudioEngine.cancelPcmCapture();
          clearScheduledTimers();
          studioAudioEngine.stopAllTrackBuffers();
          studioAudioEngine.stopMetronome();
          pauseAllVideos();
          setMetroBeat(0);
          setStatus('stopped');
          statusRef.current = 'stopped';
          setCurrentTimeSec(0);
          setForceLiveTrackId(null);
          return;
        }

        const blob = new Blob(recordChunksRef.current, {
          type: recorder.mimeType || 'video/webm',
        });
        recordChunksRef.current=[];
        const newUrl = URL.createObjectURL(blob);

        // Retrieve exact start-aligned PCM AudioBuffer (or decode blob as fallback)
        const flush=pendingFlushRef.current;pendingFlushRef.current=null;
        let finalAudioBuffer = flush?await flush:pendingPcmBufferRef.current;
        pendingPcmBufferRef.current = null;
        if (!finalAudioBuffer && !flush) {
          const roundTripCompSec =
            studioAudioEngine.getHardwareOutputLatencySec() +
            hardware.settings.recordingLatencyCompMs / 1000;
          finalAudioBuffer = await studioAudioEngine.stopPcmCapture(
            recordDownbeatAudioRef.current + roundTripCompSec
          );
        }
        const pcmAligned=Boolean(finalAudioBuffer);
        const encodedAudio=await studioAudioEngine.decodeAudioBlob(blob);
        if (!finalAudioBuffer) finalAudioBuffer=encodedAudio;
        const matched=pcmAligned&&finalAudioBuffer&&encodedAudio?matchRecordedAudio(finalAudioBuffer,encodedAudio):null;
        const estimatedTrim=Math.max(0,Math.min(2,recordDownbeatAudioRef.current-recorderStartAudio+studioAudioEngine.getHardwareOutputLatencySec()+hardware.settings.recordingLatencyCompMs/1000));
        if(!pcmAligned&&encodedAudio){const start=Math.min(encodedAudio.length-1,Math.round(estimatedTrim*encodedAudio.sampleRate));const trimmed=new AudioBuffer({length:encodedAudio.length-start,numberOfChannels:encodedAudio.numberOfChannels,sampleRate:encodedAudio.sampleRate});for(let c=0;c<encodedAudio.numberOfChannels;c++)trimmed.copyToChannel(encodedAudio.getChannelData(c).slice(start),c);finalAudioBuffer=trimmed;}
        const acceptedMatch=plausibleAvMatch(matched,estimatedTrim);
        const videoTrim=acceptedMatch?.offsetSec??estimatedTrim;
        if(finalAudioBuffer)setBannerNotice(acceptedMatch?`Alineación de imagen medida: ${Math.round(videoTrim*1000)} ms. Verifica con palmadas.`:'No se pudo medir la alineación con suficiente confianza; se usó una estimación. Ajusta Imagen (ms) si es necesario.');

        const captureDiag=studioAudioEngine.readDiagnostics();
        if(captureDiag.lastCaptureEngine==='ScriptProcessor')setBannerNotice('Captura en modo de compatibilidad ScriptProcessor; revisa Diagnóstico antes de evaluar el audio.');
        else if(captureDiag.captureStats&&(captureDiag.captureStats.droppedFrames>0||captureDiag.captureMissingBlocks>0||captureDiag.lastPcmIntegrity?.gapSamples||!captureDiag.captureStats.flushAcknowledged))setBannerNotice('Revisa Diagnóstico: captura PCM con huecos, pérdida de bloques o vaciado no confirmado. No se garantiza la integridad de esta toma.');

        const fallbackDur = Math.max(
          0.35,
          studioAudioEngine.getAudioCurrentTime() -
            (recordDownbeatAudioRef.current || downbeatAudioTime)
        );
        const videoDur = finalAudioBuffer
          ? finalAudioBuffer.duration
          : await readVideoDuration(newUrl);
        const musicalDuration =
          finalAudioBuffer && finalAudioBuffer.duration > 0.2
            ? finalAudioBuffer.duration
            : videoDur > 0.2
            ? videoDur
            : fallbackDur;

        const savedId = recordingTrackIdRef.current;
        if (savedId !== null) {
          setTracks((prev) =>
            prev.map((t) => {
              if (t.id !== savedId) return t;
              if (t.videoUrl) URL.revokeObjectURL(t.videoUrl);
              return {
                ...t,
                blob,
                videoUrl: newUrl,
                audioBuffer: finalAudioBuffer,
                nativeVstiWav: undefined,
                durationSec: musicalDuration,
                trimStartSec: videoTrim,
                mix:{...t.mix,videoAdvanceMs:0},
                source: 'recorded',
                startSec:recordFromRef.current, audioOnly:false, referenceInfo:undefined, clipRegions:undefined,
                recordedAtMs: t.recordedAtMs ?? Date.now(),
              };
            })
          );
        }

        clearScheduledTimers();
        studioAudioEngine.stopAllTrackBuffers();
        studioAudioEngine.stopMetronome();
        pauseAllVideos();
        setMetroBeat(0);
        const takeStart=recordFromRef.current;
        setStatus(takeStart>0?'paused':'stopped');
        statusRef.current=takeStart>0?'paused':'stopped';
        setCurrentTimeSec(takeStart);
        playbackBaseOffsetRef.current=takeStart;
        cueVideosForPlayback(takeStart,null);
        setForceLiveTrackId(null);
        } catch(error) { stopRecordingInFlightRef.current=false;console.error("JMC REC finalize",error);setBannerNotice(`No se pudo finalizar la toma: ${error instanceof Error?error.message:String(error)}`);stopAll(); } finally {stopRecordingInFlightRef.current=false;}
      };

      mediaRecorderRef.current = recorder;
      recorderStartAudio=studioAudioEngine.getAudioCurrentTime();
      try{recorder.start(1000);}catch{setBannerNotice('No se pudo iniciar la grabación de video.');studioAudioEngine.cancelPcmCapture();stopAll();return;}

      // Safety fallback in case a browser fires onstart synchronously or skips event
      const fallbackTimer = window.setTimeout(() => {
        if (!backingTriggered && statusRef.current === 'counting_in') {
          recordCancelledRef.current=true;setBannerNotice('La cámara no confirmó el inicio. Reintenta.');
          if(recorder.state!=='inactive')recorder.stop();else stopAll();
        }
      }, 2500);
      scheduledPlayTimersRef.current.push(fallbackTimer);
    },
    [
      clearScheduledTimers,
      durationMode,
      fixedDurationSec,
      hardware.settings.recordingLatencyCompMs,
      cueVideosForPlayback,
      launchTrackVisuals,
      pauseAllVideos,
      scheduleAllTrackAudio,
      stopRecordingTake,
      stopAll,
    ]
  );

  // Main Record / Overdub Toggle (supports optional overrideTrackId for 1-click tile record/rerecord)
  const handleRecordToggle = useCallback(
    async (overrideTrackId?: number) => {
      if (
        overrideTrackId === undefined &&
        (status === 'recording' || status === 'counting_in')
      ) {
        await stopRecordingTake();
        return;
      }

      const target = overrideTrackId ?? armedTrackId;
      if (deletingTakeRef.current || playPreparingRef.current) return;
      if(target>=8){
        setBannerNotice('Selecciona otra pista para grabar sobre la referencia.');return;
      }
      if(sessionCommands.current.transitioning||preparingRecordingRef.current||stopRecordingInFlightRef.current||['recording','counting_in','exporting'].includes(statusRef.current))return;
      preparingRecordingRef.current=true;
      try {
      const start=recordingStart(activeTracksRef.current,currentTimeSec,totalDurationSec);
      if(durationMode==='reference'&&totalDurationSec>0&&start>=totalDurationSec-.05){setBannerNotice('El cursor está al final. Elige un punto anterior para grabar.');return;}
      recordFromRef.current=start;
      stopAll();
      const preparationGeneration = playGenerationRef.current;
      setCurrentTimeSec(start);
      playbackBaseOffsetRef.current=start;
      if(start>0){setStatus('paused');statusRef.current='paused';}
      setBannerNotice(null);
      try { const ctx=await studioAudioEngine.ensureContextAsync();if(ctx.state!=="running")throw Error("El motor de audio no está activo. Comprueba el dispositivo de salida."); } catch(error) {setBannerNotice(error instanceof Error?error.message:String(error));return;}

      if (preparationGeneration !== playGenerationRef.current) return;
      const targetId = overrideTrackId !== undefined ? overrideTrackId : armedTrackId;
      syncMetronomeToGuide(targetId, recordFromRef.current);
      if (overrideTrackId !== undefined) {
        setArmedTrackId(targetId);
      }

      // ATLAS 4.1.1: Native SIGNAL CORE (ASIO / WASAPI Shared / WASAPI Exclusive) Audiovisual Recording Coordinator
      // Camera capture is independent of the audio driver (video-only getUserMedia, NEVER opens browser mic!)
      // and synchronized to the single C++ master clock.
      const nativeBackend = hardware.settings.audioDriverBackend;
      if (nativeBackend && nativeBackend !== 'webaudio') {
        const vstiTrackId = recordAudioSource === 'physical'
          ? undefined
          : recordAudioSource === 'master_vsti' ? -1 : Number(recordAudioSource.slice(5));
        if (vstiTrackId !== undefined && !studioAudioEngine.isNativeUnifiedEngineActive()) {
          setBannerNotice('La captura digital VSTi requiere una sesión activa del motor unificado.');
          return;
        }
        recordingTrackIdRef.current = targetId;
        const targetTrackObj = activeTracksRef.current.find((t) => t.id === targetId);
        const savedSlotRoute = readRoute(targetId);
        let armedChannels: number[];
        if (savedSlotRoute && Number.isInteger(savedSlotRoute.left) && Number.isInteger(savedSlotRoute.right)) {
          const l1 = Math.max(1, (savedSlotRoute.left as number) + 1);
          const r1 = Math.max(1, (savedSlotRoute.right as number) + 1);
          armedChannels = l1 === r1 ? [l1] : [l1, r1];
        } else if (targetTrackObj?.inputRoute?.leftChannel != null) {
          const l1 = Math.max(1, targetTrackObj.inputRoute.leftChannel);
          const r1 = targetTrackObj.inputRoute.rightChannel != null ? Math.max(1, targetTrackObj.inputRoute.rightChannel) : l1;
          armedChannels = (targetTrackObj.inputRoute.mono || l1 === r1) ? [l1] : [l1, r1];
        } else if (hardware.settings.nativeArmedChannels?.length) {
          armedChannels = hardware.settings.nativeArmedChannels;
        } else {
          // Strict mono default (Input 1 only — NEVER silently arm Input 2!)
          armedChannels = [1];
        }
        const sampleRate = hardware.settings.sampleRatePreferred ?? 48000;
        const bufferFrames = hardware.settings.bufferSizeSamples ?? 128;
        const format = hardware.settings.nativeFormat ?? 'float32';

        // Stage 1-3: Prepare independent video-only camera stream (NEVER opens browser microphone -> zero ASIO conflict!)
        let videoStream: MediaStream | null = null;
        let videoRecorder: MediaRecorder | null = null;
        let videoReady = false;
        let cameraNotice = '';
        try {
          const existingVideoTracks = hardware.liveStream?.getVideoTracks().filter((tr) => tr.readyState === 'live') ?? [];
          if (existingVideoTracks.length > 0) {
            videoStream = new MediaStream(existingVideoTracks);
          } else if (navigator.mediaDevices?.getUserMedia) {
            const vidConstraints: MediaTrackConstraints = hardware.settings.videoDeviceId
              ? { deviceId: { exact: hardware.settings.videoDeviceId } }
              : { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
            videoStream = await navigator.mediaDevices.getUserMedia({ video: vidConstraints, audio: false });
          }
          if (videoStream && videoStream.getVideoTracks().some((tr) => tr.readyState === 'live')) {
            nativeVideoStreamRef.current = videoStream;
            // ATLAS 4.1.2 P1: Immediately bind acquired camera stream to live preview so tile is never black!
            if (existingVideoTracks.length === 0) {
              hardware.adoptVideoStream(videoStream);
            }
            const { mimeType } = pickSupportedVideoMimeType('webm_vp8');
            nativeVideoMimeRef.current = mimeType || 'video/webm';
            const probeRec = (() => {
              try {
                return new MediaRecorder(videoStream, { mimeType, videoBitsPerSecond: 3_500_000 });
              } catch {
                return new MediaRecorder(videoStream);
              }
            })();
            await warmRecorder(probeRec);
            videoRecorder = (() => {
              try {
                return new MediaRecorder(videoStream, { mimeType, videoBitsPerSecond: 3_500_000 });
              } catch {
                return new MediaRecorder(videoStream);
              }
            })();
            nativeVideoChunksRef.current = [];
            videoRecorder.ondataavailable = (ev) => {
              if (ev.data && ev.data.size > 0) nativeVideoChunksRef.current.push(ev.data);
            };
            nativeVideoStopPromiseRef.current = new Promise<Blob | null>((resolve) => {
              videoRecorder!.onstop = () => {
                const chunks = nativeVideoChunksRef.current;
                nativeVideoChunksRef.current = [];
                if (!chunks.length) { resolve(null); return; }
                resolve(new Blob(chunks, { type: videoRecorder!.mimeType || nativeVideoMimeRef.current || 'video/webm' }));
              };
              videoRecorder!.onerror = () => resolve(null);
            });
            nativeVideoRecorderRef.current = videoRecorder;
            videoReady = true;
          }
        } catch (camErr) {
          cameraNotice = ` (Cámara no disponible: ${camErr instanceof Error ? camErr.message : String(camErr)} · grabando solo audio PCM)`;
          nativeVideoRecorderRef.current = null;
          nativeVideoStopPromiseRef.current = null;
        }

        // Stage backing media before starting a native recording.
        try {
          if (preparationGeneration !== playGenerationRef.current) throw new DOMException('Captura cancelada.', 'AbortError');
          if (studioAudioEngine.isNativeUnifiedEngineActive()) {
            await syncSessionToUnifiedEngine(activeTracksRef.current, targetId);
            const staged = await scheduleAllTrackAudio(recordFromRef.current, 0, targetId);
            if (staged?.failedTracks.length) throw Error(`Falló la carga MIDI: ${staged.failedTracks.join(', ')}`);
          }
          if (preparationGeneration !== playGenerationRef.current) throw new DOMException('Captura cancelada.', 'AbortError');
        } catch (error) {
          if (videoStream && videoStream !== hardware.liveStream) videoStream.getTracks().forEach(track => track.stop());
          nativeVideoStreamRef.current = null;
          nativeVideoRecorderRef.current = null;
          nativeVideoStopPromiseRef.current = null;
          setBannerNotice(`No se pudo preparar el overdub: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        cueVideosForPlayback(recordFromRef.current, targetId);
        setForceLiveTrackId(targetId);

        statusRef.current = 'counting_in';
        setStatus('counting_in');
        setBannerNotice(
          `Preparando captura ${videoReady ? 'audiovisual' : 'de audio'} nativa ${nativeBackend.toUpperCase()} (${vstiTrackId === undefined ? `${armedChannels.length} ch @ ${sampleRate} Hz` : 'VSTi estéreo Pre-FX'})${cameraNotice}…`
        );

        await studioAudioEngine
          .startCountIn({
            preRollLeadSec: 0.15,
            projectPositionSec: recordFromRef.current,
            beatGrid: referenceBeatGridRef.current,
            continueMetronomeAfter: metronomeRef.current.enabled && !studioAudioEngine.isNativeUnifiedEngineActive(),
            onVisualTick: (ci) => {
              setCountInState(ci);
              setMetroBeat(ci.currentBeat);
            },
            onOngoingBeat: (beat) => {
              setMetroBeat(beat);
            },
            onPreRoll: () => {},
            onDownbeat: (downbeatAudioTime) => {
              if (statusRef.current !== 'counting_in') return;
              void (async () => {
                try {
                  const apiBackend = nativeBackend.replace('_', '-') as
                    | 'wasapi-shared'
                    | 'wasapi-exclusive'
                    | 'asio'
                    | 'synthetic';
                  const hwArmZeroBased = armedChannels.map((ch) => Math.max(0, Math.round(ch) - 1));
                  nativeVideoStartPerfRef.current = 0;
                  nativeAudioStartPerfRef.current = 0;

                  // Stage 6: Start video MediaRecorder & native PCM recording in coordination
                  if (videoRecorder && videoRecorder.state === 'inactive') {
                    nativeVideoStartPerfRef.current = performance.now();
                    try { videoRecorder.start(1000); } catch { /* audio capture continues */ }
                  }
                  const res = await startNativeRecording({
                    backend: apiBackend,
                    device: hardware.settings.nativeAudioDeviceId || undefined,
                    arm: vstiTrackId === undefined ? hwArmZeroBased : [],
                    vstiTrackId,
                    projectStartSec: recordFromRef.current,
                    excludePlaybackTrackId: targetId,
                    sampleRate,
                    block: bufferFrames,
                    format,
                    realtime: true,
                  });
                  nativeAudioStartPerfRef.current = performance.now();
                  if (statusRef.current !== 'counting_in') {
                    // User cancelled right as recording started: stop without overwriting prior takes
                    if (videoRecorder && videoRecorder.state !== 'inactive') {
                      try { videoRecorder.stop(); } catch { /* ignore */ }
                    }
                    await stopNativeRecording(res.sessionId).catch(() => {});
                    await discardNativeRecording(res.sessionId).catch(() => {});
                    if (videoStream && videoStream !== hardware.liveStream) videoStream.getTracks().forEach((track) => track.stop());
                    if (nativeVideoStreamRef.current === videoStream) nativeVideoStreamRef.current = null;
                    return;
                  }
                  nativeRecordingSessionRef.current = { id: res.sessionId, captureVsti: vstiTrackId !== undefined };
                  const actualStart = studioAudioEngine.getAudioCurrentTime();
                  recordDownbeatAudioRef.current = Math.max(downbeatAudioTime, actualStart);
                  statusRef.current = 'recording';
                  setStatus('recording');
                  setCountInState(EMPTY_COUNT_IN);
                  setBannerNotice(
                    `Grabando ${videoReady ? 'Audio + Video' : 'Audio'} (${nativeBackend.toUpperCase()}) · ${vstiTrackId === undefined ? `Canales [${armedChannels.join(', ')}] · ${sampleRate}` : `VSTi estéreo Pre-FX · ${res.sampleRate}`} Hz`
                  );

                  // Start overdub backing tracks + MIDI clips + visuals
                  if (studioAudioEngine.isNativeUnifiedEngineActive()) {
                    nativeMasterClock.primeOnPlay(recordFromRef.current, res.sampleRate);
                  } else {
                    scheduleAllTrackAudio(recordFromRef.current, actualStart, targetId);
                  }
                  if (!studioAudioEngine.isNativeUnifiedEngineActive() && metronomeRef.current.enabled) {
                    studioAudioEngine.startMetronome(
                      (beat) => setMetroBeat(beat),
                      0.02,
                      actualStart,
                      recordFromRef.current,
                      referenceBeatGridRef.current
                    );
                  }
                  launchTrackVisuals(recordFromRef.current, actualStart, targetId);

                  // Auto-stop duration support (reference / fixed / 10-min safety guard)
                  const existingOtherTakes = activeTracksRef.current.filter(
                    (t) => t.id !== targetId && Boolean(t.videoUrl || t.audioBuffer) && t.durationSec > 0
                  );
                  let autoStopSec = 0;
                  if (durationMode === 'reference' && existingOtherTakes.length > 0) {
                    autoStopSec = trackEnd(masterGuide(existingOtherTakes) ?? existingOtherTakes.find((t) => t.audioOnly) ?? chooseTempoTrack(existingOtherTakes) ?? existingOtherTakes[0]) - recordFromRef.current;
                  } else if (durationMode === 'fixed' && fixedDurationSec > 0) {
                    autoStopSec = fixedDurationSec;
                  }
                  if (autoStopSec <= 0) autoStopSec = 600;
                  recordMaxTimerRef.current = window.setTimeout(() => {
                    void stopRecordingTake();
                  }, Math.round(autoStopSec * 1000));

                  const recTick = () => {
                    if (statusRef.current !== 'recording') return;
                    const elapsed = studioAudioEngine.isNativeUnifiedEngineActive()
                      ? Math.max(0, nativeMasterClock.getInterpolatedProjectTimeSec() - recordFromRef.current)
                      : Math.max(0, studioAudioEngine.getAudioCurrentTime() - actualStart);
                    setCurrentTimeSec(recordFromRef.current + elapsed);
                    playbackRafRef.current = requestAnimationFrame(recTick);
                  };
                  playbackRafRef.current = requestAnimationFrame(recTick);
                } catch (e) {
                  if (videoRecorder && videoRecorder.state !== 'inactive') {
                    try { videoRecorder.stop(); } catch { /* ignore */ }
                  }
                  if (vstiTrackId !== undefined && nativeVideoStreamRef.current) {
                    if (nativeVideoStreamRef.current !== hardware.liveStream) {
                      nativeVideoStreamRef.current.getTracks().forEach((track) => track.stop());
                    }
                    nativeVideoStreamRef.current = null;
                  }
                  setBannerNotice(
                    `Fallo al abrir captura nativa (${nativeBackend.toUpperCase()}): ${
                      e instanceof Error ? e.message : String(e)
                    }. No se aplicó fallback silencioso.`
                  );
                  stopAll();
                }
              })();
            },
          })
          .catch((error) => {
            if (videoRecorder && videoRecorder.state !== 'inactive') {
              try { videoRecorder.stop(); } catch { /* ignore */ }
            }
            setBannerNotice(`No se pudo iniciar el conteo: ${error instanceof Error ? error.message : String(error)}`);
            stopAll();
          });
        return;
      }

      // Ensure camera & microphone stream is active
      let stream = hardware.liveStream;
      const requestedInput=readRoute(targetId)?.device??hardware.settings.audioInputDeviceId;
      if (!streamMatches(stream,requestedInput)||!stream?.getVideoTracks().some(t=>t.readyState==='live')) {
        stream = await hardware.startLiveStream({...hardware.settings,audioInputDeviceId:requestedInput});
      }

      if (!stream) {
        setHardwareModalOpen(true);
        setBannerNotice(
          'Autoriza tu cámara y micrófono en el panel de Dispositivos para comenzar a grabar.'
        );
        return;
      }

      try {const route=captureRoute(targetId,stream,hardware.settings.audioInputDeviceId);studioAudioEngine.setInputRoute(route,hardware.settings.channelMode);}
      catch(error){setBannerNotice(error instanceof Error?error.message:String(error));return;}

      cueVideosForPlayback(recordFromRef.current, targetId);

      setForceLiveTrackId(targetId);
      statusRef.current = 'counting_in';
      setStatus('counting_in');

      // Warm the same media encoder before any audible count-in. The actual take still uses the original clock anchor.
      try {
        setBannerNotice('Preparando cámara antes del conteo…');
        internalCaptureStreamRef.current = null;
        if (recordAudioSource !== 'physical') {
          if (recordAudioSource.startsWith('vsti:')) {
            const srcId = Number(recordAudioSource.slice(5));
            const srcTrack = activeTracksRef.current.find((t) => t.id === srcId && t.mix.vstiInstrument);
            if (!srcTrack) {
              throw new Error('La fuente VSTi interna seleccionada ya no está disponible. Elige otra fuente antes de grabar (no se cambió a micrófono automáticamente).');
            }
          }
          const vstiStream = await midiLiveService.getInternalVstiCaptureStream();
          if (!vstiStream || !vstiStream.getAudioTracks().length) {
            throw new Error('No se pudo inicializar el bus digital interno de captura VSTi.');
          }
          internalCaptureStreamRef.current = vstiStream;
        }
        const processed =
          recordAudioSource !== 'physical' && internalCaptureStreamRef.current
            ? internalCaptureStreamRef.current
            : studioAudioEngine.getProcessedRecordAudioStream();
        const recordStream=new MediaStream([...stream.getVideoTracks(),...(processed?.getAudioTracks().length?processed.getAudioTracks():stream.getAudioTracks())]);
        const {mimeType}=pickSupportedVideoMimeType('webm_vp8');
        let probe:MediaRecorder;try{probe=new MediaRecorder(recordStream,{mimeType,videoBitsPerSecond:3_500_000,audioBitsPerSecond:192_000});}catch{probe=new MediaRecorder(recordStream);}
        await warmRecorder(probe);
        if(statusRef.current!=='counting_in')return;
        setBannerNotice(null);
      }catch(error){if(statusRef.current==='counting_in'){setBannerNotice(error instanceof Error?error.message:String(error));stopAll();}return;}
      await studioAudioEngine.startCountIn({
        preRollLeadSec: 0.3,
        projectPositionSec:recordFromRef.current,beatGrid:referenceBeatGridRef.current,
        continueMetronomeAfter: metronomeRef.current.enabled,
        onVisualTick: (ci) => {
          setCountInState(ci);
          setMetroBeat(ci.currentBeat);
        },
        onOngoingBeat: (beat) => {
          setMetroBeat(beat);
        },
        onPreRoll: (downbeatAudioTime) => {
          if (statusRef.current !== 'counting_in') return;
          handleCountInPreRoll(downbeatAudioTime);
          enterRecordingDownbeat(targetId, stream!, downbeatAudioTime);
        },
        onDownbeat: (downbeatAudioTime) => {
          if (statusRef.current !== 'counting_in') return;
          // Recorder is already preparing in pre-roll.
        },
      }).catch(error=>{setBannerNotice(`No se pudo iniciar el conteo: ${error instanceof Error?error.message:String(error)}`);stopAll();});
      }finally{preparingRecordingRef.current=false;}
    },
    [
      currentTimeSec,totalDurationSec,armedTrackId,durationMode,recordAudioSource,
      cueVideosForPlayback,
      enterRecordingDownbeat,
      handleCountInPreRoll,
      hardware,
      status,
      stopAll,
      stopRecordingTake,
      syncMetronomeToGuide,
    ]
  );

  // Track Actions
  const handleSelectArm = useCallback((trackId: number) => {
    if (trackId >= 8) return;
    setArmedTrackId(trackId);
    setForceLiveTrackId(null);
    // ATLAS 4.1.2 P1: In ASIO/WASAPI mode, ensure live video-only camera preview starts immediately on arm
    // without touching Chromium audio!
    const isNative =
      studioAudioEngine.isNativeUnifiedEngineActive() ||
      Boolean(hardware.settings.audioDriverBackend && hardware.settings.audioDriverBackend !== 'webaudio');
    const hasLiveCam = Boolean(hardware.liveStream?.getVideoTracks().some((t) => t.readyState === 'live'));
    if (isNative && !hasLiveCam && !hardware.isRequesting && typeof navigator.mediaDevices?.getUserMedia === 'function') {
      void hardware.startLiveStream(undefined, { videoOnly: true });
    }
  }, [hardware]);

  const handleQuickRecordHere = useCallback(
    async (trackId: number) => {
      await handleRecordToggle(trackId);
    },
    [handleRecordToggle]
  );

  const handlePrepareRerecord = useCallback(
    async (trackId: number) => {
      await handleRecordToggle(trackId);
    },
    [handleRecordToggle]
  );

  const handleDeleteTake = useCallback(async (trackId: number) => {
    if (deletingTakeRef.current || playPreparingRef.current || preparingRecordingRef.current) return;
    if (!['stopped', 'paused'].includes(statusRef.current)) return;
    const track = tracks.find(candidate => candidate.id === trackId);
    if (!track) return;
    deletingTakeRef.current = true;
    try {
      await deleteTakeMedia(track);
      setArmedTrackId(trackId);
      setForceLiveTrackId(null);
    } catch (error) {
      setBannerNotice(`No se pudo eliminar la toma: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      deletingTakeRef.current = false;
    }
  }, [tracks, deleteTakeMedia]);

  const handleUploadFile = useCallback(
    async (trackId: number, file: File) => {
      stopAll();
      const url = URL.createObjectURL(file);
      const [dur, decodedBuffer] = await Promise.all([
        readVideoDuration(url),
        studioAudioEngine.decodeAudioBlob(file),
      ]);
      const finalDur =
        decodedBuffer && decodedBuffer.duration > 0.1
          ? decodedBuffer.duration
          : dur > 0
          ? dur
          : 10;

      setTracks((prev) =>
        prev.map((t) => {
          if (t.id !== trackId) return t;
          if (t.videoUrl) URL.revokeObjectURL(t.videoUrl);
          return {
            ...t,
            blob: file,
            videoUrl: url,
            audioBuffer: decodedBuffer,
            nativeVstiWav: undefined,
            durationSec: finalDur,
            trimStartSec: 0,
            source: 'uploaded',
            startSec:0,audioOnly:false,referenceInfo:undefined, clipRegions:undefined,
            recordedAtMs: null,
          };
        })
      );
      setForceLiveTrackId(null);
      setBannerNotice(null);
    },
    [stopAll]
  );

  const guide=masterGuide(tracks);
  const rhythmGuide=chooseTempoTrack(tracks.filter(t=>t.audioOnly));
  const metricGrid=rhythmGuide?.referenceInfo?.grid;
  const activeMidiMeter=metronome.followReferenceTempo&&metricGrid?.meterBeats ? midiMeterAt(metricGrid.beatTimesSec,metricGrid.meterBeats,currentTimeSec-(rhythmGuide?.startSec??0)-(rhythmGuide?.mix.syncOffsetMs??0)/1000+(rhythmGuide?.trimStartSec??0)-(metronome.clickOffsetMs??0)/1000) : undefined;
  async function addSessionAudio(files:File[], asGuide:boolean, progress?:(s:string)=>void, neural=true) {
    const {next,grid,count,warning,midi}=await prepareBacking(files,asGuide,tracks,{defaults:createInitialTracks,decode:importAudio,analyze:analyzeReferenceTempo,wav:wavBlob,music:musicRequest},progress,neural);
    stopAll();for(const old of tracks)if(old.audioOnly&&old.videoUrl&&!next.some(t=>t.videoUrl===old.videoUrl))URL.revokeObjectURL(old.videoUrl);
    if(midi&&files[0]){const midiGuide=masterGuide(next);if(midiGuide?.referenceInfo)midiGuide.referenceInfo={...midiGuide.referenceInfo,originalMidi:files[0],originalMidiName:files[0].name};void inspectMidi(files[0]);}else if(asGuide)clearInspectedMidi();
    setTracks(next);setForceLiveTrackId(null);setDurationMode('reference');
    const empty=next.find(t=>t.id<template&&!t.blob);if(empty)setArmedTrackId(empty.id);
    setMetronome(m=>({...m,bpm:m.followReferenceTempo&&grid?.bpm?Math.max(40,Math.min(240,grid.bpm)):m.bpm}));
    const msg=(midi?count+' pistas MIDI renderizadas':asGuide?'Canción importada':count+' stems importados')+' en acompañamiento; cámaras intactas.'+warning;setBannerNotice(msg);return msg;
  }
  function setGuideGrid(start:number,bpm:number,section:boolean){
    const target=rhythmGuide??guide;if(!target||target.referenceInfo?.grid?.meterBeats?.length)return;
    const grid=editGrid(target.referenceInfo?.grid??null,start,bpm,target.durationSec,section);
    setTracks(prev=>prev.map(t=>t.id===target.id?{...t,referenceInfo:{...target.referenceInfo,midi:target.referenceInfo?.midi??false,source:'manual',grid}}:t));
    setMetronome(m=>({...m,bpm:grid.bpm,followReferenceTempo:true}));
  }
  function setTempoScale(factor:number){const target=rhythmGuide??guide;const grid=target?.referenceInfo?.grid;if(!target||!grid||grid.meterBeats?.length||grid.bpm*factor<40||grid.bpm*factor>240)return;const updated=scaleGrid(grid,factor);setTracks(prev=>prev.map(t=>t.id===target.id?{...t,referenceInfo:{...target.referenceInfo!,source:'manual',grid:updated}}:t));setMetronome(m=>({...m,bpm:updated.bpm,followReferenceTempo:true}));}
  async function analyzeRhythm(progress:(s:string)=>void){const target=tracks.find(t=>t.audioOnly&&t.audioBuffer&&/\b(drums?|bateria|batería)\b/i.test(t.name))??guide;if(!target?.audioBuffer)throw Error('Carga una referencia o batería.');if(guide?.referenceInfo?.midi)throw Error('El MIDI ya contiene su propio tempo.');const {grid}=await musicRequest('tempo',wavBlob(target.audioBuffer),progress);setTracks(prev=>prev.map(t=>t.id===target.id?{...t,referenceInfo:{midi:false,role:target.id===guide?.id?'master':'rhythm',source:'neural',grid}}:t.referenceInfo?.source==='manual'?{...t,referenceInfo:{...t.referenceInfo,source:'audio'}}:t));setMetronome(m=>({...m,bpm:grid.bpm,followReferenceTempo:true}));return 'Mapa neuronal calculado sobre '+target.name+'. Comprueba el clic.';}
  function clearBacking(){stopAll();clearInspectedMidi();tracks.filter(t=>t.audioOnly).forEach(t=>{if(t.videoUrl)URL.revokeObjectURL(t.videoUrl)});setTracks(prev=>prev.filter(t=>!t.audioOnly));referenceBeatGridRef.current=null;setBannerNotice('Acompañamiento eliminado; cámaras intactas.');}

  const handleRenameTrack = useCallback((trackId: number, name: string) => {
    setTracks((prev) =>
      prev.map((t) => (t.id === trackId ? { ...t, name } : t))
    );
  }, []);

  const handleToggleMirror = useCallback((trackId: number) => {
    setTracks((prev) =>
      prev.map((t) => (t.id === trackId ? { ...t, mirrored: !t.mirrored } : t))
    );
  }, []);

  const handleToggleFitMode = useCallback((trackId: number) => {
    setTracks((prev) =>
      prev.map((t) =>
        t.id === trackId
          ? { ...t, fitMode: t.fitMode === 'contain' ? 'cover' : 'contain' }
          : t
      )
    );
  }, []);

  const handleCycleTrackZoom = useCallback((trackId: number) => {
    setTracks((prev) =>
      prev.map((t) => {
        if (t.id !== trackId) return t;
        const curr = t.zoom ?? 1;
        const next = curr < 1.1 ? 1.25 : curr < 1.4 ? 1.5 : 1;
        return { ...t, zoom: next };
      })
    );
  }, []);

  // Update per-track mix; if syncOffsetMs changes while playing, live-reschedule both AudioBuffer AND <video>!
  const handleUpdateTrackMix = useCallback(
    (trackId: number, patch: Partial<ChannelMixSettings>) => {
      setTracks((prev) =>
        prev.map((t) =>
          t.id === trackId ? { ...t, mix: { ...t.mix, ...patch } } : t
        )
      );

      if(patch.videoAdvanceMs!==undefined){
        const track=activeTracksRef.current.find(t=>t.id===trackId),el=videoElementsRef.current.get(trackId);
        if(track&&el){const time=statusRef.current==='playing'?playbackBaseOffsetRef.current+Math.max(0,studioAudioEngine.getAudibleAudioTime()-playbackStartAudioRef.current):playbackBaseOffsetRef.current;const plan=visualPlan(time,{...track,mix:{...track.mix,...patch}});try{el.currentTime=Math.max(0,Math.min(plan.mediaTimeSec,Number.isFinite(el.duration)?Math.max(0,el.duration-.03):plan.mediaTimeSec));}catch{}}
      }
      if (patch.syncOffsetMs !== undefined && statusRef.current === 'playing') {
        const track = activeTracksRef.current.find((t) => t.id === trackId);
        const nowAudio = studioAudioEngine.getAudioCurrentTime();
        const restartAt=nowAudio+.015;
        const masterNow = playbackBaseOffsetRef.current + Math.max(0,restartAt-playbackStartAudioRef.current);

        if (track?.audioBuffer) {
          const plan = computePlaybackStartOffset(
            masterNow,
            patch.syncOffsetMs,
            track.audioBuffer.duration,
            0, track.startSec
          );
          if (plan.shouldPlay) {
            studioAudioEngine.startTrackBuffer(
              trackId,
              track.audioBuffer,
              restartAt + plan.delayBeforePlaySec,
              plan.mediaTimeSec
            );
          } else {
            studioAudioEngine.stopTrackBuffer(trackId);
          }
        }

        const el = videoElementsRef.current.get(trackId);
        if (el && track && track.durationSec > 0) {
          const vPlan = visualPlan(masterNow,{...track,mix:{...track.mix,...patch}});
          if (vPlan.shouldPlay && vPlan.delayBeforePlaySec === 0) {
            try {
              el.currentTime = vPlan.mediaTimeSec;
            } catch {
              // Ignore
            }
          }
        }
      }
    },
    []
  );

  const handleToggleTileMute = useCallback(
    (trackId: number) => {
      const curr = activeTracksRef.current.find((t) => t.id === trackId);
      if (curr) {
        handleUpdateTrackMix(trackId, { muted: !curr.mix.muted });
      }
    },
    [handleUpdateTrackMix]
  );

  const handleToggleTileSolo = useCallback(
    (trackId: number) => {
      const curr = activeTracksRef.current.find((t) => t.id === trackId);
      if (curr) {
        handleUpdateTrackMix(trackId, { solo: !curr.mix.solo });
      }
    },
    [handleUpdateTrackMix]
  );

  const handleAdjustTileSyncOffset = useCallback(
    (trackId: number, nextMs: number) => {
      handleUpdateTrackMix(trackId, {
        syncOffsetMs: Math.max(-300, Math.min(300, Math.round(nextMs))),
      });
    },
    [handleUpdateTrackMix]
  );

  const handleResetTrackMix = useCallback((trackId: number) => {
    setTracks((prev) =>
      prev.map((t) =>
        t.id === trackId ? { ...t, mix: createDefaultMixSettings() } : t
      )
    );
  }, []);

  const handleDownloadIndividualTrack = useCallback(
    (trackId: number) => {
      const track = tracks.find((t) => t.id === trackId);
      if (!track?.blob) return;
      if(track.audioOnly && track.audioBuffer){triggerBlobDownload(wavBlob(track.audioBuffer),sanitizeFilename(track.name)+'.wav');return;}
      const ext = track.blob.type.includes('mp4') ? 'mp4' : 'webm';
      triggerBlobDownload(
        track.blob,
        `jmcstudio_pista_${track.id + 1}_${sanitizeFilename(track.name)}.${ext}`
      );
    },
    [tracks]
  );

  const handleDownloadAllIndividual = useCallback(() => {
    const recorded = activeTracks.filter((t) => Boolean(t.blob));
    recorded.forEach((track, idx) => {
      window.setTimeout(() => {
        handleDownloadIndividualTrack(track.id);
      }, idx * 250);
    });
  }, [activeTracks, handleDownloadIndividualTrack]);

  // Composite Video Export
  const tileActions=useRef({quick:handleQuickRecordHere,rerecord:handlePrepareRerecord,download:handleDownloadIndividualTrack});
  useLayoutEffect(()=>{tileActions.current={quick:handleQuickRecordHere,rerecord:handlePrepareRerecord,download:handleDownloadIndividualTrack};},[handleQuickRecordHere,handlePrepareRerecord,handleDownloadIndividualTrack]);
  const tileQuickRecord=useCallback((id:number)=>void tileActions.current.quick(id),[]);
  const tileRerecord=useCallback((id:number)=>void tileActions.current.rerecord(id),[]);
  const tileDownload=useCallback((id:number)=>void tileActions.current.download(id),[]);

  const snapshotMasterRack = async (settings: MasterSettings): Promise<MasterSettings> => {
    if (!studioAudioEngine.isNativeUnifiedEngineActive()) return settings;
    const snapshot = async <T extends Pick<MasterSettings, 'inserts' | 'vstInserts'>>(target: T): Promise<T> => {
      const effects = target.inserts?.flatMap(item => item.kind === 'vst3' ? [item.vst] : []) ?? target.vstInserts ?? [];
      const states = new Map(await Promise.all(effects.map(async slot => {
        try {
          const {stateBase64} = await getVst3RackState(slot.instanceId);
          return [slot.instanceId, stateBase64] as const;
        } catch (error) {
          if (error instanceof VstHostRequestError && error.status === 404) return [slot.instanceId, null] as const;
          throw error;
        }
      })));
      const saveSlot = (slot: VstPluginSlot): VstPluginSlot => {
        const state = states.get(slot.instanceId);
        return state ? {...slot, stateChunkBase64: state, parameters: {}} : slot;
      };
      return {
        ...target,
        inserts: target.inserts?.map(item => item.kind === 'vst3' ? {...item, vst: saveSlot(item.vst)} : item),
        vstInserts: target.vstInserts?.map(saveSlot),
      };
    };
    const [saved, buses] = await Promise.all([
      snapshot(settings), Promise.all((settings.buses ?? []).map(snapshot)),
    ]);
    return {...saved, buses};
  };

  const handleStartExport = useCallback(
    async (config: ExportConfig | 'wav',wavScope:ExportScope='takes') => {
      if(sessionCommands.current.transitioning || statusRef.current==='exporting' || playPreparingRef.current || deletingTakeRef.current || preparingRecordingRef.current)return;
      if(statusRef.current==='recording'||statusRef.current==='counting_in')return;
      if (!hasAnyTakes || totalDurationSec <= 0) {setExportError('No hay una toma válida con duración para exportar.');return;}
      if(config!=='wav'&&!activeTracks.some(t=>t.videoUrl&&!t.audioOnly)){setExportError('No hay video grabado. Usa Guardar mezcla WAV.');return;}
      const range=exportRange(activeTracks,totalDurationSec,config==='wav'?wavScope:config.scope);
      if(range.duration<=0){setExportError('El intervalo de exportación está vacío.');return;}
      stopAll();
      setExportError(null);
      setExportNotice(null);
      setExportProgress(0);setExportMixWav(null);setLastExportFile(null);
      const startMs=performance.now();const timing:RenderTiming={phase:'prepare',completed:0,total:0,phaseStartedMs:startMs,startedMs:startMs,audioDuration:range.duration,isWav:config==='wav'};
      setExportTiming({...timing});
      const report=(phase:RenderPhase,completed:number,total:number)=>{if(timing.phase!==phase){timing.phase=phase;timing.phaseStartedMs=performance.now();}timing.completed=completed;timing.total=total;setExportTiming({...timing});};
      const snapshot=activeTracks.map(t=>({...t,mix:{...t.mix,nativeFx:t.mix.nativeFx?{...t.mix.nativeFx}:undefined}}));
      setStatus('exporting');
      statusRef.current = 'exporting';

      const controller = new AbortController();
      exportAbortRef.current = controller;
      try {
      // Same master/track snapshot as the monitor; no separate MIDI gain or normalization.
      await studioAudioEngine.ensureContextAsync();
      studioAudioEngine.updateMasterSettings(await snapshotMasterRack(master));
      const exportSig=String(metronomeRef.current.timeSignature||'4/4').split('/').map(Number);
      studioAudioEngine.setExportTransportContext({tempo:metronomeRef.current.bpm||120,sigNum:exportSig[0]||4,sigDen:exportSig[1]||4});
      snapshot.forEach((track, idx) => {
        studioAudioEngine.updateTrackMix(
          track.id,
          track.mix,
          computeEffectiveAudible(idx, snapshot)
        );
      });

        const hasInstrument=(t:TrackState)=>Boolean((t.mix.vstiInstrument?.enabled&&!t.mix.vstiInstrument.bypassed)||t.mix.vstInserts?.some(v=>v.isInstrument&&v.enabled&&!v.bypassed));
        if(studioAudioEngine.isNativeUnifiedEngineActive()&&snapshot.some(t=>hasInstrument(t)&&t.midiClip?.notes?.length)){
          // Use the already working native instances. Do not recreate commercial instruments.
          await sessionCommands.current.drain();
          await unifiedEngineClient.transportStop();
          await midiLiveService.stopRealtimeMidiPlayback();
          for(const t of snapshot)if((t.videoUrl||t.blob)&&!t.audioBuffer&&!t.isInstrumentTrack){
            const decoded=t.blob?await studioAudioEngine.decodeAudioBlob(t.blob):null;
            if(!decoded)throw Error('Audio no preparado para captura nativa: '+t.name);
            t.audioBuffer=decoded;
          }
          await syncSessionToUnifiedEngine(snapshot,null,true);
          const sig=String(metronomeRef.current.timeSignature||'4/4').split('/').map(Number);
          await unifiedEngineClient.setTempo(metronomeRef.current.bpm||120,sig[0]||4,sig[1]||4);
          const staged=await midiLiveService.startRealtimeMidiPlayback(snapshot,0);
          if(staged.failedTracks.length)throw Error('No se pudo preparar MIDI: '+staged.failedTracks.join(', '));
          controller.signal.throwIfAborted();
          studioAudioEngine.setNativeMasterExportCapture(async(start,duration,signal,progress)=>{
            signal?.throwIfAborted();progress(0);
            const expected=snapshot.filter((t,i)=>hasInstrument(t)&&computeEffectiveAudible(i,snapshot)&&t.midiClip?.notes?.some(n=>n.startSec+(t.startSec??0)<start+duration&&n.startSec+n.durationSec+(t.startSec??0)>start)).map(t=>t.id);
            const url='/api/audio/unified/master-capture',headers={'x-jmc-studio':'1','Content-Type':'application/json'};
            const sr=getUnifiedSampleRate();
            const pending=fetch(url,{method:'POST',headers,body:JSON.stringify({startSec:start,endSec:start+duration,expected})});
            const abort=()=>{void fetch(url,{method:'DELETE',headers}).catch(()=>{});};
            signal?.addEventListener('abort',abort,{once:true});
            const tick=window.setInterval(()=>{void fetch(url,{headers}).then(r=>r.json()).then(s=>{
              if(signal?.aborted)abort();else if(s.busy)progress(Math.min(98,Math.floor(100*(Number(s.frames)||0)/Math.max(1,duration*sr))));
            }).catch(()=>{});},500);
            let blob:Blob;
            try{
              if(signal?.aborted)abort();
              const resp=await pending;
              if(!resp.ok){const failure=await resp.json().catch(()=>null);throw Error(failure?.error||'Error capturando el máster nativo.');}
              blob=await resp.blob();
              signal?.throwIfAborted();
            }finally{window.clearInterval(tick);signal?.removeEventListener('abort',abort);}
            await readNativeMasterHeader(blob,duration);
            progress(100);return blob;
          });
        }
        if(config==='wav'){
          const blob=await exportMasterWav(snapshot,range.duration,controller.signal,n=>{setExportProgress(n);report(n===100?'done':'audio',n/100*range.duration,range.duration);},range.start);
          const filename=sanitizeFilename(currentProjectName)+'_mezcla.wav';
          setLastExportFile({blob,filename});triggerBlobDownload(blob,filename);const meter=studioAudioEngine.readDiagnostics().lastMasterExport;setExportNotice(meter?.overs?'WAV exportado. ATENCIÓN: '+meter.overs+' muestras de canal superaron 0 dBFS antes del recorte. Reduce el nivel del máster y vuelve a exportar.':'Mezcla estéreo WAV exportada.');return;
        }
        const { blob, extension, warnings, actualVideoBitsPerSecond, actualAudioBitsPerSecond } = await exportCompositeVideo({
          template,
          aspectRatio,
          config,
          tracks:snapshot,
          videoElements: videoElementsRef.current,
          durationSec: range.duration,
          rangeStartSec:range.start,
          audioEngine: studioAudioEngine,
          onProgress: setExportProgress,
          onTiming:report,
          onMasterWav:config.includeMixWav?setExportMixWav:undefined,
          signal: controller.signal,
        });
        const filename = `jmcstudio_mezcla_${outputAspect(aspectRatio, config.visual).replace(':', 'x')}_${config.resolution}_${config.quality}_${config.fps}fps.${extension}`;
        setLastExportFile({ blob, filename });
        const exportMeter=studioAudioEngine.readDiagnostics().lastMasterExport;if(exportMeter?.overs)warnings.push('ATENCIÓN: '+exportMeter.overs+' muestras de canal por encima de 0 dBFS en la mezcla PCM. Reduce el nivel y vuelve a exportar.');
        setExportNotice(
          warnings.length > 0
            ? warnings.join(' ')
            : `Codificación reportada por el navegador: ${actualVideoBitsPerSecond > 0 ? `${(actualVideoBitsPerSecond / 1_000_000).toFixed(1)} Mbps de video` : 'video en automático'} y ${actualAudioBitsPerSecond > 0 ? `${Math.round(actualAudioBitsPerSecond / 1000)} kbps de audio` : 'audio en automático'}. Consulta el informe de cadencia del exportador.`
        );
        triggerBlobDownload(blob, filename);report('done',1,1);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'No se pudo completar la exportación.';
        setExportError(msg);setExportMixWav(null);
        setExportNotice(null);
      } finally {
        studioAudioEngine.setNativeMasterExportCapture(null);
        studioAudioEngine.setExportTransportContext(null);
        exportAbortRef.current = null;
        setStatus('stopped');
        statusRef.current = 'stopped';
      }
    },
    [activeTracks, aspectRatio, currentProjectName, hasAnyTakes, stopAll, template, totalDurationSec, master,syncSessionToUnifiedEngine,getUnifiedSampleRate]
  );

  const handleCancelExport = useCallback(() => {
    exportAbortRef.current?.abort();
  }, []);

  // Local IndexedDB Session Management
  const handleSaveProject = useCallback(
    async (name: string, asNew: boolean) => {
      setProjectsBusy(true);
      setProjectsStatusMsg(null);
      try {
        const id =
          !asNew && currentProjectId
            ? currentProjectId
            : `proj_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const record: SavedProjectRecord = {
          id,
          name,
          updatedAt: Date.now(),
          template,
          aspectRatio,
          durationMode,
          fixedDurationSec,
          metronome,
          master: await snapshotMasterRack(master),
          exportVisual,
          tracks: tracks.map(snapshotTrack),
          loopRange, markers,
        };
        await saveProjectToDb(record);
        setCurrentProjectId(id);
        setCurrentProjectName(name);
        await refreshSavedProjects();
        setProjectsStatusMsg(`Sesión "${name}" guardada en tu PC.`);
      } catch (err) {
        setProjectsStatusMsg(
          err instanceof Error ? err.message : 'No se pudo guardar la sesión.'
        );
      } finally {
        setProjectsBusy(false);
      }
    },
    [
      aspectRatio,
      currentProjectId,
      durationMode,
      exportVisual,
      fixedDurationSec,
      master,
      metronome,
      refreshSavedProjects,
      loopRange,markers,
      template,
      tracks,
    ]
  );

  const retireOpenSession=async()=>{
    await sessionCommands.current.drain();
    const old=activeTracksRef.current;
    const status=await unifiedEngineClient.getTelemetry();
    if(!status.ok)throw Error('No se pudo verificar el dispositivo de audio.');
    const native=Boolean(status.running&&status.telemetry);
    if(studioAudioEngine.isNativeUnifiedEngineActive()&&!native)
      throw Error('El motor nativo no confirmó su estado. Revisa Dispositivos antes de cambiar de sesión.');
    const readNativeIds=async()=>{
      if(!native)return [];
      const snap=await unifiedEngineClient.sendCommand('status');
      if(!Array.isArray(snap.tracks))throw Error('El motor no devolvió su inventario de pistas.');
      return snap.tracks.map((t:{trackId:number})=>t.trackId);
    };
    const pluginIds=new Set<string>();
    const add=(slot?:VstPluginSlot|null)=>{if(slot?.instanceId)pluginIds.add(slot.instanceId);};
    for(const t of old){
      add(t.mix.vstiInstrument);
      for(const v of t.mix.vstInserts??[])add(v);
      for(const item of t.mix.inserts??[])if(item.kind==='vst3')add(item.vst);
    }
    for(const rack of [master,...(master.buses??[])]){
      for(const v of rack.vstInserts??[])add(v);
      for(const item of rack.inserts??[])if(item.kind==='vst3')add(item.vst);
    }
    await retireProjectTracks(old.map(t=>t.id),{
      stopTransport:async()=>{
        if(native){await unifiedEngineClient.transportStop();await unifiedEngineClient.transportSeek(0);}
        await midiLiveService.setSelectedTrack(null);
      },
      readNativeTrackIds:readNativeIds,
      retireRoute:id=>midiLiveService.deleteTrackRoute(id,true),
      retireInstances:async()=>{
        for(const id of pluginIds){
          try{await deleteVst3Instance(id);}catch(e){if(!(e instanceof VstHostRequestError&&e.status===404))throw e;}
        }
      },
      removeNativeTrack:id=>unifiedEngineClient.sendCommand('remove_track',{trackId:id}),
      releaseMedia:async()=>{
        for(const b of new Set(old.map(t=>t.audioBuffer)))await unifiedEngineClient.releaseStagedAudioBuffer(b);
        for(const f of freezeCache.current.values())await unifiedEngineClient.releaseStagedAudioBuffer(f.pcm);
        freezeCache.current.clear();setFrozenIds(new Set());
      }
    });
    confirmedTrackDspSigRef.current.clear();trackDspSeqRef.current.clear();
    studioAudioEngine.retainTrackGraphs(new Set());
    setRecordAudioSource('physical');setArmedTrackId(0);setSelectedTrackId(0);
    referenceBeatGridRef.current=null;
  };

  const handleLoadProject = useCallback(
    async (id: string, recovery?:SavedProjectRecord):Promise<boolean> => {
      if(statusRef.current==='exporting'||statusRef.current==='recording'||statusRef.current==='counting_in'||playPreparingRef.current||preparingRecordingRef.current||deletingTakeRef.current||freezeRenderAbort.current||!sessionCommands.current.begin())return false;
      const pendingUrls:string[]=[];let committed=false;
      setProjectsBusy(true);
      setProjectsStatusMsg(null);
      try {
        stopAll();
        const record = recovery ?? await loadProjectFromDb(id);
        if (!record) {
          setProjectsStatusMsg('La sesión seleccionada no existe.');
          return false;
        }

        if (!Array.isArray(record.tracks)) throw Error('La sesión no contiene una lista válida de pistas. Se conserva el proyecto abierto.');
        const restoredTracks: TrackState[] = await mapSequential(
          record.tracks, async (st) => {
            let videoUrl: string | null = null;
            let audioBuffer: AudioBuffer | null = null;
            if (st.blob) {
              audioBuffer = st.nativeVstiWav
                ? decodeNativeVstiTake(await st.nativeVstiWav.arrayBuffer())
                : st.pcm ? restorePcm(st.pcm,studioAudioEngine.ensureContext()) : await studioAudioEngine.decodeAudioBlob(st.blob);
              videoUrl = URL.createObjectURL(st.blob);pendingUrls.push(videoUrl);
            }
            return {
              visualFx: st.visualFx,
              id: st.id,
              name: st.name,
              accentColor: st.accentColor,
              mirrored: st.mirrored,
              zoom: st.zoom ?? 1,
              fitMode: st.fitMode ?? 'cover',
              blob: st.blob,
              nativeVstiWav: st.nativeVstiWav,
              videoUrl,
              audioBuffer,
              durationSec: audioBuffer?.duration ?? st.durationSec,
              trimStartSec: st.trimStartSec ?? 0,
              source: st.source,
              recordedAtMs:st.recordedAtMs,
              clipRegions:audioBuffer&&Array.isArray(st.clipRegions)?clipRegions(audioBuffer.duration,st.clipRegions):undefined,
              referenceInfo:st.referenceInfo,
              automationLanes:st.automationLanes,
              midiClip:st.midiClip,
              pagedPcmSessionId:st.pagedPcmSessionId ?? null,
              proxyVideoUrl:st.proxyVideoUrl ?? null,
              isFrozen:st.isFrozen,
              linkedCameraSlot:st.linkedCameraSlot ?? null,
              inputRoute:st.inputRoute ?? null,
              audioOnly:st.audioOnly,
              isInstrumentTrack:st.isInstrumentTrack,
              startSec:st.startSec??0,
              mix: {
                ...createDefaultMixSettings(),
                ...st.mix,
              },
            };
          }
        );

        for(const t of restoredTracks) if(t.audioBuffer&&t.clipRegions!==undefined)renderClipAudio(t.audioBuffer,t.clipRegions);
        const restored=migrateBacking(restoredTracks, createInitialTracks(), analyzeReferenceTempo);
        await retireOpenSession();
        setTracks((prev) => {
          prev.forEach((t) => {
            if (t.videoUrl) URL.revokeObjectURL(t.videoUrl);
          });
          return restored;
        });
        committed=true;setTemplate(record.template);
        setAspectRatio(record.aspectRatio);
        setDurationMode(record.durationMode);
        setFixedDurationSec(record.fixedDurationSec);
        const savedMetro = record.metronome as Partial<MetronomeSettings> | undefined;
        setMetronome({
          enabled: savedMetro?.enabled ?? true,
          bpm: savedMetro?.bpm ?? 110,
          timeSignature: savedMetro?.timeSignature ?? '4/4',
          volume: savedMetro?.volume ?? 70,
          countInBars: savedMetro?.countInBars ?? 1,
          countInMode: savedMetro?.countInMode ?? '1_bar',
          countInSound: savedMetro?.countInSound ?? true,
          followReferenceTempo: savedMetro?.followReferenceTempo ?? false,
          clickOffsetMs: Math.max(-500,Math.min(500,Number(savedMetro?.clickOffsetMs)||0)),
          manualPhaseSec: Number.isFinite(savedMetro?.manualPhaseSec)?savedMetro?.manualPhaseSec:0,
        });
        referenceBeatGridRef.current = null;
        const defaultMaster: MasterSettings = { volume:80, reverbRoom:'small_room', compressorEnabled:true };
        setMaster({ ...defaultMaster, ...(record.master ?? {}) });
        setExportVisual({
          ...createDefaultExportVisual(),
          ...(record.exportVisual ?? {}),
        });
        setLoopRange(record.loopRange ?? { enabled: false, startSec: 0, endSec: 0 });
        setMarkers(record.markers??[]);
        setCurrentProjectId(recovery ? null : record.id);
        setCurrentProjectName(record.name);
        setProjectsModalOpen(false);
        const midiInfo=masterGuide(restoredTracks)?.referenceInfo;
        clearInspectedMidi();if(midiInfo?.originalMidi instanceof Blob)void inspectMidi(new File([midiInfo.originalMidi],midiInfo.originalMidiName||"MIDI guardado.mid"));
        setBannerNotice(`Sesión "${record.name}" cargada correctamente.`);
        return true;
      } catch (err) {
        setProjectsStatusMsg(
          err instanceof Error ? err.message : 'Error al abrir la sesión.'
        );
        return false;
      } finally {
        if(!committed)pendingUrls.forEach(u=>URL.revokeObjectURL(u));
        sessionCommands.current.end();setSessionRevision(v=>v+1);setProjectsBusy(false);
      }
    },
    [stopAll,master]
  );

  const handleDeleteProject = useCallback(
    async (id: string) => {
      if (!window.confirm('¿Eliminar esta sesión guardada? Esta acción no se puede deshacer. La sesión abierta no se borrará.')) return;
      setProjectsBusy(true);
      try {
        await deleteProjectFromDb(id);
        if (currentProjectId === id) {
          setCurrentProjectId(null);
        }
        await refreshSavedProjects();
        setProjectsStatusMsg('Sesión eliminada.');
      } catch (err) {
        setProjectsStatusMsg(err instanceof Error ? err.message : 'No se pudo eliminar la sesión.');
      } finally {
        setProjectsBusy(false);
      }
    },
    [currentProjectId, refreshSavedProjects]
  );

  const handleNewEmptyProject = useCallback(async () => {
    if(statusRef.current==='exporting'||statusRef.current==='recording'||statusRef.current==='counting_in'||playPreparingRef.current||preparingRecordingRef.current||deletingTakeRef.current||freezeRenderAbort.current||!sessionCommands.current.begin())return false;
    setProjectsBusy(true);
    try{
    stopAll();await retireOpenSession();clearInspectedMidi();setLastExportFile(null);
    setMaster({volume:80,reverbRoom:'small_room',compressorEnabled:true});
    setTracks((prev) => {
      prev.forEach((t) => {
        if (t.videoUrl) URL.revokeObjectURL(t.videoUrl);
      });
      return createInitialTracks();
    });
    setLoopRange({ enabled: false, startSec: 0, endSec: 0 });
    setCurrentProjectId(null);
    setCurrentProjectName('Nueva Sesión');
    setMetronome(m=>({...m,followReferenceTempo:false,countInMode:'1_bar',countInBars:1,clickOffsetMs:0,manualPhaseSec:0}));
    setMarkers([]);
    setProjectsStatusMsg(null);
    setProjectsModalOpen(false);
    return true;
    }catch(e){setProjectsStatusMsg(e instanceof Error?e.message:String(e));return false;}
    finally{sessionCommands.current.end();setSessionRevision(v=>v+1);setProjectsBusy(false);}
  }, [stopAll,master]);

  const recoverySession=useMemo(()=>({name:currentProjectName,template,aspectRatio,durationMode,fixedDurationSec,metronome,master,exportVisual,loopRange,markers}),[currentProjectName,template,aspectRatio,durationMode,fixedDurationSec,metronome,master,exportVisual,loopRange,markers]);
  // Global Studio Keyboard Shortcuts (ignored inside inputs/selects or while modals are open)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if(e.repeat || e.isComposing) return;
      // Escape in fullscreen must never stop/reset the musical transport.
      if(e.key==='Escape'&&(wasFullPreview.current||performance.now()-fullscreenExitAt.current<450)){if(document.fullscreenElement===stageRef.current&&stageRef.current)void document.exitFullscreen().catch(()=>{});return;}
      if(wasFullPreview.current){if(e.code==='Space'&&!(e.target instanceof HTMLButtonElement||e.target instanceof HTMLInputElement)){e.preventDefault();void handlePlayPause();}return;}
      if(document.querySelector('.u1-modal')||smartBusyRef.current||statusRef.current==='exporting'||hardwareModalOpen||projectsModalOpen)return;
      if(e.altKey&&!e.ctrlKey&&!e.metaKey){const modes=['record','mix','edit','smart','export'] as const;const index=Number(e.key)-1;if(/^[1-5]$/.test(e.key)){e.preventDefault();switchWorkspace(modes[index]);}else if(e.key.toLowerCase()==='f'){e.preventDefault();if(workspace==='edit')setEditMode(v=>v==='audio'?'sync':'audio');else setFocusMode(v=>!v);}return;}
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.getAttribute('role') === 'slider' ||
          (target.tagName === 'BUTTON' && e.code === 'Space') ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        void handlePlayPause();
        return;
      }

      if (e.key === 'Home' || e.key === '0') {
        e.preventDefault();
        handleRewindToStart();
        return;
      }

      const key = e.key.toLowerCase();
      if (key === 'r') {
        e.preventDefault();
        if(referenceOpen||exportModalOpen)switchWorkspace('record');
        void handleRecordToggle();
      } else if (key === 's' || e.key === 'Escape') {
        e.preventDefault();
        if(statusRef.current==='recording'||statusRef.current==='counting_in')void stopRecordingTake();else stopAll();
      } else if (key === 'l') {
        e.preventDefault();
        setLoopEnabled((v) => !v);
      } else if (key === 'c') {
        e.preventDefault();
        updateMetronomeFromControl({enabled:!metronomeRef.current.enabled});
      } else if (key === 'm') {
        e.preventDefault();
        const curr = activeTracksRef.current[armedTrackId];
        if (curr) {
          handleUpdateTrackMix(curr.id, { muted: !curr.mix.muted });
        }
      } else if (key >= '1' && key <= '8') {
        const idx = Number(key) - 1;
        if (idx < template) {
          e.preventDefault();
          handleSelectArm(idx);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    armedTrackId, workspace,
    exportModalOpen,
    handlePlayPause,
    handleRecordToggle,
    handleRewindToStart,
    handleSelectArm,
    handleUpdateTrackMix,
    referenceOpen, hardwareModalOpen,
    projectsModalOpen,
    stopAll,stopRecordingTake,updateMetronomeFromControl,
    template,
  ]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      clearScheduledTimers();
      studioAudioEngine.stopMetronome();
      studioAudioEngine.stopAllTrackBuffers();
      studioAudioEngine.cancelPcmCapture();
    };
  }, [clearScheduledTimers]);

  const audioDiag = studioAudioEngine.readDiagnostics();
  const realAudioLatencyMs =
    audioDiag.baseLatencyMs !== null || audioDiag.outputLatencyMs !== null
      ? (audioDiag.baseLatencyMs ?? 0) + (audioDiag.outputLatencyMs ?? 0)
      : null;

  return (
    <div
      className="jmc-app jmc-workspace-layout atlas-precision-shell flagship-shell canvas-v5"
      data-atlas-version={versionInfo.version}
      data-theme={theme}
      data-workspace={workspace}
      data-sidebar="none"
      data-focus={workspace !== 'edit' && focusMode}
      data-editor-mode={editMode}
      data-image-inspector={imageInspector}
      data-monitor-scope={fullPreview ? 'composition' : workspace==='record'?captureScope:monitorScope}
      data-record-inspector={recordInspector}
      data-transport={status}
    >
      <div className="jmc-global-chrome" inert={smartBusy || status === 'exporting'}>
      {/* Unified 56px Flagship Glass Topbar (Brand + 7 Workspaces + OLED Transport + Right Actions) */}
      <TopTransportBar
        workspace={workspace}
        smartBusy={smartBusy}
        onSwitchWorkspace={switchWorkspace}
        activePanels={activePanels}
        panelPolicy={workspace==='edit'&&editMode==='video' ? {...activeWorkspacePolicy,allowBrowser:false,allowDock:false} : activeWorkspacePolicy}
        canToggleMixer={canDockMixer || workspace==='mix'}
        onTogglePanel={toggleRailPanel}
        onResetLayout={resetActiveWorkspaceLayout}
        onCycleFlagshipTheme={cycleFlagshipTheme}
        activeThemeName={flagshipThemeLabel}
        hardwareLabel={hardware.devices.audioInputs.find((d) => d.deviceId === hardware.settings.audioInputDeviceId)?.label}
        status={status}
        currentTimeSec={currentTimeSec}
        totalDurationSec={totalDurationSec}
        loopEnabled={loopEnabled}
        metronome={metronome}
        rehearsalMode={rehearsalMode}
        rehearsalBeat={rehearsalBeat}
        onRehearsalModeChange={setRehearsalMode}
        metroBeat={metroBeat}
        autoMeter={activeMidiMeter}
        autoSourceLabel={
          rhythmGuide?.referenceInfo?.grid
            ? `${rhythmGuide.referenceInfo.midi ? 'MIDI' : rhythmGuide.referenceInfo.source === 'manual' ? 'Manual' : 'Guía'} · ${rhythmGuide.name}`
            : null
        }
        hasAnyTakes={hasAnyTakes}
        armedTrackName={armedTrack?.name ?? 'Pista 1'}
        captureSourceLabel={recordAudioSource === 'physical' ? 'Entrada física' : recordAudioSource === 'master_vsti' ? 'Máster VSTi' : activeTracks.find(track => `vsti:${track.id}` === recordAudioSource)?.name ?? 'VSTi sin asignar'}
        captureControls={<>
          <label className="canvas-transport-field"><small>Fuente de captura</small><select aria-label="Fuente de captura" data-testid="canvas-capture-source" value={recordAudioSource} disabled={['recording','counting_in','exporting'].includes(status)} onChange={e=>setRecordAudioSource(e.target.value)}>
            <optgroup label="Entrada física"><option value="physical">Entrada física</option></optgroup>
            <optgroup label="Instrumentos VSTi">{activeTracks.filter(t=>Boolean(t.mix.vstiInstrument)).map(t=><option key={t.id} value={`vsti:${t.id}`}>{t.name} · Pre-FX</option>)}</optgroup>
            <optgroup label="Mezcla interna"><option value="master_vsti">Máster VSTi · sin clic</option></optgroup>
          </select></label>
          <label className="canvas-transport-field"><small>Destino</small><select aria-label="Destino de captura" data-testid="canvas-capture-target" value={armedTrackId} disabled={['recording','counting_in','exporting'].includes(status)} onChange={e=>handleSelectArm(Number(e.target.value))}>{cameraTracks.map(t=><option key={t.id} value={t.id}>{t.id+1}. {t.name}</option>)}</select></label>
          <button type="button" className="flagship-btn icon sm" aria-label="Enfoque sin distracciones" aria-pressed={focusMode} onClick={()=>setFocusMode(v=>!v)}><Maximize size={15}/></button>
        </>}
        savedProjectsCount={savedProjects.length}
        toolbarOpen={toolbarOpen}
        mixerOpen={mixerOpen}
        projectName={currentProjectName}
        versionLabel={versionInfo.version}
        onRewindToStart={handleRewindToStart}
        onPlayPause={() => void handlePlayPause()}
        onStop={() => { if (statusRef.current === 'recording' || statusRef.current === 'counting_in') void stopRecordingTake(); else stopAll(); }}
        onRecordToggle={() => { if (referenceOpen || exportModalOpen) switchWorkspace('record'); void handleRecordToggle(); }}
        onToggleLoop={() => setLoopEnabled((v) => !v)}
        onToggleToolbar={() => { if (workspace !== 'record') { switchWorkspace('record'); setToolbarOpen(true); } else setToolbarOpen((v) => !v); }}
        onToggleMixer={toggleMixerView}
        onUpdateMetronome={updateMetronomeFromControl}
        onOpenProjects={() => {
          setProjectsStatusMsg(null);
          void refreshSavedProjects();
          setProjectsModalOpen(true);
        }}
        onOpenHardware={() => setHardwareModalOpen(true)}
        onOpenExport={() => switchWorkspace('export')}
        onSaveProject={() => { if (currentProjectId) void handleSaveProject(currentProjectName,false); else {setProjectsStatusMsg(null);void refreshSavedProjects();setProjectsModalOpen(true);} }}
      />

      {/* Keep RecoveryPanel mounted silently for autosave & beforeunload protection */}
      <div className="atlas-recovery-keeper" aria-hidden="false">
        <RecoveryPanel session={recoverySession} tracks={tracks} status={status} busy={projectsBusy} onRestore={(record) => handleLoadProject(record.id, record)} />
      </div>
      </div>

      <div className="atlas-shell-body" data-testid="atlas-workspace-shell">
      <AtlasBrowserDock
        open={activePanels.browser && !(workspace==='edit'&&editMode==='video')}
        onToggleOpen={() => toggleWorkspacePanel('browser')}
        tracks={activeTracks}
        selectedTrackId={selectedTrackId}
        onSelectTrack={(id) => {
          setSelectedTrackId(id);
        }}
        template={template}
        aspectRatio={aspectRatio}
        onChangeTemplate={setTemplate}
        onChangeAspectRatio={setAspectRatio}
        onCreateInstrumentTrack={() => {
          const nextId = tracks.reduce((m, t) => Math.max(m, t.id), 7) + 1;
          const vstiCount = tracks.filter((t) => t.isInstrumentTrack).length + 1;
          const name = `Instrumento ${vstiCount}`;
          setTracks((prev) => [
            ...prev,
            {
              id: nextId,
              name,
              accentColor: '#AB91E8',
              mirrored: false,
              fitMode: 'cover',
              zoom: 1,
              blob: null,
              videoUrl: null,
              audioBuffer: null,
              durationSec: 4,
              trimStartSec: 0,
              startSec: 0,
              source: 'recorded',
              audioOnly: true,
              isInstrumentTrack: true,
              midiClip: { name, ppq: 480, notes: [], controls: [] },
              mix: { ...createDefaultMixSettings(), monitorMode: 'on', inputMonitorEnabled: true, midiInputDeviceId: 'all', midiInputChannel: 0 },
            },
          ]);
          setSelectedTrackId(nextId);
          setBannerNotice(`Pista instrumental "${name}" creada con monitoreo IN activo.`);
        }}
        onOpenSmartSession={() => switchWorkspace('smart')}
        onOpenProjects={() => {
          setProjectsStatusMsg(null);
          void refreshSavedProjects();
          setProjectsModalOpen(true);
        }}
        onOpenPianoRoll={(tid) => openPianoRoll(tid)}
        onAssignVstToSelected={(pluginPath, classIndex, name, isInstrument) => {
          void handleAssignVstToTrack(selectedTrackId, pluginPath, classIndex, name, isInstrument);
        }}
        onAssignDspToSelected={(dspType) => {
          handleAssignDspToTrack(selectedTrackId, dspType);
        }}
      />
      <div className="atlas-shell-main" data-testid="atlas-shell-main">
      <div className="jmc-workarea" data-testid="atlas-workarea">
      {workspace==='record'&&<div className="canvas-contextbar"><div><small>01 / Captura</small><strong>Lienzo de producción</strong></div><span className="canvas-context-space"/><span className="canvas-context-muted">Toma activa: <b>{armedTrack?.name}</b></span>
        <button type="button" className="flagship-btn sm" data-testid="canvas-toggle-timeline" aria-pressed={recordTimelineOpen} onClick={()=>{if(!recordTimelineOpen){setMixerDock(prev=>({...prev,record:false}));setRackOpenRequest(0);}setRecordTimelineOpen(v=>!v);}}>Línea de tiempo</button>
        <button type="button" className="flagship-btn sm" data-testid="canvas-toggle-mixer" aria-pressed={mixerOpen} onClick={toggleMixerView}>Mezclador</button>
        <button type="button" className="flagship-btn icon sm" aria-label="Enfoque de lienzo" onClick={()=>setFocusMode(v=>!v)}><Maximize size={15}/></button>
      </div>}
      {workspace==='home'&&<section className="atlas-home flagship-home-scroll" aria-labelledby="atlas-home-title">
        <header className="atlas-home-hero flagship-hero-banner">
          <div className="flagship-hero-copy">
            <div className="flex items-center gap-2.5 mb-2">
              <img src="/jmc-icon.png" alt="" width="40" height="40" className="rounded-[10px] shrink-0" />
              <small className="flagship-hero-eyebrow">JMC STUDIO / CANVAS V · {versionInfo.version} · {import.meta.env.VITE_JMC_COMMIT?.slice(0,12) || 'local'}</small>
            </div>
            <h1 id="atlas-home-title">Tu sesión, sin distracciones.</h1>
            <p>Un espacio audiovisual que se adapta a cada etapa de la producción.</p>
            <div className="flagship-hero-cta-row">
              <button type="button" className="flagship-btn cta" onClick={()=>switchWorkspace('record')}>
                <Video size={15} aria-hidden="true" /> Continuar en Grabación
              </button>
              <button type="button" className="flagship-btn" disabled={projectsBusy||status==='recording'||status==='counting_in'||status==='exporting'} onClick={()=>setProjectsModalOpen(true)}>
                Biblioteca de proyectos
              </button>
              <button type="button" className="flagship-btn" onClick={()=>switchWorkspace('smart')}>
                <Sparkles size={15} aria-hidden="true" /> Smart Session
              </button>
            </div>
          </div>
          <div className="flagship-hero-session-card" aria-label="Resumen de sesión activa">
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="flex items-center gap-2 text-xs font-bold text-[var(--text)]">
                <span className="flagship-dot" aria-hidden="true" />
                {currentProjectName}
              </span>
              <span className="mono text-[11px] text-[var(--accent)]">
                {audioDiag.sampleRate ? `${(audioDiag.sampleRate / 1000).toFixed(1)} kHz` : 'Motor listo'}
              </span>
            </div>
            <div className="flagship-hero-metrics">
              <div>
                <span>Tomas A/V</span>
                <strong className="mono">{cameraTracks.filter(t=>t.videoUrl).length}/{cameraTracks.length}</strong>
              </div>
              <div>
                <span>MIDI / Guías</span>
                <strong className="mono">{activeTracks.filter(t=>t.audioOnly || t.isInstrumentTrack).length}</strong>
              </div>
              <div>
                <span>Tempo</span>
                <strong className="mono">{metronome.bpm} BPM</strong>
              </div>
              <div>
                <span>Aspecto</span>
                <strong className="mono">{aspectRatio}</strong>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 mt-3">
              <button type="button" className="flagship-btn sm" onClick={()=>setHardwareModalOpen(true)}>Dispositivos</button>
              <button type="button" className="flagship-btn sm" onClick={()=>openSystemSection('audio')}>System Center</button>
              <button type="button" className="flagship-btn sm" onClick={()=>switchWorkspace('mix')}>Abrir Consola</button>
            </div>
          </div>
        </header>

        <section className="flagship-quick-grid" aria-label="Accesos rápidos de estudio">
          <button type="button" className="flagship-quick-card" style={{ ['--qc' as string]: '#ff4769' }} onClick={()=>switchWorkspace('record')}>
            <span className="flagship-quick-ico"><Video size={19} aria-hidden="true" /></span>
            <h3>Grabación Multicámara</h3>
            <p>Hasta 8 cuadros con armado independiente, audio RAW y monitoreo.</p>
          </button>
          <button type="button" className="flagship-quick-card" style={{ ['--qc' as string]: '#9b7bff' }} onClick={()=>switchWorkspace('smart')}>
            <span className="flagship-quick-ico"><Sparkles size={19} aria-hidden="true" /></span>
            <h3>Smart Session</h3>
            <p>Importa canciones, MIDI nativo multipista o separa stems locales.</p>
          </button>
          <button type="button" className="flagship-quick-card" style={{ ['--qc' as string]: '#2ee6c5' }} onClick={()=>switchWorkspace('mix')}>
            <span className="flagship-quick-ico"><SlidersHorizontal size={19} aria-hidden="true" /></span>
            <h3>SIGNAL Console</h3>
            <p>Mezcla multicanal, insertos VST3/VSTi, Rack DSP horizontal y buses.</p>
          </button>
          <button type="button" className="flagship-quick-card" style={{ ['--qc' as string]: '#4da6ff' }} onClick={()=>switchWorkspace('edit')}>
            <span className="flagship-quick-ico"><AudioLines size={19} aria-hidden="true" /></span>
            <h3>Edición A/V &amp; MIDI</h3>
            <p>Línea de tiempo, Piano Roll MIDI, color por toma y sincronía A/V.</p>
          </button>
        </section>

        <div className="flagship-home-section-head">
          <h2>Sesiones recientes</h2>
          <button type="button" className="flagship-btn sm" disabled={projectsBusy} onClick={()=>setProjectsModalOpen(true)}>
            Gestionar sesiones ({savedProjects.length})
          </button>
        </div>

        {savedProjects.length === 0 ? (
          <div className="flagship-empty-sessions">
            <div>
              <strong>Sin sesiones guardadas todavía</strong>
              <p>Crea tu primera sesión o continúa grabando; el autoguardado protege tu trabajo actual.</p>
            </div>
            <div className="flex items-center gap-2">
              <button type="button" className="flagship-btn cta sm" onClick={()=>switchWorkspace('record')}>Ir a Grabación</button>
              <button type="button" className="flagship-btn sm" disabled={projectsBusy} onClick={()=>setProjectsModalOpen(true)}>Guardar / Abrir</button>
            </div>
          </div>
        ) : (
          <section className="flagship-sessions-grid" aria-label="Proyectos guardados recientes">
            {[...savedProjects].sort((a,b)=>b.updatedAt-a.updatedAt).slice(0,6).map(p=>(
              <article
                key={p.id}
                className="flagship-session-card"
                onClick={()=>{
                  if(['recording','counting_in','exporting'].includes(statusRef.current))return;
                  if(hasAnyTakes&&!window.confirm('¿Abrir otra sesión? Guarda primero los cambios actuales si deseas conservarlos.'))return;
                  void handleLoadProject(p.id).then(ok=>{if(ok)switchWorkspace('record');});
                }}
              >
                <div className="flagship-session-thumb">
                  <span className="flagship-session-badge mono">{p.aspectRatio}</span>
                  <strong className="mono">{p.recordedCount}/{p.template}</strong>
                  <small>tomas A/V</small>
                </div>
                <div className="flagship-session-meta">
                  <h3 title={p.name}>{p.name}</h3>
                  <div className="flex flex-wrap gap-1.5">
                    <span className="flagship-tag-pill mono">{p.bpm} BPM</span>
                    <span className="flagship-tag-pill mono">{new Date(p.updatedAt).toLocaleDateString('es-CO')}</span>
                  </div>
                </div>
              </article>
            ))}
          </section>
        )}
      </section>}

      {workspace==='system'&&(
        <SystemWorkspace
          initialSection={systemSection}
          devices={hardware.devices}
          settings={hardware.settings}
          supportsOutputRouting={hardware.supportsOutputRouting}
          permissionError={hardware.permissionError}
          onUpdateSettings={hardware.updateSettings}
          onRequestPermissions={() => void hardware.startLiveStream()}
          onRefreshDevices={() => void hardware.refreshDevices()}
          theme={theme}
          onChangeTheme={(next) => setTheme(next as typeof theme)}
          startWorkspace={startWorkspace}
          onChangeStartWorkspace={setStartWorkspace}
          sidebarExpanded={sidebarExpanded}
          onChangeSidebarExpanded={setSidebarExpanded}
          onResetAllLayouts={resetAllWorkspaceLayouts}
          engine={studioAudioEngine}
          tracks={tracks}
          status={status}
          metronome={metronome}
          liveStream={hardware.liveStream}
          onOpenHardwareModal={() => setHardwareModalOpen(true)}
          onBackupNow={() => {
            setProjectsStatusMsg(null);
            void refreshSavedProjects();
            setProjectsModalOpen(true);
          }}
        />
      )}

      {referenceOpen && <ReferencePanel guide={guide} rhythmGuide={rhythmGuide} backing={tracks.filter(t=>t.audioOnly)} onAnalyze={analyzeRhythm} onScale={setTempoScale} onClear={clearBacking} free={cameraTracks.filter(t=>!t.blob).length} time={currentTimeSec} bpm={metronome.bpm}
        onImport={addSessionAudio}
        onImportNativeMidi={async (parsed: ParsedNativeMidiFile, selections: NativeMidiTrackSelection[], adoptTempo: boolean) => {
          const palette = ['#c084fc', '#38bdf8', '#34d399', '#fbbf24', '#f472b6', '#a78bfa'];
          const baseNextId = tracks.reduce((m, t) => Math.max(m, t.id), 7) + 1;
          const nowTs = Date.now();
          const additions: TrackState[] = selections.map((sel, idx) => {
            const trId = baseNextId + idx;
            const trackTitle = (sel.customName || sel.parsedTrack.name).trim() || sel.parsedTrack.name;
            const vsti = sel.vstiPlugin
              ? {
                  instanceId: `vsti-${trId}-${nowTs}`,
                  pluginUid: sel.vstiPlugin.uid,
                  pluginName: sel.vstiPlugin.name,
                  pluginPath: sel.vstiPlugin.path,
                  vendor: sel.vstiPlugin.vendor,
                  category: sel.vstiPlugin.category || 'Instrument',
                  isInstrument: true,
                  enabled: true,
                  bypassed: false,
                  latencySamples: 0,
                  parameters: {},
                  midiChannel: sel.parsedTrack.channel + 1,
                }
              : null;
            return {
              id: trId,
              name: trackTitle,
              accentColor: palette[idx % palette.length],
              mirrored: false,
              fitMode: 'cover',
              zoom: 1,
              blob: null,
              videoUrl: null,
              audioBuffer: null,
              durationSec: parsed.durationSec,
              trimStartSec: 0,
              startSec: 0,
              source: 'uploaded',
              audioOnly: true,
              isInstrumentTrack: true,
              midiClip: {
                ...sel.parsedTrack.clip,
                name: trackTitle,
                targetVstiInstanceId: vsti?.instanceId ?? null,
              },
              referenceInfo:
                idx === 0
                  ? {
                      role: 'master',
                      midi: true,
                      source: 'manual',
                      grid: parsed.grid,
                    }
                  : undefined,
              mix: {
                ...createDefaultMixSettings(),
                vstiInstrument: vsti,
                monitorMode: 'off',
                inputMonitorEnabled: false,
                midiInputDeviceId: 'all',
                midiInputChannel: 0, // Omni by default so all internal lanes of this physical track play cleanly
              },
            };
          });
          setTracks((prev) => {
            const existingIds = new Set(prev.map((t) => t.id));
            return [...prev, ...additions.filter((a) => !existingIds.has(a.id))];
          });
          if (adoptTempo && Number.isFinite(parsed.grid.bpm)) {
            const hasMetricMap = (parsed.grid.beatTimesSec?.length ?? 0) >= 2;
            updateMetronomeFromControl({
              bpm: Math.max(40, Math.min(240, Math.round(parsed.grid.bpm * 10) / 10)),
              followReferenceTempo: hasMetricMap,
            });
          }
          for (let i = 0; i < additions.length; i++) {
            const tr = additions[i];
            const classIndex = selections[i]?.vstiPlugin?.index ?? 0;
            fetch('/api/live/midi/route', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-JMC-Studio': '1' },
              body: JSON.stringify({
                trackId: tr.id,
                deviceId: 'all',
                channel: 0,
                vstiPluginPath: tr.mix.vstiInstrument?.pluginPath ?? null,
                vstiClassIndex: classIndex,
                armed: false,
                monitorMode: 'off',
              }),
            })
              .then(() =>
                fetch('/api/live/midi/playback/set', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-JMC-Studio': '1' },
                  body: JSON.stringify({ trackId: tr.id, clip: tr.midiClip, startSec: 0, playing: false }),
                })
              )
              .catch(() => {});
          }
          const msg = `MIDI nativo "${parsed.fileName}" importado: ${additions.length} pista(s) musical(es) (${parsed.activeLaneCount} carriles internos · ${parsed.grid.bpm.toFixed(1)} BPM · PPQ ${parsed.ppq}).`;
          setBannerNotice(msg);
          return msg;
        }}
        onGrid={setGuideGrid} onClose={()=>switchWorkspace('record')} onEdit={()=>switchWorkspace('edit')} onBusy={onSmartBusy} locked={status!=='stopped'&&status!=='paused'}
        onApplyMidiToSession={(notes, mode, name) => {
          setTracks((prev) => {
            const nextId = prev.reduce((m, t) => Math.max(m, t.id), 7) + 1;
            const dur = Math.max(1, ...notes.map((n) => n.startSec + n.durationSec + 0.5));
            return [
              ...prev,
              {
                id: nextId,
                name,
                accentColor: '#c084fc',
                mirrored: false,
                fitMode: 'cover',
                zoom: 1,
                blob: null,
                videoUrl: null,
                audioBuffer: null,
                durationSec: dur,
                trimStartSec: 0,
                startSec: 0,
                source: 'uploaded',
                audioOnly: true,
                isInstrumentTrack: true,
                midiClip: { name, ppq: 480, notes, controls: [], isPercussion: mode === 'drums' },
                mix: createDefaultMixSettings(),
              },
            ];
          });
          setBannerNotice(`Pista MIDI "${name}" añadida al mezclador (${notes.length} notas). Inserta un VSTi en Mezcla → VST3 / VSTi.`);
        }}
        onApplyDenoisedToSession={async (wavBytes, name) => {
          const blob = new Blob([wavBytes], { type: 'audio/wav' });
          const audioBuffer = await studioAudioEngine.decodeAudioBlob(blob);
          if (!audioBuffer) throw new Error('No se pudo decodificar el WAV limpio de Wiener.');
          const url = URL.createObjectURL(blob);
          setTracks((prev) => {
            const nextId = prev.reduce((m, t) => Math.max(m, t.id), 7) + 1;
            return [
              ...prev,
              {
                id: nextId,
                name,
                accentColor: '#34d399',
                mirrored: false,
                fitMode: 'cover',
                zoom: 1,
                blob,
                videoUrl: url,
                audioBuffer,
                durationSec: audioBuffer.duration,
                trimStartSec: 0,
                startSec: 0,
                source: 'uploaded',
                audioOnly: true,
                mix: createDefaultMixSettings(),
              },
            ];
          });
          setBannerNotice(`Pista limpia "${name}" añadida (no destructiva; original intacto para A/B).`);
        }}
        onApplyStructureMarkers={(sections) => {
          setMarkers((prev) => [
            ...prev,
            ...sections.map((s, idx) => ({ id: `smart-${Date.now()}-${idx}`, time: s.startSec, label: s.name })),
          ]);
        }}
      />}

      {(bannerNotice || (workspace==='record' && hardware.permissionError)) && (
        <div
          role="status"
          className="px-4 py-1 bg-[#241315] border-b border-[#EF4444]/40 flex flex-wrap items-center justify-between gap-3 text-xs text-[#FECACA] shrink-0"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-[#EF4444] shrink-0" aria-hidden="true" />
            <span>{(workspace==='record' && hardware.permissionError) || bannerNotice}</span>
          </div>
          <div className="flex items-center gap-2">
            {workspace==='record' && !hardware.liveStream && (
              <button
                type="button"
                onClick={() => void hardware.startLiveStream()}
                className="px-2.5 py-0.5 rounded-sm bg-[#EF4444] hover:bg-[#DC2626] text-white font-bold transition-colors whitespace-nowrap"
              >
                Autorizar cámara y micrófono
              </button>
            )}
            <button
              type="button"
              onClick={() => setBannerNotice(null)}
              aria-label="Cerrar aviso"
              className="p-1 text-[#FCA5A5] hover:text-white"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {workspace==='edit'&&<div className="reset-edit-bar canvas-contextbar"><div><small>02 / Edición</small><strong>Edición audiovisual</strong></div><span className="canvas-context-space"/><div className="reset-view-switch" role="group" aria-label="Modo de edición">{([['audio','Audio'],['sync','A/V'],['video','Video']] as const).map(([id,label])=><button key={id} type="button" aria-pressed={editMode===id} onClick={()=>setEditMode(id)}>{label}</button>)}</div>{editMode!=='video'&&<><button type="button" className="flagship-btn sm" data-testid="canvas-toggle-mixer" aria-pressed={mixerOpen} onClick={toggleMixerView}>Mezclador</button><button type="button" className="flagship-btn sm" onClick={()=>switchWorkspace('piano')}>Piano Roll</button></>}<button type="button" className="flagship-btn icon sm" aria-label="Ampliar monitor" disabled={editMode==='audio'} onClick={()=>void toggleFullPreview()}><Maximize size={15}/></button></div>}
      {/* Main Multitrack Video Stage — Dominates 75%–85% of viewport */}
      <main ref={stageRef} hidden={workspace!=='record'&&(workspace!=='edit'||editMode==='audio')} aria-hidden={workspace!=='record'&&(workspace!=='edit'||editMode==='audio')} data-preview-full={fullPreview} data-preview-controls={previewControls} onPointerMove={()=>{if(fullPreview)revealPreviewControls();}} className="studio-workspace jmc-stage flex-1 min-h-0 flex flex-col items-center px-3 py-2 studio-stage-bg">
        {workspace==='edit'&&<div className="reset-monitor-head"><span>Monitor · {formatTimecode(currentTimeSec)}</span><div className="reset-monitor-scope" role="group" aria-label="Imagen del monitor"><button type="button" aria-pressed={monitorScope==='composition'} onClick={()=>setMonitorScope('composition')}>Composición</button><button type="button" disabled={!visualTrack} aria-pressed={monitorScope==='take'&&!!visualTrack} onClick={()=>setMonitorScope('take')}>Toma seleccionada</button></div><span>{aspectRatio} · {cameraTracks.length} cuadros</span>{editMode==='video'&&<button type="button" className="editor-fullscreen" disabled={['recording','counting_in','exporting'].includes(status)} onClick={()=>void toggleFullPreview()} title="Pantalla completa (Esc para salir)"><Maximize size={14}/> Pantalla completa</button>}</div>}
        {/* Compact Waveform Timeline + Loop A-B + Armed Track Indicator */}
        <TimelineWaveformBar
          peaks={masterWaveformPeaks}
          accent={theme==='atlas'?'#A99AF4':theme==='warm'?'#e6b674':theme==='violet'?'#b6a6f6':theme==='ocean'?'#72c9ff':theme==='forest'?'#7bd389':theme==='rose'?'#f2a7ba':theme==='obsidian'?'#d8dde6':theme==='midnight'?'#7299ff':theme==='copper'?'#f0aa82':theme==='aurora'?'#9be8b3':theme==='neon'?'#dcf776':theme==='slate'?'#b4c7e3':theme==='ruby'?'#ff8fa3':theme==='lavender'?'#dec3ff':theme==='sand'?'#e9d19a':'#78d8cb'}
          currentTimeSec={currentTimeSec}
          totalDurationSec={totalDurationSec}
          hasAnyTakes={hasAnyTakes}
          loopRange={loopRange}
          armedTrackNumber={armedTrackId + 1}
          armedTrackName={armedTrack?.name ?? 'Pista 1'}
          armedTrackColor={armedTrack?.accentColor ?? '#FACC15'}
          hasLiveStream={Boolean(hardware.liveStream)}
          isRequestingStream={hardware.isRequesting}
          disabled={status === 'recording' || status === 'counting_in' || status === 'exporting'}
          onSeek={handleSeek}
          onSetLoopA={handleSetLoopA}
          onSetLoopB={handleSetLoopB}
          onClearLoopRange={handleClearLoopRange}
          onRequestStream={() => void hardware.startLiveStream()}
        />


        {/* Full-Viewport Aspect-Ratio Multitrack Canvas Frame */}
        <div onDoubleClick={()=>{if(workspace==='edit'&&editMode==='video'&&!['recording','counting_in','exporting'].includes(status))void toggleFullPreview();}} className="jmc-stage-frame flex-1 min-h-0 w-full flex items-center justify-center">
          <div
            inert={workspace==='edit'&&fullPreview}
            data-testid="multitrack-stage"
            data-aspect={aspectRatio}
            data-template={template}
            className={`rounded-md bg-[#060709] border border-[#2C313C] p-1.5 shadow-[0_22px_60px_rgba(0,0,0,0.8)] ring-1 ring-jmc-accent/[0.07] ${
              aspectRatio === '16:9'
                ? 'h-full max-w-full aspect-video'
                : 'h-full max-w-full aspect-[9/16]'
            }`}
          >
            <div
              className="w-full h-full grid gap-1.5"
              style={{
                gridTemplateColumns: `repeat(${gridSpec.cols}, minmax(0, 1fr))`,
                gridTemplateRows: `repeat(${gridSpec.rows}, minmax(0, 1fr))`,
              }}
            >
              {cameraTracks.map((track, idx) => (
                <VideoTile
                  key={track.id}
                  track={track}
                  index={idx}
                  isArmed={track.id === armedTrackId}
                  isVisualSelected={track.id===(workspace==='edit'&&editMode==='video' ? visualTrack?.id : selectedTrackId)}
                  onInspectImage={workspace==='edit'&&editMode==='video'&&!fullPreview&&track.videoUrl?selectImageTake:undefined}
                  onSelectTake={workspace==='record' || workspace==='edit'&&editMode==='sync' ? id => {
                    setSelectedTrackId(id);
                  } : undefined}
                  isRecording={status === 'recording'}
                  isCountingIn={status === 'counting_in'}
                  isForceLivePreview={workspace==='record'&&forceLiveTrackId === track.id}
                  isEffectivelyAudible={computeEffectiveAudible(idx, activeTracks)}
                  clipIsVisible={clipVisible(track,currentTimeSec)}
                  recordingElapsedSec={status==='recording'&&track.id===armedTrackId ? currentTimeSec : 0}
                  liveStream={hardware.liveStream}
                  countInState={track.id===armedTrackId?countInState:EMPTY_COUNT_IN}
                  onSelectArm={handleSelectArm}
                  onQuickRecordHere={tileQuickRecord}
                  onPrepareRerecord={tileRerecord}
                  onDeleteTake={handleDeleteTake}
                  onUploadFile={handleUploadFile}
                  onRename={handleRenameTrack}
                  onToggleMirror={handleToggleMirror}
                  onToggleFitMode={handleToggleFitMode}
                  onToggleMute={handleToggleTileMute}
                  onToggleSolo={handleToggleTileSolo}
                  onAdjustSyncOffset={handleAdjustTileSyncOffset}
                  onCycleZoom={handleCycleTrackZoom}
                  onDownloadTake={tileDownload}
                  onVideoElementMount={handleVideoElementMount}
                  previewUrl={useProxyPreview&&track.audioBuffer&&track.videoUrl&&previewProxies[track.id]?.source===track.videoUrl?previewProxies[track.id].url:undefined}
                  proxyAvailable={Boolean(track.videoUrl&&previewProxies[track.id]?.source===track.videoUrl)}
                  proxyBusy={proxyBusy!==null}
                  proxyPreparing={proxyBusy===track.id}
                  proxyEditable={status==='stopped'||status==='paused'}
                  onPrepareProxy={preparePreviewProxy}
                  onToggleProxy={toggleProxyPreview}
                  onPreviewLoaded={handlePreviewLoaded}
                />
              ))}
            </div>
          </div>
        </div>
        {fullPreview&&<div className="editor-fullscreen-controls" onPointerEnter={()=>{window.clearTimeout(previewTimer.current);setPreviewControls(true);}} onPointerLeave={revealPreviewControls}><button type="button" aria-label={status==='playing'?'Pausar':'Reproducir'} onClick={()=>void handlePlayPause()} disabled={!hasAnyTakes}>{status==='playing'?<Pause size={18}/>:<Play size={18}/>}</button><span>{formatTimecode(currentTimeSec)} / {formatTimecode(totalDurationSec)}</span><input aria-label="Posición de reproducción" type="range" min={0} max={Math.max(0,totalDurationSec)} step={.01} value={Math.min(currentTimeSec,totalDurationSec)} onChange={e=>handleSeek(+e.target.value)} disabled={!hasAnyTakes}/><button type="button" onClick={()=>void toggleFullPreview()}><Minimize size={16}/> Salir (Esc)</button></div>}
      </main>
      {/* Collapsible Workspace Controls Toolbar (Grid, Aspect Ratio, Duration, Input VU, Mixer toggle) */}
      {workspace==='record' && toolbarOpen && (
        <StageToolbar
          template={template}
          aspectRatio={aspectRatio}
          durationMode={durationMode}
          fixedDurationSec={fixedDurationSec}
          mixerOpen={mixerOpen}
          inputClipping={inputClipping}
          hasLiveStream={Boolean(hardware.liveStream)}
          onChangeTemplate={setTemplate}
          onChangeAspectRatio={setAspectRatio}
          onChangeDurationMode={setDurationMode}
          onChangeFixedDuration={setFixedDurationSec}
          onToggleMixer={toggleMixerView}
          onCollapseToolbar={() => setToolbarOpen(false)}
          onOpenHardware={() => setHardwareModalOpen(true)}
          onInputClipChange={setInputClipping}
          scope={captureScope}
          onScopeChange={setCaptureScope}
        />
      )}

      {workspace==='edit'&&editMode==='sync'&&!fullPreview&&<PanelGrip kind="preview"/>}
      {workspace==='record'&&recordTimelineOpen&&<PanelGrip kind="mixer" scope="capture-timeline"/>}

      {((workspace==='edit' && editMode!=='video')||(workspace==='record'&&recordTimelineOpen)) && <div className={workspace==='record'?'jmc-editor-workspace canvas-capture-timeline':'jmc-editor-workspace'}><TrackTimeline clipInspector={workspace==='edit'?clipInspectorHost:null} selectedTrackId={selectedTrackId} syncMode={workspace==='record'||editMode==='sync'} onInspect={setSelectedTrackId} onOpenPianoRoll={(tid)=>openPianoRoll(tid)} onBounceMidiToWav={(tid)=>void handleBounceMidiTrackToWav(tid)} frozenIds={frozenIds} freezingId={freezingId} onToggleAudioFreeze={id=>void toggleAudioFreeze(id)} onRemoveTrack={handleDeleteTrackUnified} onOpenRack={openContextRack} onDropPluginOnTrack={handleDropPluginOnTrack} onToggleBrowser={()=>toggleWorkspacePanel('browser')} browserOpen={activePanels.browser} tracks={workspace==='edit'&&editMode==='audio' ? audioEditorTracks(activeTracks) : activeTracks} duration={totalDurationSec} time={currentTimeSec} armed={armedTrackId}
        disabled={status==='recording'||status==='counting_in'||status==='exporting'} onSeek={handleSeek} onSelect={setSelectedTrackId}
        clipLocked={status!=='stopped'&&status!=='paused'} onClips={(id,regions)=>{if(statusRef.current!=='stopped'&&statusRef.current!=='paused')return false;const t=tracks.find(t=>t.id===id);if(!t?.audioBuffer)return false;try{const next=regions===undefined?undefined:clipRegions(originalClipAudio(t.audioBuffer).duration,regions);renderClipAudio(t.audioBuffer,next);setTracks(prev=>prev.map(p=>p.id===id?{...p,clipRegions:next}:p));const el=videoElementsRef.current.get(id);if(el&&t.videoUrl){const p=visualPlan(playbackBaseOffsetRef.current,{...t,clipRegions:next});try{el.currentTime=Math.min(p.mediaTimeSec,Number.isFinite(el.duration)?Math.max(0,el.duration-.03):p.mediaTimeSec);}catch{}}return true;}catch(e){setBannerNotice(e instanceof Error?e.message:'No se pudo aplicar el clip.');return false;}}} onOffset={(id,ms)=>handleUpdateTrackMix(id,{syncOffsetMs:ms})} onUpdateMix={handleUpdateTrackMix} onAlign={async id=>{if(!['stopped','paused'].includes(statusRef.current))return;const t=activeTracksRef.current.find(x=>x.id===id);if(!t?.blob||!t.audioBuffer||t.audioOnly)return;const encoded=await studioAudioEngine.decodeAudioBlob(t.blob);const m=encoded?plausibleAvMatch(matchRecordedAudio(originalClipAudio(t.audioBuffer),encoded),t.trimStartSec||0):null;if(!m){setBannerNotice('No hay coincidencia clara o el desplazamiento difiere demasiado de la estimación. Conservé el ajuste anterior.');return;}if(!['stopped','paused'].includes(statusRef.current))return;setTracks(prev=>prev.map(x=>x.id===id&&x.blob===t.blob?{...x,trimStartSec:m.offsetSec,mix:{...x.mix,videoAdvanceMs:0}}:x));const el=videoElementsRef.current.get(id);if(el){const plan=visualPlan(playbackBaseOffsetRef.current,{...t,trimStartSec:m.offsetSec,mix:{...t.mix,videoAdvanceMs:0}});try{el.currentTime=Math.max(0,Math.min(plan.mediaTimeSec,Number.isFinite(el.duration)?Math.max(0,el.duration-.03):plan.mediaTimeSec));}catch{}}setBannerNotice(`Imagen recalibrada: ${Math.round(m.offsetSec*1000)} ms. Comprueba la sincronía.`);}} mixDisabled={status==='exporting'} markers={markers} onMarkers={setMarkers} loopRange={loopRange} onLoop={setLoopRange}/></div>}

      {/* Bottom Multitrack DAW Mixer Console */}
      {mixerOpen && (<>
        {canDockMixer && <PanelGrip kind="mixer" scope={workspace}/>}
        <div className={canDockMixer ? "canvas-mixer-dock" : "canvas-console"}>
        <MixerPanel
          rackOpenRequest={rackOpenRequest}
          docked={canDockMixer}
          inspectorOpen={workspace==='mix' && activePanels.inspector}
          onCloseInspector={() => toggleWorkspacePanel('inspector')}
          targetScope={rackScope}
          onSelectScope={selectRackScope}
          locked={status==='exporting'||status==='recording'||status==='counting_in'}
          tracks={activeTracks}
          armedTrackId={armedTrackId}
          master={master}
          metronome={metronome}
          onUpdateTrackMix={handleUpdateTrackMix}
          onResetTrackMix={handleResetTrackMix}
          onSelectArm={handleSelectArm}
          onUpdateMaster={(patch) =>
            setMaster((prev) => ({ ...prev, ...patch }))
          }
          onUpdateMetronome={updateMetronomeFromControl}
          onDeleteTrack={handleDeleteTrackUnified}
          onRenameTrack={handleRenameTrack}
          onRecolorTrack={handleRecolorTrack}
          onDuplicateTrack={handleDuplicateTrack}
          onDropPluginOnTrack={handleDropPluginOnTrack}
          onDropVstiOnEmptyArea={handleCreateInstrumentTrackWithVsti}
          onToggleBrowser={() => toggleWorkspacePanel('browser')}
          browserOpen={activePanels.browser}
          onCreateInstrumentTrack={() => {
            setTracks((prev) => {
              const nextId = prev.reduce((m, t) => Math.max(m, t.id), 7) + 1;
              const vstiCount = prev.filter((t) => t.isInstrumentTrack).length + 1;
              const name = `Instrumento ${vstiCount}`;
              return [
                ...prev,
                {
                  id: nextId,
                  name,
                  accentColor: '#c084fc',
                  mirrored: false,
                  fitMode: 'cover',
                  zoom: 1,
                  blob: null,
                  videoUrl: null,
                  audioBuffer: null,
                  durationSec: 4,
                  trimStartSec: 0,
                  startSec: 0,
                  source: 'recorded',
                  audioOnly: true,
                  isInstrumentTrack: true,
                  midiClip: { name, ppq: 480, notes: [], controls: [] },
                  mix: { ...createDefaultMixSettings(), monitorMode: 'on', inputMonitorEnabled: true, midiInputDeviceId: 'all', midiInputChannel: 0 },
                },
              ];
            });
            setBannerNotice('Pista de instrumento VSTi/MIDI creada. Inserta un VSTi desde el navegador de plugins.');
          }}
          onOpenPianoRoll={(trackId) => openPianoRoll(trackId)}
        />
        </div>
      </>)}

      {workspace === 'piano' && (() => {
        const midiTracks = activeTracks.filter(track => track.midiClip || track.isInstrumentTrack);
        const midiTrack = midiTracks.find(track => track.id === pianoRollTrackId)
          ?? midiTracks.find(track => track.id === selectedTrackId) ?? midiTracks[0];
        if (!midiTrack) return <p className="canvas-empty">Añade un instrumento o importa MIDI para editar notas en el Piano Roll.</p>;
        return (
          <section className="canvas-piano-workspace">
          <label>Pista MIDI <select aria-label="Pista del Piano Roll" value={midiTrack.id}
            onChange={event => openPianoRoll(Number(event.target.value))}>
            {midiTracks.map(track => <option value={track.id} key={track.id}>{track.name}</option>)}
          </select></label>
          <MidiPianoRollModal
            key={midiTrack.id}
            track={midiTrack}
            bpm={metronome.bpm}
            showInspector={activePanels.inspector}
            onUpdateClip={(tid, nextClip) => {
              const dur = Math.max(
                midiTrack.durationSec,
                1,
                ...nextClip.notes.map((n) => n.startSec + n.durationSec + 0.5)
              );
              setTracks((prev) =>
                prev.map((t) => (t.id === tid ? { ...t, midiClip: nextClip, durationSec: dur } : t))
              );
              const isPlayingNow = statusRef.current === 'playing';
              fetch('/api/live/midi/playback/set', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-JMC-Studio': '1' },
                body: JSON.stringify({ trackId: tid, clip: nextClip, startSec: currentTimeSec, playing: isPlayingNow }),
              }).catch(() => {});
              if (studioAudioEngine.isNativeUnifiedEngineActive()) {
                const sr = getUnifiedSampleRate();
                const baseStartSec = (midiTrack.startSec ?? 0) + (midiTrack.mix.syncOffsetMs || 0) / 1000;
                const notes = nextClip.notes.map((n) => {
                  const s0 = Math.max(0, Math.round((baseStartSec + n.startSec) * sr));
                  const s1 = Math.max(s0 + 1, Math.round((baseStartSec + n.startSec + Math.max(0.02, n.durationSec)) * sr));
                  return {
                    startSample: s0,
                    endSample: s1,
                    channel: Number.isFinite(n.channel) ? n.channel : nextClip.isPercussion ? 9 : 0,
                    pitch: Math.max(0, Math.min(127, Math.round(n.pitch))),
                    velocity: Math.max(0.008, Math.min(1, (n.velocity ?? 100) / 127)),
                  };
                });
                void unifiedEngineClient.setClipMidi({ trackId: tid, notes }).catch(() => {});
              }
            }}
            onOpenVstiGui={(tid) => {
              const tr = tracks.find((t) => t.id === tid);
              const vsti = tr?.mix.vstiInstrument;
              if (!vsti?.instanceId) return;
              void openVst3NativeGui(vsti.instanceId).catch(() => {});
            }}
            onClose={() => switchWorkspace(previousPianoWorkspace.current)}
          />
          </section>
        );
      })()}

      {/* Local Sessions (IndexedDB) Modal */}
      <ProjectsModal
        open={projectsModalOpen}
        currentProjectId={currentProjectId}
        currentProjectName={currentProjectName}
        projects={savedProjects}
        isBusy={projectsBusy}
        statusMessage={projectsStatusMsg}
        onClose={() => setProjectsModalOpen(false)}
        onSaveProject={(name, asNew) => void handleSaveProject(name, asNew)}
        onLoadProject={(id) => {if(['recording','counting_in','exporting'].includes(statusRef.current))return;if(hasAnyTakes&&!window.confirm('¿Abrir otra sesión? Guarda primero los cambios actuales si deseas conservarlos.'))return;void handleLoadProject(id).then(ok=>{if(ok)switchWorkspace('record');});}}
        onDeleteProject={(id) => void handleDeleteProject(id)}
        onNewEmptyProject={()=>{if(['recording','counting_in','exporting'].includes(statusRef.current))return;if(hasAnyTakes&&!window.confirm('¿Crear una sesión vacía? Guarda la sesión actual antes de continuar si deseas conservar los cambios.'))return;void handleNewEmptyProject().then(ok=>{if(ok)switchWorkspace('record');});}}
      />

      {/* Hardware & Pro Audio Settings Modal */}
      <HardwareModal
        open={hardwareModalOpen}
        devices={hardware.devices}
        settings={hardware.settings}
        supportsOutputRouting={hardware.supportsOutputRouting}
        permissionError={hardware.permissionError}
        hasLiveStream={Boolean(hardware.liveStream)}
        inputClipping={inputClipping}
        recordingActive={status === 'recording' || status === 'counting_in'}
        onBeforeDriverSwitch={stopAll}
        onClose={() => setHardwareModalOpen(false)}
        onUpdateSettings={hardware.updateSettings}
        onRequestPermissions={() => void hardware.startLiveStream()}
        onRefreshDevices={() => void hardware.refreshDevices()}
        onInputClipChange={setInputClipping}
        onRunLatencyCalibration={() => studioAudioEngine.runLatencyCalibrationTest()}
      />

      {/* Export Composite Video & Individual Takes Modal */}
      <ExportModal
        open={exportModalOpen}
        template={template}
        aspectRatio={aspectRatio}
        activeTracks={activeTracks}
        totalDurationSec={totalDurationSec}
        exportVisual={exportVisual}
        isExporting={status === 'exporting'}
        exportProgress={exportProgress}
        timing={exportTiming}
        mixWavReady={Boolean(exportMixWav)}
        onDownloadMixWav={()=>{if(exportMixWav)triggerBlobDownload(exportMixWav,sanitizeFilename(currentProjectName)+'_mezcla_exacta_video.wav');}}
        exportError={exportError}
        exportNotice={exportNotice}
        lastExportReady={Boolean(lastExportFile)}
        onClose={() => {setLastExportFile(null);switchWorkspace('record');}}
        onUpdateVisual={(patch) =>
          setExportVisual((prev) => ({ ...prev, ...patch }))
        }
        onWav={scope=>void handleStartExport('wav',scope)}
        onStartExport={(cfg) => void handleStartExport(cfg)}
        onCancelExport={handleCancelExport}
        onDownloadLastExport={() => {
          if (lastExportFile) {
            triggerBlobDownload(lastExportFile.blob, lastExportFile.filename);
          }
        }}
        onDownloadIndividualTrack={handleDownloadIndividualTrack}
        onDownloadAllIndividual={handleDownloadAllIndividual}
      />
      </div>
      <AtlasBottomDock
        open={activePanels.dock && canToggleToolDock}
        allowQuickMixer={!mixerOpen}
        activeTab={mixerOpen && atlasDockTab==='mixer_quick' ? 'trace' : atlasDockTab}
        onToggleOpen={() => toggleWorkspacePanel('dock')}
        onSelectTab={setAtlasDockTab}
        tracks={activeTracks}
        selectedTrack={activeTracks.find((t) => t.id === selectedTrackId) ?? activeTracks[0]}
        onOpenPianoRoll={(tid) => openPianoRoll(tid)}
        onOpenFullMixer={() => switchWorkspace('mix')}
        onCreateInstrumentTrack={() => {
          const nextId = tracks.reduce((m, t) => Math.max(m, t.id), 7) + 1;
          const vstiCount = tracks.filter((t) => t.isInstrumentTrack).length + 1;
          const name = `Instrumento ${vstiCount}`;
          setTracks((prev) => [
            ...prev,
            {
              id: nextId,
              name,
              accentColor: '#c084fc',
              mirrored: false,
              fitMode: 'cover',
              zoom: 1,
              blob: null,
              videoUrl: null,
              audioBuffer: null,
              durationSec: 4,
              trimStartSec: 0,
              startSec: 0,
              source: 'recorded',
              audioOnly: true,
              isInstrumentTrack: true,
              midiClip: { name, ppq: 480, notes: [], controls: [] },
              mix: { ...createDefaultMixSettings(), monitorMode: 'on', inputMonitorEnabled: true, midiInputDeviceId: 'all', midiInputChannel: 0 },
            },
          ]);
          setSelectedTrackId(nextId);
        }}
      />
      </div>
      {workspace==='record'&&recordInspector&&<aside className="canvas-inspector jmc-camera-actions" aria-label="Inspector de toma"><PanelGrip kind="inspector"/><h2>Toma y entrada</h2><label>Cámara <select aria-label="Cámara seleccionada" value={cameraTracks.some(t=>t.id===selectedTrackId)?selectedTrackId:''} disabled={status==='recording'||status==='counting_in'||status==='exporting'} onChange={e=>setSelectedTrackId(Number(e.target.value))}><option value="" disabled>Seleccionar</option>{cameraTracks.map(t=><option key={t.id} value={t.id}>{t.id+1} · {t.name}</option>)}</select></label><label title="Elige entrada física o salida digital interna de un instrumento VSTi (sin loopback ni clic)">Fuente de audio <select aria-label="Fuente de audio de esta toma" data-testid="record-audio-source-select" value={recordAudioSource} disabled={status==='recording'||status==='counting_in'||status==='exporting'} onChange={e=>setRecordAudioSource(e.target.value)}><optgroup label="Entradas físicas (Micrófono / Interfaz)"><option value="physical">Entrada física seleccionada</option></optgroup><optgroup label="Instrumentos VSTi / Pistas internas (Digital · Sin clic)">{activeTracks.filter(t=>Boolean(t.mix.vstiInstrument)).map(t=><option key={t.id} value={`vsti:${t.id}`}>🎹 {t.name} · {t.mix.vstiInstrument?.pluginName} (Pre-FX)</option>)}{activeTracks.filter(t=>Boolean(t.mix.vstiInstrument)).length===0&&<option value="__none_vsti" disabled>Ningún VSTi cargado todavía</option>}</optgroup><optgroup label="Buses / Mezcla digital interna"><option value="master_vsti">Mezcla Master VSTi (Digital · Sin clic)</option></optgroup></select></label>{recordAudioSource==='physical'&&cameraTracks.some(t=>t.id===selectedTrackId)&&<InputRoute key={selectedTrackId} id={selectedTrackId} stream={hardware.liveStream} device={hardware.settings.audioInputDeviceId} devices={hardware.devices.audioInputs} onActivate={async (input:string,id:number)=>{const current=hardware.liveStream;const stream=streamMatches(current,input)?current:await hardware.startLiveStream({...hardware.settings,audioInputDeviceId:input});if(!stream)throw Error('No se pudo activar la entrada seleccionada.');studioAudioEngine.setInputRoute(captureRoute(id,stream,input),hardware.settings.channelMode);}} locked={status==='recording'||status==='counting_in'||status==='exporting'}/>}{recordAudioSource!=='physical'&&<span data-testid="record-internal-source-badge" className="px-2 py-0.5 rounded bg-purple-600/25 border border-purple-400/40 text-purple-200 text-[11px] font-mono">Captura digital VSTi activa (sin loopback · sin clic)</span>}{cameraTracks.filter(t=>t.id===selectedTrackId).map(t=><div key={t.id} className="jmc-camera-tools"><button disabled={status==='recording'||status==='counting_in'||status==='exporting'} onClick={()=>void handleQuickRecordHere(t.id)}>{t.blob?'Regrabar':'Grabar'}</button><button disabled={!t.blob||status!=='stopped'&&status!=='paused'} onClick={()=>{if(window.confirm('¿Eliminar solo esta toma?'))handleDeleteTake(t.id);}}>Eliminar</button><button aria-pressed={t.mix.muted} onClick={()=>handleToggleTileMute(t.id)}>Mute</button><button aria-pressed={t.mix.solo} onClick={()=>handleToggleTileSolo(t.id)}>Solo</button><button type="button" disabled={status==='recording'||status==='counting_in'||status==='exporting'} aria-pressed={armedTrackId===t.id} onClick={()=>handleSelectArm(t.id)}>Armar</button></div>)}<label>Preconteo de grabación <select aria-label="Preconteo de grabación de toma" disabled={status==='recording'||status==='counting_in'} value={metronome.countInMode} onChange={e=>updateMetronomeFromControl({countInMode:e.target.value as CountInMode,countInBars:e.target.value==='2_bars'?2:1})}><option value="off">Sin conteo</option><option value="countdown_321">3-2-1</option><option value="1_bar">1 compás</option><option value="2_bars">2 compases</option></select></label></aside>}
      {workspace==='edit'&&editMode==='audio'&&activePanels.inspector&&<aside className="canvas-inspector" aria-label="Inspector de clip"><PanelGrip kind="inspector"/><h2>Clip de audio</h2><div ref={setClipInspectorHost}/></aside>}
      {workspace==='edit'&&editMode==='sync'&&activePanels.inspector&&!fullPreview&&<aside className="canvas-inspector canvas-sync-inspector" data-testid="sync-summary-panel" aria-label="Inspector audiovisual"><PanelGrip kind="inspector"/><h2>Clip y sincronía</h2><div ref={setClipInspectorHost}/>
          <div className="flagship-sync-block">
            <small>POSICIÓN CONJUNTA A/V · {syncTrack?.name??'Selecciona una toma'}</small>
            <strong className="mono">{syncTrack?`${syncTrack.mix.syncOffsetMs>0?'+':''}${syncTrack.mix.syncOffsetMs} ms`:'—'}</strong>
            {syncTrack && (
              <div className="flex items-center gap-1 mt-1">
                {[-50, -1, 0, 1, 50].map((d) => (
                  <button
                    key={d}
                    type="button"
                    className="flagship-btn sm mono"
                    disabled={status==='recording'||status==='counting_in'||status==='exporting'}
                    onClick={() => handleUpdateTrackMix(syncTrack.id, { syncOffsetMs: d === 0 ? 0 : Math.max(-500, Math.min(500, syncTrack.mix.syncOffsetMs + d)) })}
                  >
                    {d === 0 ? '0' : d > 0 ? `+${d}` : d}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="flagship-sync-block">
            <small>ADELANTO EXCLUSIVO DE IMAGEN (NO MUEVE AUDIO)</small>
            <strong className="mono">{syncTrack?`${(syncTrack.mix.videoAdvanceMs??0)>0?'+':''}${syncTrack.mix.videoAdvanceMs??0} ms`:'—'}</strong>
            {syncTrack && (
              <div className="flex items-center gap-1 mt-1">
                {[-50, -1, 0, 1, 50].map((d) => (
                  <button
                    key={d}
                    type="button"
                    className="flagship-btn sm mono"
                    disabled={!syncTrack.blob||status==='recording'||status==='counting_in'||status==='exporting'}
                    onClick={() => handleUpdateTrackMix(syncTrack.id, { videoAdvanceMs: d === 0 ? 0 : Math.max(-1000, Math.min(1000, (syncTrack.mix.videoAdvanceMs??0) + d)) })}
                  >
                    {d === 0 ? '0' : d > 0 ? `+${d}` : d}
                  </button>
                ))}
              </div>
            )}
          </div>
          <span className="text-[11px] text-[var(--muted)]">{syncTrack?'Ajusta A/V conjunto o solo imagen en ms con precisión sobre la pista activa.':'Graba o importa una toma para ajustar la sincronización.'}</span>
        </aside>}
      {workspace==='edit'&&editMode==='video'&&imageInspector&&(()=>{const selected=visualTrack;return <aside className="canvas-inspector" aria-label="Inspector de imagen"><PanelGrip kind="inspector"/><h2>Imagen</h2><div className="comfort-image-target"><label>Toma <select aria-label="Toma para efectos visuales" value={selected?.id??''} onChange={e=>selectImageTake(Number(e.target.value))}><option value="" disabled>Selecciona una toma</option>{cameraTracks.filter(t=>t.videoUrl).map(t=><option key={t.id} value={t.id}>{t.id+1} · {t.name}</option>)}</select></label>{selected&&<button type="button" disabled={status!=='stopped'&&status!=='paused'} onClick={()=>handleSeek(Math.max(0,(selected.startSec??0)+selected.mix.syncOffsetMs/1000+(selected.clipRegions?.[0]?regionStart(selected.clipRegions[0]):0)+.02))} title="Buscar el primer fotograma visible de la toma">Ver inicio</button>}</div><VisualInspector track={selected} locked={status==='recording'||status==='counting_in'||status==='exporting'} onChange={(id,visualFx)=>setTracks(prev=>prev.map(t=>t.id===id&&!t.audioOnly?{...t,visualFx}:t))}/></aside>;})()}
      </div>

      {/* 28px Bottom Desktop Status Bar (Section 3 & 11) */}
      <AtlasStatusBar
        projectName={currentProjectName}
        recordedTakes={cameraTracks.filter((t) => t.videoUrl).length}
        totalCameraSlots={cameraTracks.length}
        guideCount={activeTracks.filter((t) => t.audioOnly).length}
        transportStatus={status}
        latencyCompMs={hardware.settings.recordingLatencyCompMs}
        audioLatencyMs={realAudioLatencyMs}
        audioBaseLatencyMs={audioDiag.baseLatencyMs}
        audioOutputLatencyMs={audioDiag.outputLatencyMs}
        audioLatencySource={audioDiag.outputLatencyMs !== null ? 'AudioContext base+salida' : 'AudioContext base'}
        sampleRateHz={audioDiag.sampleRate}
        dockOpen={activePanels.dock && canToggleToolDock}
        canToggleDock={canToggleToolDock}
        onToggleDock={() => {
          if (!activePanels.dock) setAtlasDockTab('trace');
          toggleWorkspacePanel('dock');
        }}
        onOpenStorage={() => openSystemSection('storage')}
        onBackupNow={() => {
          setProjectsStatusMsg(null);
          void refreshSavedProjects();
          setProjectsModalOpen(true);
        }}
        recoveryText="Autoguardado"
      />
    </div>
  );
}
