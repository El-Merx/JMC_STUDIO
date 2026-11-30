import type {
  AspectRatio,
  ExportFps,
  ExportAspectRatio,
  ExportQualityPreset,
  ExportResolution,
  GridTemplate,
} from '../types/studio';

export interface TileRect {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export interface GridSpec {
  cols: number;
  rows: number;
  label: string;
}

/**
 * Returns column/row topology for each template and aspect ratio.
 * Keeps tiles visually balanced in both 16:9 landscape and 9:16 vertical formats.
 */
export function getGridSpec(template: GridTemplate, aspectRatio: AspectRatio): GridSpec {
  if (aspectRatio === '16:9') {
    switch (template) {
      case 1:
        return { cols: 1, rows: 1, label: '1 cuadro' };
      case 2:
        return { cols: 2, rows: 1, label: '2 cuadros' };
      case 3:
        return { cols: 3, rows: 1, label: '3 cuadros' };
      case 4:
        return { cols: 2, rows: 2, label: '4 (2×2)' };
      case 5:
        return { cols: 3, rows: 2, label: '5 (3+2)' };
      case 6:
        return { cols: 3, rows: 2, label: '6 (3×2)' };
      case 8:
        return { cols: 4, rows: 2, label: '8 (4×2)' };
    }
  }

  // Vertical 9:16 layouts adapt column/row orientation so frames stay generous
  switch (template) {
    case 1:
      return { cols: 1, rows: 1, label: '1 cuadro' };
    case 2:
      return { cols: 1, rows: 2, label: '2 cuadros' };
    case 3:
      return { cols: 1, rows: 3, label: '3 cuadros' };
    case 4:
      return { cols: 2, rows: 2, label: '4 (2×2)' };
    case 5:
      return { cols: 2, rows: 3, label: '5 (2+2+1)' };
    case 6:
      return { cols: 2, rows: 3, label: '6 (2×3)' };
    case 8:
      return { cols: 2, rows: 4, label: '8 (2×4)' };
  }
}

/**
 * Pure pixel layout generator used by the canvas export compositor so
 * exported video frames match the on-screen multitrack grid exactly.
 * Optional `insetY` reserves clean top & bottom strips (e.g., for 2-Tone Ska rails).
 */
export function getGridRects(
  template: GridTemplate,
  aspectRatio: AspectRatio,
  canvasWidth: number,
  canvasHeight: number,
  gap: number = 6,
  insetY: number = 0
): TileRect[] {
  const { cols, rows } = getGridSpec(template, aspectRatio);
  const safeGap = Math.max(0, gap);
  const usableHeight = Math.max(40, canvasHeight - insetY * 2);
  const totalGapX = safeGap * (cols + 1);
  const totalGapY = safeGap * (rows + 1);
  const tileW = (canvasWidth - totalGapX) / cols;
  const tileH = (usableHeight - totalGapY) / rows;

  const rects: TileRect[] = [];
  for (let i = 0; i < template; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    rects.push({
      index: i,
      x: Math.round(safeGap + col * (tileW + safeGap)),
      y: Math.round(insetY + safeGap + row * (tileH + safeGap)),
      width: Math.round(tileW),
      height: Math.round(tileH),
    });
  }
  return rects;
}

/**
 * Computes CSS object-cover equivalent source crop coordinates for CanvasRenderingContext2D.drawImage,
 * with centered digital zoom support (`zoom >= 1.0`).
 */
export function computeCoverCrop(
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
  zoom: number = 1
): CropRect {
  if (sourceWidth <= 0 || sourceHeight <= 0 || targetWidth <= 0 || targetHeight <= 0) {
    return { sx: 0, sy: 0, sw: Math.max(1, sourceWidth), sh: Math.max(1, sourceHeight) };
  }

  const safeZoom = Math.min(3, Math.max(1, Number.isFinite(zoom) ? zoom : 1));
  const sourceAspect = sourceWidth / sourceHeight;
  const targetAspect = targetWidth / targetHeight;

  let baseSx = 0;
  let baseSy = 0;
  let baseSw = sourceWidth;
  let baseSh = sourceHeight;

  if (sourceAspect > targetAspect) {
    baseSw = sourceHeight * targetAspect;
    baseSx = (sourceWidth - baseSw) / 2;
  } else {
    baseSh = sourceWidth / targetAspect;
    baseSy = (sourceHeight - baseSh) / 2;
  }

  if (safeZoom <= 1.0001) {
    return { sx: baseSx, sy: baseSy, sw: baseSw, sh: baseSh };
  }

  const zoomedSw = baseSw / safeZoom;
  const zoomedSh = baseSh / safeZoom;
  return {
    sx: baseSx + (baseSw - zoomedSw) / 2,
    sy: baseSy + (baseSh - zoomedSh) / 2,
    sw: zoomedSw,
    sh: zoomedSh,
  };
}

export function getExportDimensions(
  aspectRatio: ExportAspectRatio,
  resolution: ExportResolution = '720p'
): { width: number; height: number } {
  const landscape: Record<ExportResolution, { width: number; height: number }> = {
    '480p': { width: 854, height: 480 },
    '720p': { width: 1280, height: 720 },
    '1080p': { width: 1920, height: 1080 },
    '1440p': { width: 2560, height: 1440 },
    '4k': { width: 3840, height: 2160 },
  };
  const dims = landscape[resolution];
  if (aspectRatio === '1:1') return {width:dims.height,height:dims.height};
  return aspectRatio === '16:9'
    ? dims
    : { width: dims.height, height: dims.width };
}

export interface ExportBitrates {
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
  videoMbpsLabel: string;
  audioKbpsLabel: string;
}

export function computeExportBitrates(
  resolution: ExportResolution,
  quality: ExportQualityPreset,
  fps: ExportFps
): ExportBitrates {
  const baseVideoBps: Record<ExportResolution, number> = {
    '480p': 2_000_000,
    '720p': 4_500_000,
    '1080p': 8_000_000,
    '1440p': 14_000_000,
    '4k': 28_000_000,
  };

  const qualityMultiplier: Record<ExportQualityPreset, number> = {
    low: 0.5,
    standard: 1.0,
    high: 1.55,
    studio: 2.3,
  };

  const audioByQuality: Record<ExportQualityPreset, number> = {
    low: 128_000,
    standard: 192_000,
    high: 256_000,
    studio: 320_000,
  };

  const fpsFactor = fps === 60 ? 1.35 : fps === 24 ? 0.88 : 1.0;
  const videoBitsPerSecond = Math.round(
    baseVideoBps[resolution] * qualityMultiplier[quality] * fpsFactor
  );
  const audioBitsPerSecond = audioByQuality[quality];

  return {
    videoBitsPerSecond,
    audioBitsPerSecond,
    videoMbpsLabel: `${(videoBitsPerSecond / 1_000_000).toFixed(1)} Mbps`,
    audioKbpsLabel: `${Math.round(audioBitsPerSecond / 1000)} kbps`,
  };
}

export function estimateExportSizeMb(
  durationSec: number,
  videoBitsPerSecond: number,
  audioBitsPerSecond: number
): number {
  if (durationSec <= 0) return 0;
  const totalBytes = ((videoBitsPerSecond + audioBitsPerSecond) / 8) * durationSec;
  return +(totalBytes / (1024 * 1024)).toFixed(1);
}
