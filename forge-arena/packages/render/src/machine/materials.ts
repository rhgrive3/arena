/**
 * Procedural PBR Material Registry, Collision Debug Materials, Ghost Comparison Materials,
 * and Thermal Power-Load Color Scale for FORGE ARENA v1.3.
 *
 * Strictly read-only visualization layer (Spec v1.3 Sections 3.2, 4, 10.1, 11).
 * Works in both browser WebGL2 (CanvasTexture) and headless Node/Vitest (DataTexture fallback).
 */

import * as THREE from 'three';

export type MachineMaterialKey =
  | 'AL6061'
  | 'STEEL'
  | 'HDPE'
  | 'rubber'
  | 'wheel_rim'
  | 'motor'
  | 'motor_shaft'
  | 'battery'
  | 'computer'
  | 'ballast'
  | 's1_barrel'
  | 's1_rod'
  | 'collisionDebug'
  | 'tubeApprox'
  | 'selectionHighlight';

export interface GhostSlotStyle {
  readonly slotIndex: number;
  readonly label: string;
  readonly colorHex: string;
  readonly opacity: number;
}

/** Accessible, distinct tints for multi-machine ghost comparison (Spec Section 11). */
export const GHOST_SLOT_PALETTE: readonly GhostSlotStyle[] = Object.freeze([
  { slotIndex: 0, label: 'Slot 1 (Cyan)', colorHex: '#38bdf8', opacity: 0.42 },
  { slotIndex: 1, label: 'Slot 2 (Amber)', colorHex: '#fbbf24', opacity: 0.42 },
  { slotIndex: 2, label: 'Slot 3 (Emerald)', colorHex: '#34d399', opacity: 0.42 },
  { slotIndex: 3, label: 'Slot 4 (Magenta)', colorHex: '#e879f9', opacity: 0.42 },
]);

export interface ThermalLegendStop {
  readonly stop: number;
  readonly percent: number;
  readonly colorHex: string;
  readonly label: string;
}

export interface ThermalPowerLegend {
  readonly metric: 'actuator_power_ratio';
  readonly title: string;
  readonly unit: string;
  readonly minPercent: number;
  readonly maxPercent: number;
  /** Explicit Spec Section 11 compliance: never claim unimplemented structural stress. */
  readonly disclaimer: string;
  readonly stops: readonly ThermalLegendStop[];
}

export const THERMAL_POWER_LEGEND: ThermalPowerLegend = Object.freeze({
  metric: 'actuator_power_ratio',
  title: 'Actuator Power Load',
  unit: '% rated power',
  minPercent: 0,
  maxPercent: 100,
  disclaimer:
    'Displays actuator power load ratio (% of rated power). Does not represent structural stress or deformation (unimplemented in V1).',
  stops: Object.freeze([
    { stop: 0.0, percent: 0, colorHex: '#2563eb', label: '0% Idle' },
    { stop: 0.25, percent: 25, colorHex: '#06b6d4', label: '25% Low' },
    { stop: 0.5, percent: 50, colorHex: '#22c55e', label: '50% Cruise' },
    { stop: 0.75, percent: 75, colorHex: '#f59e0b', label: '75% High' },
    { stop: 1.0, percent: 100, colorHex: '#ef4444', label: '100% Peak' },
  ]),
});

const THERMAL_STOP_COLORS: readonly { readonly stop: number; readonly color: THREE.Color }[] =
  THERMAL_POWER_LEGEND.stops.map((s) => ({
    stop: s.stop,
    color: new THREE.Color(s.colorHex),
  }));

/**
 * Maps a normalized actuator power load ratio in [0, 1] to a perceptually ordered
 * thermal/power color. Pair with `THERMAL_POWER_LEGEND` for accessible numeric/unit display.
 * Never represents structural stress (Spec Section 11).
 */
export function getThermalColor(
  normalized01: number,
  target: THREE.Color = new THREE.Color(),
): THREE.Color {
  const t = Number.isFinite(normalized01) ? Math.min(1, Math.max(0, normalized01)) : 0;
  const lastIdx = THERMAL_STOP_COLORS.length - 1;
  const first = THERMAL_STOP_COLORS[0]!;
  const last = THERMAL_STOP_COLORS[lastIdx]!;

  if (t <= first.stop) {
    return target.copy(first.color);
  }
  if (t >= last.stop) {
    return target.copy(last.color);
  }

  for (let i = 0; i < lastIdx; i++) {
    const a = THERMAL_STOP_COLORS[i]!;
    const b = THERMAL_STOP_COLORS[i + 1]!;
    if (t >= a.stop && t <= b.stop) {
      const span = b.stop - a.stop;
      const alpha = span > 0 ? (t - a.stop) / span : 0;
      return target.copy(a.color).lerp(b.color, alpha);
    }
  }
  return target.copy(last.color);
}

// ---------------------------------------------------------------------------
// Deterministic Procedural Micro-Surface Texture Generation
// ---------------------------------------------------------------------------

type TexturePattern =
  | 'brushed_al'
  | 'machined_steel'
  | 'matte_hdpe'
  | 'tire_tread'
  | 'motor_housing'
  | 'battery_pack'
  | 'pcb_enclosure'
  | 'ballast_hazard'
  | 'anodized_barrel';

interface ProceduralTexturePair {
  readonly map: THREE.Texture;
  readonly bumpMap: THREE.Texture;
}

/** Deterministic integer hash in [0, 1) — zero Math.random usage. */
function hash2D(x: number, y: number, seed: number): number {
  let h = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0;
  h = ((h ^ (h >>> 13)) * 1274126177) | 0;
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967296;
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

function tryCreateCanvas2D(
  size: number,
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null;
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    return { canvas, ctx };
  } catch {
    return null;
  }
}

function fillPatternPixels(
  pattern: TexturePattern,
  size: number,
): { albedo: Uint8Array; bump: Uint8Array } {
  const albedo = new Uint8Array(size * size * 4);
  const bump = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = (y * size + x) * 4;

      let r = 180;
      let g = 180;
      let b = 180;
      let h = 128;

      switch (pattern) {
        case 'brushed_al': {
          // Fine directional brushed aluminum grain along U
          const streak = hash2D(Math.floor(x / 8), y, 11) * 18 - 9;
          const micro = hash2D(x, y, 13) * 8 - 4;
          const base = 198 + streak + micro;
          r = base - 2;
          g = base;
          b = base + 5;
          h = 128 + streak * 2.5 + micro * 1.5;
          break;
        }
        case 'machined_steel': {
          // Machined gunmetal steel with subtle lathe/mill tool marks
          const wave = Math.sin(v * Math.PI * 16) * 5;
          const grain = hash2D(x, y, 29) * 14 - 7;
          const base = 98 + wave + grain;
          r = base - 2;
          g = base;
          b = base + 4;
          h = 128 + wave * 3 + grain * 2;
          break;
        }
        case 'matte_hdpe': {
          // Matte industrial polymer with fine stipple
          const stipple = hash2D(x, y, 47) * 12 - 6;
          r = 216 + stipple;
          g = 220 + stipple;
          b = 224 + stipple;
          h = 128 + stipple * 2.2;
          break;
        }
        case 'tire_tread': {
          // Chevron / lug tire tread blocks for unmistakable wheel rotation
          const band = Math.floor(u * 12);
          const inGrooveU = (u * 12) % 1 < 0.22;
          const chevron = ((u * 12 + (v < 0.5 ? v * 2 : (1 - v) * 2)) % 1) < 0.26;
          const centerChannel = Math.abs(v - 0.5) < 0.05;
          const isGroove = inGrooveU || chevron || centerChannel;
          const noise = hash2D(x, y, 71) * 8 - 4;
          const shade = isGroove ? 24 : band % 2 === 0 ? 44 : 40;
          r = shade + noise;
          g = shade + noise;
          b = shade + 2 + noise;
          h = isGroove ? 48 : 210 + noise * 2;
          break;
        }
        case 'motor_housing': {
          // Dark anodized housing with cooling fin ribs + copper accent band
          const inCopperBand = u > 0.68 && u < 0.78;
          const finRib = Math.sin(v * Math.PI * 24) > 0.25 ? 1 : 0;
          const noise = hash2D(x, y, 97) * 8 - 4;
          if (inCopperBand) {
            r = 188 + noise;
            g = 112 + noise;
            b = 64 + noise;
            h = 165 + finRib * 20;
          } else {
            const base = 46 + finRib * 12 + noise;
            r = base;
            g = base + 3;
            b = base + 8;
            h = 110 + finRib * 55;
          }
          break;
        }
        case 'battery_pack': {
          // Industrial lithium pack dark slate casing + status stripe
          const inStripe = v > 0.72 && v < 0.84;
          const inBorder = (v > 0.69 && v <= 0.72) || (v >= 0.84 && v < 0.87);
          const noise = hash2D(x, y, 131) * 6 - 3;
          if (inStripe) {
            r = 34 + noise;
            g = 197 + noise;
            b = 148 + noise;
            h = 148;
          } else if (inBorder) {
            r = 26;
            g = 30;
            b = 36;
            h = 96;
          } else {
            const base = 48 + noise;
            r = base;
            g = base + 4;
            b = base + 10;
            h = 128 + noise * 1.5;
          }
          break;
        }
        case 'pcb_enclosure': {
          // Industrial dark PCB/enclosure with fine trace lines + status indicator
          const gridX = x % 8 === 0;
          const gridY = y % 8 === 0;
          const isTrace = (gridX && (y & 4) === 0) || (gridY && (x & 4) === 0);
          const isLed = u > 0.8 && u < 0.9 && v > 0.12 && v < 0.22;
          const noise = hash2D(x, y, 163) * 6 - 3;
          if (isLed) {
            r = 56;
            g = 189;
            b = 248;
            h = 180;
          } else if (isTrace) {
            r = 46 + noise;
            g = 112 + noise;
            b = 92 + noise;
            h = 156;
          } else {
            r = 24 + noise;
            g = 62 + noise;
            b = 54 + noise;
            h = 122;
          }
          break;
        }
        case 'ballast_hazard': {
          // Heavy cast steel with bottom industrial hazard/weight diagonal stripe band
          const inHazardBand = v > 0.76 && v < 0.92;
          const diag = ((u * 8 + v * 8) % 1) < 0.5;
          const grain = hash2D(x, y, 199) * 14 - 7;
          if (inHazardBand) {
            if (diag) {
              r = 217 + grain * 0.5;
              g = 152 + grain * 0.5;
              b = 28 + grain * 0.3;
              h = 140;
            } else {
              r = 28 + grain * 0.4;
              g = 30 + grain * 0.4;
              b = 34 + grain * 0.4;
              h = 122;
            }
          } else {
            const base = 58 + grain;
            r = base;
            g = base + 1;
            b = base + 3;
            h = 128 + grain * 2.5;
          }
          break;
        }
        case 'anodized_barrel': {
          // Fine anodized titanium-slate barrel texture
          const streak = hash2D(Math.floor(x / 6), y, 227) * 10 - 5;
          r = 76 + streak;
          g = 96 + streak;
          b = 118 + streak;
          h = 128 + streak * 2;
          break;
        }
      }

      albedo[idx] = clampByte(r);
      albedo[idx + 1] = clampByte(g);
      albedo[idx + 2] = clampByte(b);
      albedo[idx + 3] = 255;

      const bh = clampByte(h);
      bump[idx] = bh;
      bump[idx + 1] = bh;
      bump[idx + 2] = bh;
      bump[idx + 3] = 255;
    }
  }

  return { albedo, bump };
}

function createTextureFromRGBA(
  rgba: Uint8Array,
  size: number,
  isColor: boolean,
  repeatX: number,
  repeatY: number,
): THREE.Texture {
  const canvasPair = tryCreateCanvas2D(size);
  let tex: THREE.Texture;

  if (canvasPair) {
    const imageData = canvasPair.ctx.createImageData(size, size);
    imageData.data.set(rgba);
    canvasPair.ctx.putImageData(imageData, 0, 0);
    tex = new THREE.CanvasTexture(canvasPair.canvas);
  } else {
    const dataTex = new THREE.DataTexture(rgba, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex = dataTex;
  }

  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  if (isColor) {
    tex.colorSpace = THREE.SRGBColorSpace;
  }
  tex.needsUpdate = true;
  return tex;
}

function buildProceduralTexturePair(
  pattern: TexturePattern,
  size = 64,
  repeatX = 1,
  repeatY = 1,
): ProceduralTexturePair {
  const { albedo, bump } = fillPatternPixels(pattern, size);
  return {
    map: createTextureFromRGBA(albedo, size, true, repeatX, repeatY),
    bumpMap: createTextureFromRGBA(bump, size, false, repeatX, repeatY),
  };
}

// ---------------------------------------------------------------------------
// MaterialRegistry with Explicit Refcounting & Dispose
// ---------------------------------------------------------------------------

interface RegistryEntry {
  readonly material: THREE.Material;
  readonly textures: readonly THREE.Texture[];
  refCount: number;
}

export interface MaterialRegistryStats {
  readonly activeMaterials: number;
  readonly activeTextures: number;
  readonly totalRefCount: number;
  readonly ghostMaterialCount: number;
}

export class MaterialRegistry {
  private readonly entries = new Map<MachineMaterialKey, RegistryEntry>();
  private readonly ownedGhostMaterials = new Set<THREE.MeshStandardMaterial>();
  private disposed = false;

  /**
   * Acquires a shared material by key and increments its refcount.
   * Callers MUST pair every `acquire(key)` with `release(key)` (or `dispose()` on owned registries).
   */
  public acquire(key: MachineMaterialKey): THREE.Material {
    if (this.disposed) {
      throw new Error(`MaterialRegistry has already been disposed (requested key: ${key})`);
    }
    const existing = this.entries.get(key);
    if (existing) {
      existing.refCount += 1;
      return existing.material;
    }
    const created = this.createEntry(key);
    this.entries.set(key, created);
    return created.material;
  }

  /**
   * Decrements the refcount for `key`. When refcount reaches 0, disposes the material
   * and its associated procedural textures and removes it from the registry.
   */
  public release(key: MachineMaterialKey): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount === 0) {
      this.disposeEntry(entry);
      this.entries.delete(key);
    }
  }

  public getRefCount(key: MachineMaterialKey): number {
    return this.entries.get(key)?.refCount ?? 0;
  }

  public has(key: MachineMaterialKey): boolean {
    return this.entries.has(key);
  }

  /**
   * Creates a semi-transparent ghost material tinted by comparison `slotIndex`
   * (Spec Section 11 multi-machine comparison). Tracked for cleanup on `dispose()`,
   * or can be released individually via `releaseGhostMaterial`.
   */
  public createGhostMaterial(slotIndex: number): THREE.MeshStandardMaterial {
    if (this.disposed) {
      throw new Error('MaterialRegistry has already been disposed');
    }
    const mat = createGhostMaterial(slotIndex);
    this.ownedGhostMaterials.add(mat);
    return mat;
  }

  public releaseGhostMaterial(material: THREE.MeshStandardMaterial): void {
    if (this.ownedGhostMaterials.delete(material)) {
      material.dispose();
    }
  }

  public getStats(): MaterialRegistryStats {
    let activeTextures = 0;
    let totalRefCount = 0;
    for (const entry of this.entries.values()) {
      activeTextures += entry.textures.length;
      totalRefCount += entry.refCount;
    }
    return {
      activeMaterials: this.entries.size,
      activeTextures,
      totalRefCount,
      ghostMaterialCount: this.ownedGhostMaterials.size,
    };
  }

  /** Disposes all materials, procedural textures, and tracked ghost materials. */
  public dispose(): void {
    if (this.disposed) return;
    for (const entry of this.entries.values()) {
      this.disposeEntry(entry);
    }
    this.entries.clear();
    for (const ghost of this.ownedGhostMaterials) {
      ghost.dispose();
    }
    this.ownedGhostMaterials.clear();
    this.disposed = true;
  }

  private disposeEntry(entry: RegistryEntry): void {
    entry.material.dispose();
    for (const tex of entry.textures) {
      tex.dispose();
    }
  }

  private createEntry(key: MachineMaterialKey): RegistryEntry {
    switch (key) {
      case 'AL6061': {
        const pair = buildProceduralTexturePair('brushed_al', 64, 2, 2);
        const material = new THREE.MeshStandardMaterial({
          name: 'mat_AL6061',
          color: 0xd8dee6,
          map: pair.map,
          bumpMap: pair.bumpMap,
          bumpScale: 0.0025,
          metalness: 0.82,
          roughness: 0.32,
        });
        return { material, textures: [pair.map, pair.bumpMap], refCount: 1 };
      }

      case 'STEEL': {
        const pair = buildProceduralTexturePair('machined_steel', 64, 2, 2);
        const material = new THREE.MeshStandardMaterial({
          name: 'mat_STEEL',
          color: 0x8b95a3,
          map: pair.map,
          bumpMap: pair.bumpMap,
          bumpScale: 0.003,
          metalness: 0.88,
          roughness: 0.38,
        });
        return { material, textures: [pair.map, pair.bumpMap], refCount: 1 };
      }

      case 'HDPE': {
        const pair = buildProceduralTexturePair('matte_hdpe', 64, 2, 2);
        const material = new THREE.MeshStandardMaterial({
          name: 'mat_HDPE',
          color: 0xe2e8f0,
          map: pair.map,
          bumpMap: pair.bumpMap,
          bumpScale: 0.002,
          metalness: 0.04,
          roughness: 0.68,
        });
        return { material, textures: [pair.map, pair.bumpMap], refCount: 1 };
      }

      case 'rubber': {
        const pair = buildProceduralTexturePair('tire_tread', 64, 1, 1);
        const material = new THREE.MeshStandardMaterial({
          name: 'mat_rubber',
          color: 0xffffff,
          map: pair.map,
          bumpMap: pair.bumpMap,
          bumpScale: 0.008,
          metalness: 0.02,
          roughness: 0.86,
        });
        return { material, textures: [pair.map, pair.bumpMap], refCount: 1 };
      }

      case 'wheel_rim': {
        const pair = buildProceduralTexturePair('brushed_al', 64, 1, 1);
        const material = new THREE.MeshStandardMaterial({
          name: 'mat_wheel_rim',
          color: 0xcbd5e1,
          map: pair.map,
          bumpMap: pair.bumpMap,
          bumpScale: 0.002,
          metalness: 0.85,
          roughness: 0.28,
        });
        return { material, textures: [pair.map, pair.bumpMap], refCount: 1 };
      }

      case 'motor': {
        const pair = buildProceduralTexturePair('motor_housing', 64, 1, 1);
        const material = new THREE.MeshStandardMaterial({
          name: 'mat_motor',
          color: 0xffffff,
          map: pair.map,
          bumpMap: pair.bumpMap,
          bumpScale: 0.004,
          metalness: 0.72,
          roughness: 0.36,
        });
        return { material, textures: [pair.map, pair.bumpMap], refCount: 1 };
      }

      case 'motor_shaft': {
        const material = new THREE.MeshStandardMaterial({
          name: 'mat_motor_shaft',
          color: 0xdbe4ee,
          metalness: 0.92,
          roughness: 0.22,
        });
        return { material, textures: [], refCount: 1 };
      }

      case 'battery': {
        const pair = buildProceduralTexturePair('battery_pack', 64, 1, 1);
        const material = new THREE.MeshStandardMaterial({
          name: 'mat_battery',
          color: 0xffffff,
          map: pair.map,
          bumpMap: pair.bumpMap,
          bumpScale: 0.002,
          metalness: 0.18,
          roughness: 0.48,
        });
        return { material, textures: [pair.map, pair.bumpMap], refCount: 1 };
      }

      case 'computer': {
        const pair = buildProceduralTexturePair('pcb_enclosure', 64, 1, 1);
        const material = new THREE.MeshStandardMaterial({
          name: 'mat_computer',
          color: 0xffffff,
          map: pair.map,
          bumpMap: pair.bumpMap,
          bumpScale: 0.0025,
          metalness: 0.22,
          roughness: 0.46,
        });
        return { material, textures: [pair.map, pair.bumpMap], refCount: 1 };
      }

      case 'ballast': {
        const pair = buildProceduralTexturePair('ballast_hazard', 64, 1, 1);
        const material = new THREE.MeshStandardMaterial({
          name: 'mat_ballast',
          color: 0xffffff,
          map: pair.map,
          bumpMap: pair.bumpMap,
          bumpScale: 0.0035,
          metalness: 0.84,
          roughness: 0.44,
        });
        return { material, textures: [pair.map, pair.bumpMap], refCount: 1 };
      }

      case 's1_barrel': {
        const pair = buildProceduralTexturePair('anodized_barrel', 64, 1, 1);
        const material = new THREE.MeshStandardMaterial({
          name: 'mat_s1_barrel',
          color: 0xffffff,
          map: pair.map,
          bumpMap: pair.bumpMap,
          bumpScale: 0.002,
          metalness: 0.8,
          roughness: 0.3,
        });
        return { material, textures: [pair.map, pair.bumpMap], refCount: 1 };
      }

      case 's1_rod': {
        const material = new THREE.MeshStandardMaterial({
          name: 'mat_s1_rod',
          color: 0xe6edf5,
          metalness: 0.95,
          roughness: 0.14,
        });
        return { material, textures: [], refCount: 1 };
      }

      case 'collisionDebug': {
        const material = new THREE.MeshBasicMaterial({
          name: 'mat_collision_debug',
          color: 0x22d3ee,
          wireframe: true,
          transparent: true,
          opacity: 0.78,
          depthTest: true,
        });
        return { material, textures: [], refCount: 1 };
      }

      case 'tubeApprox': {
        const material = new THREE.MeshBasicMaterial({
          name: 'mat_tube_approx',
          color: 0xf59e0b,
          wireframe: true,
          transparent: true,
          opacity: 0.88,
          depthTest: true,
        });
        return { material, textures: [], refCount: 1 };
      }

      case 'selectionHighlight': {
        const material = new THREE.MeshBasicMaterial({
          name: 'mat_selection_highlight',
          color: 0x38bdf8,
          wireframe: true,
          transparent: true,
          opacity: 0.92,
          depthTest: false,
        });
        return { material, textures: [], refCount: 1 };
      }
    }
  }
}

/**
 * Standalone ghost material factory (semi-transparent + distinct tint by slot index)
 * for multi-machine comparison (Spec Section 11).
 */
export function createGhostMaterial(slotIndex: number): THREE.MeshStandardMaterial {
  const safeIdx =
    ((Math.floor(Number.isFinite(slotIndex) ? slotIndex : 0) % GHOST_SLOT_PALETTE.length) +
      GHOST_SLOT_PALETTE.length) %
    GHOST_SLOT_PALETTE.length;
  const style = GHOST_SLOT_PALETTE[safeIdx]!;
  return new THREE.MeshStandardMaterial({
    name: `mat_ghost_slot_${safeIdx}`,
    color: new THREE.Color(style.colorHex),
    emissive: new THREE.Color(style.colorHex),
    emissiveIntensity: 0.18,
    metalness: 0.25,
    roughness: 0.45,
    transparent: true,
    opacity: style.opacity,
    depthWrite: false,
    side: THREE.FrontSide,
  });
}
