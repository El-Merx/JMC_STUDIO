import {loadHardware,rememberStreamDevice,probeInputChannels} from "../utils/desktopU1.mjs";
import { useCallback, useEffect, useRef, useState } from 'react';
import { studioAudioEngine } from '../audio/StudioAudioEngine';
import type { DeviceLists, HardwareSettings } from '../types/studio';

const INITIAL_HARDWARE: HardwareSettings = {
  videoDeviceId: '',
  audioInputDeviceId: '',
  audioOutputDeviceId: '',
  channelMode: 'mono_left',
  musicMode: true,
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  recordingLatencyCompMs: 65,
};

function mapMediaErrorToSpanish(err: unknown): string {
  const name = err instanceof DOMException ? err.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return 'Permiso denegado. Autoriza el acceso a tu cámara y micrófono en los permisos de cámara y micrófono de Windows o del navegador y presiona "Autorizar cámara y micrófono".';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'No se encontró una cámara o micrófono conectado. Conecta tu interfaz/webcam o sube videos locales directamente en cada cuadro.';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'La cámara o interfaz de audio está ocupada por otra aplicación. Cierra el otro programa y reintenta.';
    case 'OverconstrainedError':
      return 'El dispositivo seleccionado no admite los parámetros solicitados. Selecciona otro dispositivo en el panel.';
    default:
      return 'No se pudo acceder a la cámara o micrófono. Verifica los permisos del navegador y tu conexión de hardware.';
  }
}

export function useMediaHardware() {
  const [settings, setSettings] = useState<HardwareSettings>(()=>loadHardware(INITIAL_HARDWARE) as HardwareSettings);
  const [devices, setDevices] = useState<DeviceLists>({
    cameras: [],
    audioInputs: [],
    audioOutputs: [],
  });
  const [liveStream, setLiveStream] = useState<MediaStream | null>(null);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [isRequesting, setIsRequesting] = useState(false);

  const streamRef = useRef<MediaStream | null>(null);
  const generation=useRef(0);
  const appliedSettings=useRef<HardwareSettings|null>(null);
  const settingsRef = useRef<HardwareSettings>(settings);
  settingsRef.current = settings;

  const stopCurrentStream = useCallback(() => {
    generation.current++;setIsRequesting(false);
    if (streamRef.current) {
      for (const t of streamRef.current.getTracks()) {
        t.stop();
      }
      streamRef.current = null;
      appliedSettings.current=null;
    }
    setLiveStream(null);
    studioAudioEngine.attachInputStream(null, settingsRef.current.channelMode);
  }, []);

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      setDevices({
        cameras: list.filter((d) => d.kind === 'videoinput'),
        audioInputs: list.filter((d) => d.kind === 'audioinput'),
        audioOutputs: list.filter((d) => d.kind === 'audiooutput'),
      });
    } catch {
      // Enumeration blocked until permission granted
    }
  }, []);

  const adoptVideoStream = useCallback((stream: MediaStream | null) => {
    if (!stream) return;
    const vTrack = stream.getVideoTracks().find((t) => t.readyState === 'live');
    if (!vTrack) return;
    if (streamRef.current === stream) return;
    streamRef.current = stream;
    setLiveStream(stream);
    setPermissionError(null);
    vTrack.onended = () => {
      if (streamRef.current === stream) {
        streamRef.current = null;
        setLiveStream(null);
        setPermissionError('La cámara se desconectó. Reconéctala o selecciona otra cámara en Dispositivos.');
      }
    };
  }, []);

  const startLiveStream = useCallback(
    async (
      overrideSettings?: HardwareSettings,
      options?: { videoOnly?: boolean }
    ): Promise<MediaStream | null> => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setPermissionError(
          'Tu navegador no admite captura de cámara y audio (getUserMedia). Usa un navegador moderno en HTTPS o localhost.'
        );
        return null;
      }

      const cfg = overrideSettings ?? settingsRef.current;
      const nativeOwnsAudio =
        Boolean(options?.videoOnly) ||
        studioAudioEngine.isNativeUnifiedEngineActive() ||
        Boolean(cfg.audioDriverBackend && cfg.audioDriverBackend !== 'webaudio');

      setIsRequesting(true);
      setPermissionError(null);
      const previous = streamRef.current;
      const existingVideo = previous?.getVideoTracks().find((t) => t.readyState === 'live');
      const keepVideo = Boolean(existingVideo) && appliedSettings.current?.videoDeviceId === cfg.videoDeviceId;

      // In ASIO/WASAPI mode, if we already have the requested live camera track, reuse it immediately!
      if (nativeOwnsAudio && keepVideo && existingVideo && previous) {
        setIsRequesting(false);
        return previous;
      }

      if (!keepVideo) stopCurrentStream();
      const request = ++generation.current;
      setIsRequesting(true);
      const stale = (stream: MediaStream) => {
        if (request === generation.current) return false;
        stream.getTracks().forEach((t) => t.stop());
        return true;
      };

      const videoConstraints: MediaTrackConstraints = {
        deviceId: cfg.videoDeviceId ? { exact: cfg.videoDeviceId } : undefined,
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      };

      let pending: MediaStream | null = null;
      try {
        // ATLAS 4.1.2 P1: When ASIO/WASAPI native engine owns the audio device, NEVER open browser audio!
        if (nativeOwnsAudio) {
          const acquired = (pending = await navigator.mediaDevices.getUserMedia({
            video: videoConstraints,
            audio: false,
          }));
          if (stale(acquired)) return null;
          const vTrack = acquired.getVideoTracks()[0];
          if (vTrack) {
            vTrack.onended = () => {
              if (streamRef.current === acquired) {
                streamRef.current = null;
                setLiveStream(null);
                setPermissionError('La cámara se desconectó. Reconéctala o selecciona otra cámara en Dispositivos.');
              }
            };
          }
          streamRef.current = acquired;
          appliedSettings.current = { ...cfg };
          pending = null;
          setLiveStream(acquired);
          await refreshDevices();
          if (request !== generation.current) return null;
          setIsRequesting(false);
          return acquired;
        }

        const precision = studioAudioEngine.getAudioPrecision();
        const audioConstraints: MediaTrackConstraints = {
          deviceId: cfg.audioInputDeviceId ? { exact: cfg.audioInputDeviceId } : undefined,
          echoCancellation: cfg.musicMode ? false : cfg.echoCancellation,
          noiseSuppression: cfg.musicMode ? false : cfg.noiseSuppression,
          autoGainControl: cfg.musicMode ? false : cfg.autoGainControl,
          channelCount: { ideal: precision.channels, ...(precision.channels === 2 ? { max: 2 } : {}) },
          sampleRate: { ideal: precision.rate || studioAudioEngine.ensureContext().sampleRate },
        };

        const acquired = (pending = await navigator.mediaDevices.getUserMedia({
          video: keepVideo ? false : videoConstraints,
          audio: audioConstraints,
        }));
        if (stale(acquired)) return null;
        const stream =
          keepVideo && existingVideo ? new MediaStream([existingVideo, ...acquired.getAudioTracks()]) : acquired;
        rememberStreamDevice(stream, cfg.audioInputDeviceId);
        await probeInputChannels(stream, studioAudioEngine.ensureContext());
        if (stale(acquired)) return null;
        if (keepVideo && existingVideo?.readyState !== 'live')
          throw Error('La cámara se desconectó durante el cambio de entrada.');
        studioAudioEngine.attachInputStream(stream, cfg.channelMode);
        if (keepVideo) previous?.getAudioTracks().forEach((t) => t.stop());
        const vTrack = stream.getVideoTracks()[0];
        if (vTrack) {
          vTrack.onended = () => {
            if (streamRef.current === stream) {
              setPermissionError('La cámara se desconectó. Reconéctala o selecciona otra cámara en Dispositivos.');
            }
          };
        }
        streamRef.current = stream;
        appliedSettings.current = { ...cfg };
        pending = null;
        setLiveStream(stream);
        if (cfg.audioOutputDeviceId && !(await studioAudioEngine.setAudioOutputDevice(cfg.audioOutputDeviceId)))
          setPermissionError('La salida guardada no está disponible; revisa Dispositivos.');
        await refreshDevices();
        if (request !== generation.current) return null;
        setIsRequesting(false);
        return stream;
      } catch (err) {
        pending?.getTracks().forEach((t) => t.stop());
        pending = null;
        if (request !== generation.current) return null;
        // Fallback if specific deviceId rejected ideal constraints or was disconnected
        if (!keepVideo && err instanceof DOMException && err.name === 'OverconstrainedError') {
          try {
            const fallbackStream = (pending = await navigator.mediaDevices.getUserMedia({
              video: cfg.videoDeviceId ? { deviceId: { ideal: cfg.videoDeviceId } } : true,
              audio: nativeOwnsAudio
                ? false
                : {
                    ...(cfg.audioInputDeviceId ? { deviceId: { ideal: cfg.audioInputDeviceId } } : {}),
                    echoCancellation: cfg.musicMode ? false : cfg.echoCancellation,
                    noiseSuppression: cfg.musicMode ? false : cfg.noiseSuppression,
                    autoGainControl: cfg.musicMode ? false : cfg.autoGainControl,
                  },
            }));
            if (stale(fallbackStream)) return null;
            if (!nativeOwnsAudio) {
              rememberStreamDevice(fallbackStream, '');
              await probeInputChannels(fallbackStream, studioAudioEngine.ensureContext());
              if (stale(fallbackStream)) return null;
              studioAudioEngine.attachInputStream(fallbackStream, cfg.channelMode);
              if (cfg.audioOutputDeviceId && !(await studioAudioEngine.setAudioOutputDevice(cfg.audioOutputDeviceId)))
                setPermissionError('La salida guardada no está disponible; revisa Dispositivos.');
            }
            streamRef.current = fallbackStream;
            appliedSettings.current = { ...cfg };
            pending = null;
            setLiveStream(fallbackStream);
            await refreshDevices();
            if (request !== generation.current) return null;
            setIsRequesting(false);
            return fallbackStream;
          } catch (fallbackErr) {
            pending?.getTracks().forEach((t) => t.stop());
            pending = null;
            if (request === generation.current) setPermissionError(mapMediaErrorToSpanish(fallbackErr));
          }
        } else {
          setPermissionError(mapMediaErrorToSpanish(err));
        }
        if (request === generation.current) setIsRequesting(false);
        return null;
      }
    },
    [refreshDevices, stopCurrentStream]
  );

  // Enumerate devices on mount and listen for hot-plugging USB audio interfaces / webcams
  useEffect(() => {
    void refreshDevices();
    const handler = () => void refreshDevices();
    navigator.mediaDevices?.addEventListener?.('devicechange', handler);
    return () => {
      navigator.mediaDevices?.removeEventListener?.('devicechange', handler);
      stopCurrentStream();
    };
  }, [refreshDevices, stopCurrentStream]);

  const updateSettings = useCallback(
    (patch: Partial<HardwareSettings>) => {
      const next={...settingsRef.current,...patch};
      const previous=settingsRef.current;settingsRef.current=next;setSettings(next);
      if(next.channelMode!==previous.channelMode)studioAudioEngine.setInputChannelMode(next.channelMode);
      if(next.audioOutputDeviceId!==previous.audioOutputDeviceId)void studioAudioEngine.setAudioOutputDevice(next.audioOutputDeviceId);
      const keys: (keyof HardwareSettings)[]=['videoDeviceId','audioInputDeviceId','musicMode','echoCancellation','noiseSuppression','autoGainControl'];
      if(keys.some(k=>next[k]!==previous[k])&&(streamRef.current||isRequesting))void startLiveStream(next);

    },
    [startLiveStream,isRequesting]
  );

  return {
    settings,
    devices,
    liveStream,
    permissionError,
    isRequesting,
    supportsOutputRouting: studioAudioEngine.supportsSetSinkId(),
    startLiveStream,
    adoptVideoStream,
    stopCurrentStream,
    refreshDevices,
    updateSettings,
  };
}
