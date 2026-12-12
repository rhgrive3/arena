/**
 * FORGE ARENA P0 — Independent QA Cross-Check: Python Reference vs @forge-arena/math
 *
 * Directly compares docs/p0/python-reference-values.json (generated independently
 * via NumPy/SciPy in tests/python/verify_p0_physics.py) against
 * packages/math/src/inertia.ts and packages/math/src/quaternion.ts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  boxInertia,
  canonicalizeQuat,
  composeCompositeMassProperties,
  cylinderXInertia,
  decomposeInertiaTensor,
  invertMat3,
  mat3Det,
  mat3FrobeniusDiff,
  mat3FrobeniusNorm,
  mat3Mul,
  mat3MulVec3,
  mat3Transpose,
  quatToMat3,
  reconstructInertiaTensor,
  sphereInertia,
  vec3Norm,
  vec3Sub,
  MAT3_IDENTITY,
  type Mat3,
  type Quat,
  type Vec3,
} from '@forge-arena/math';

interface PythonPh02Case {
  name: string;
  total_mass_kg: number;
  com_m: Vec3;
  inertia_tensor_kgm2: number[][];
  principal_inertia_kgm2: Vec3;
  principal_axes_Q: number[][];
  principal_quat_xyzw: Quat;
  rel_frobenius_error: number;
  test_torque_nm: Vec3;
  angular_acceleration_radps2: Vec3;
}

const refPath = path.resolve(process.cwd(), 'docs/p0/python-reference-values.json');
const pyRef = JSON.parse(fs.readFileSync(refPath, 'utf-8')) as {
  PH02: { cases: Record<string, PythonPh02Case> };
};

function toFlatMat3(m2d: number[][]): Mat3 {
  return [
    m2d[0]![0]!, m2d[0]![1]!, m2d[0]![2]!,
    m2d[1]![0]!, m2d[1]![1]!, m2d[1]![2]!,
    m2d[2]![0]!, m2d[2]![1]!, m2d[2]![2]!,
  ];
}

describe('QA Independent Cross-Check: Python Reference vs @forge-arena/math', () => {
  it('cross-checks all 4 PH02 Python reference cases (L-shape, cylinder, sphere, near-degenerate) against composeCompositeMassProperties & decomposeInertiaTensor', () => {
    const cases = pyRef.PH02.cases;

    // 1. L-shape composite (2 boxes, 2nd rotated 30 deg about Z)
    const pyL = cases['l_shape_composite']!;
    const halfRad30 = (30 * Math.PI) / 360;
    const qZ30: Quat = [0, 0, Math.sin(halfRad30), Math.cos(halfRad30)];
    const tsL = composeCompositeMassProperties([
      { mass: 2.4, position: [0, 0, 0], inertia: boxInertia(2.4, 0.4, 0.08, 0.06) },
      { mass: 1.6, position: [0.22, 0.14, 0.05], rotation: qZ30, inertia: boxInertia(1.6, 0.06, 0.28, 0.08) },
    ]);

    expect(Math.abs(tsL.mass - pyL.total_mass_kg)).toBeLessThanOrEqual(1e-12);
    expect(vec3Norm(vec3Sub(tsL.centerOfMass, pyL.com_m))).toBeLessThanOrEqual(1e-12);
    const pyLTensor = toFlatMat3(pyL.inertia_tensor_kgm2);
    expect(mat3FrobeniusDiff(tsL.inertiaTensor, pyLTensor) / mat3FrobeniusNorm(pyLTensor)).toBeLessThanOrEqual(1e-12);
    for (let i = 0; i < 3; i++) {
      expect(Math.abs(tsL.principalInertia[i]! - pyL.principal_inertia_kgm2[i]!) / pyL.principal_inertia_kgm2[i]!).toBeLessThanOrEqual(1e-12);
    }
    expect(tsL.frobeniusRelError).toBeLessThanOrEqual(1e-10);
    for (let i = 0; i < 4; i++) {
      expect(Math.abs(tsL.principalAxesQuat[i]! - pyL.principal_quat_xyzw[i]!)).toBeLessThanOrEqual(1e-11);
    }
    const alphaL = mat3MulVec3(invertMat3(tsL.inertiaTensor), pyL.test_torque_nm);
    expect(vec3Norm(vec3Sub(alphaL, pyL.angular_acceleration_radps2)) / vec3Norm(pyL.angular_acceleration_radps2)).toBeLessThanOrEqual(1e-12);

    // 2. Axisymmetric cylinder (W140)
    const pyCyl = cases['axisymmetric_cylinder_w140']!;
    const tsCyl = composeCompositeMassProperties([
      { mass: 0.85, position: [0, 0, 0], inertia: cylinderXInertia(0.85, 0.08, 0.14, 0) },
    ]);
    const pyCylTensor = toFlatMat3(pyCyl.inertia_tensor_kgm2);
    expect(mat3FrobeniusDiff(tsCyl.inertiaTensor, pyCylTensor) / mat3FrobeniusNorm(pyCylTensor)).toBeLessThanOrEqual(1e-12);
    expect(tsCyl.frobeniusRelError).toBeLessThanOrEqual(1e-10);
    for (let i = 0; i < 4; i++) {
      expect(Math.abs(tsCyl.principalAxesQuat[i]! - pyCyl.principal_quat_xyzw[i]!)).toBeLessThanOrEqual(1e-11);
    }

    // 3. Solid sphere (triple degenerate)
    const pySph = cases['solid_sphere']!;
    const tsSph = composeCompositeMassProperties([
      { mass: 1.5, position: [0, 0, 0], inertia: sphereInertia(1.5, 0.12) },
    ]);
    expect(tsSph.principalAxesQuat).toEqual([0, 0, 0, 1]);
    expect(pySph.principal_quat_xyzw).toEqual([0, 0, 0, 1]);
    expect(tsSph.frobeniusRelError).toBeLessThanOrEqual(1e-10);

    // 4. Near-degenerate box (~1e-6 relative gap, rotated [25, -40, 15] deg XYZ)
    const pyNear = cases['near_degenerate_box']!;
    const pyNearTensor = toFlatMat3(pyNear.inertia_tensor_kgm2);
    const tsNear = decomposeInertiaTensor(pyNearTensor);
    expect(tsNear.frobeniusRelError).toBeLessThanOrEqual(1e-10);
    for (let i = 0; i < 3; i++) {
      expect(Math.abs(tsNear.principalInertia[i]! - pyNear.principal_inertia_kgm2[i]!) / pyNear.principal_inertia_kgm2[i]!).toBeLessThanOrEqual(1e-12);
    }
    for (let i = 0; i < 4; i++) {
      expect(Math.abs(tsNear.principalAxesQuat[i]! - pyNear.principal_quat_xyzw[i]!)).toBeLessThanOrEqual(1e-10);
    }
    const alphaNear = mat3MulVec3(invertMat3(pyNearTensor), pyNear.test_torque_nm);
    expect(vec3Norm(vec3Sub(alphaNear, pyNear.angular_acceleration_radps2)) / vec3Norm(pyNear.angular_acceleration_radps2)).toBeLessThanOrEqual(1e-12);
  });

  it('verifies strict 1e-12 degenerate cluster threshold (no averaging at 1e-6 or 1e-11, Gram-Schmidt right-handed at <=1e-12)', () => {
    const qRot = canonicalizeQuat([0.3, -0.5, 0.2, 0.7874007874]);
    const R = quatToMat3(qRot);
    const Rt = mat3Transpose(R);

    // Relative gap = 1e-11 (> 1e-12): must NOT be treated as degenerate, eigenvalues preserved unaveraged
    const lamAbove: Vec3 = [2.0, 2.0 * (1 + 1e-11), 3.0];
    const diagAbove: Mat3 = [lamAbove[0], 0, 0, 0, lamAbove[1], 0, 0, 0, lamAbove[2]];
    const Iabove = mat3Mul(mat3Mul(R, diagAbove), Rt);
    const decAbove = decomposeInertiaTensor(Iabove);
    expect(decAbove.frobeniusRelError).toBeLessThanOrEqual(1e-10);
    expect(Math.abs(decAbove.principalInertia[1] - decAbove.principalInertia[0] - 2.0e-11)).toBeLessThan(1e-14);

    // Relative gap = 5e-13 (<= 1e-12): degenerate cluster Gram-Schmidt right-handed basis, Frobenius <= 1e-10
    const lamBelow: Vec3 = [2.0, 2.0 * (1 + 5e-13), 3.0];
    const diagBelow: Mat3 = [lamBelow[0], 0, 0, 0, lamBelow[1], 0, 0, 0, lamBelow[2]];
    const Ibelow = mat3Mul(mat3Mul(R, diagBelow), Rt);
    const decBelow = decomposeInertiaTensor(Ibelow);

    expect(decBelow.frobeniusRelError).toBeLessThanOrEqual(1e-10);
    expect(mat3FrobeniusDiff(mat3Mul(mat3Transpose(decBelow.principalAxesMat3), decBelow.principalAxesMat3), MAT3_IDENTITY)).toBeLessThanOrEqual(1e-12);
    expect(Math.abs(mat3Det(decBelow.principalAxesMat3) - 1)).toBeLessThanOrEqual(1e-12);

    // Verify canonical quaternion reconstruction matches Ibelow within 1e-10
    const recon = reconstructInertiaTensor(decBelow.principalInertia, decBelow.principalAxesQuat);
    expect(mat3FrobeniusDiff(recon, Ibelow) / mat3FrobeniusNorm(Ibelow)).toBeLessThanOrEqual(1e-10);
  });
});
