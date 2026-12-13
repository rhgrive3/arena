/**
 * Visual-Only Quality Presets (FORGE ARENA Design Spec v1.3, Section 10.2).
 *
 * INVARIANT (Section 10.2):
 * Quality presets strictly control visual rendering fidelity ONLY
 * (DPR cap, shadow toggle & map resolution, antialiasing, and visual LOD).
 * They MUST NEVER alter physics step size, collision precision, broadphase,
 * collider geometry, movable parts count, or scoring/replay determinism.
 * Even on 'low', collider debug overlays and mechanism articulation remain intact.
 */

export type QualityPresetId = 'low' | 'standard' | 'high';

export type LodDetailLevel = 'low' | 'medium' | 'high';

export interface QualityVisualOnlyGuarantee {
  readonly affectsPhysics: false;
  readonly affectsCollisionPrecision: false;
  readonly affectsMovableParts: false;
  readonly omitsColliderOrMechanismDisplay: false;
}

export interface QualityPresetConfig {
  readonly id: QualityPresetId;
  readonly label: string;
  readonly maxDpr: number;
  readonly shadows: boolean;
  readonly shadowMapSize: 512 | 1024 | 2048;
  readonly antialias: boolean;
  readonly lodDetail: LodDetailLevel;
  readonly guarantee: QualityVisualOnlyGuarantee;
}

/**
 * Runtime-frozen guarantee certifying that quality presets are strictly visual-only
 * per Spec v1.3 Section 10.2.
 */
export const QUALITY_VISUAL_ONLY_GUARANTEE: QualityVisualOnlyGuarantee = Object.freeze({
  affectsPhysics: false,
  affectsCollisionPrecision: false,
  affectsMovableParts: false,
  omitsColliderOrMechanismDisplay: false,
});

export const QUALITY_PRESET_IDS: readonly QualityPresetId[] = Object.freeze([
  'low',
  'standard',
  'high',
]);

export const DEFAULT_QUALITY_PRESET: QualityPresetId = 'standard';

export const QUALITY_PRESETS: Readonly<Record<QualityPresetId, QualityPresetConfig>> = Object.freeze({
  low: Object.freeze({
    id: 'low',
    label: 'Low',
    maxDpr: 1.0,
    shadows: false,
    shadowMapSize: 512,
    antialias: false,
    lodDetail: 'low',
    guarantee: QUALITY_VISUAL_ONLY_GUARANTEE,
  }),
  standard: Object.freeze({
    id: 'standard',
    label: 'Standard',
    maxDpr: 1.5,
    shadows: true,
    shadowMapSize: 1024,
    antialias: true,
    lodDetail: 'medium',
    guarantee: QUALITY_VISUAL_ONLY_GUARANTEE,
  }),
  high: Object.freeze({
    id: 'high',
    label: 'High',
    maxDpr: 2.0,
    shadows: true,
    shadowMapSize: 2048,
    antialias: true,
    lodDetail: 'high',
    guarantee: QUALITY_VISUAL_ONLY_GUARANTEE,
  }),
});

export function isQualityPresetId(value: unknown): value is QualityPresetId {
  return value === 'low' || value === 'standard' || value === 'high';
}

export function getQualityPreset(id: QualityPresetId = DEFAULT_QUALITY_PRESET): QualityPresetConfig {
  return QUALITY_PRESETS[id];
}

/**
 * Resolves the effective device pixel ratio clamped to the visual quality preset's `maxDpr`.
 * Falls back to 1.0 if `devicePixelRatio` is non-finite or <= 0.
 */
export function resolveEffectivePixelRatio(
  devicePixelRatio: number,
  preset: QualityPresetId | QualityPresetConfig,
): number {
  const config = typeof preset === 'string' ? QUALITY_PRESETS[preset] : preset;
  const safeDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1.0;
  return Math.min(safeDpr, config.maxDpr);
}

/**
 * Returns true if switching between two quality presets changes WebGL context-creation
 * attributes (specifically `antialias`), which requires recreating the WebGLRenderer
 * to take full effect.
 */
export function doesPresetRequireContextRecreate(
  previous: QualityPresetConfig,
  next: QualityPresetConfig,
): boolean {
  return previous.antialias !== next.antialias;
}
