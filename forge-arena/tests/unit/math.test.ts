import { describe, expect, it } from 'vitest';
import {
  BinaryWriter,
  assertFinite,
  boxInertia,
  canonicalizeQuat,
  canonicalizeQuatGrid,
  computeCompositeMassProperties,
  cylinderXInertia,
  frobeniusDiffSymMat3,
  frobeniusNormSymMat3,
  jacobiEigenSym3x3,
  mat3FromQuat,
  normalizeZero,
  quatConj,
  quatFromAxisAngle,
  quatFromMat3,
  quatIdentity,
  quatMul,
  quatNormalize,
  quatRotateVec3,
  rotateSymMat3,
  sha256Bytes,
  sha256Hex,
  sphereInertia,
  symMat3FromDiag,
  vec3Add,
  vec3Cross,
  vec3Dot,
  vec3Norm,
  vec3NormSq,
  vec3Normalize,
  vec3Scale,
  vec3Sub,
  type Quat,
  type SymMat3,
  type Vec3,
} from '@forge-arena/math';

describe('@forge-arena/math: vec3', () => {
  it('normalizes -0 to +0 and rejects non-finite values', () => {
    expect(Object.is(normalizeZero(-0), 0)).toBe(true);
    expect(Object.is(assertFinite(-0), 0)).toBe(true);
    expect(() => assertFinite(Number.NaN)).toThrow(RangeError);
    expect(() => assertFinite(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => assertFinite(Number.NEGATIVE_INFINITY)).toThrow(RangeError);
  });

  it('performs basic 3D vector operations accurately', () => {
    const a: Vec3 = [1, 2, 3];
    const b: Vec3 = [4, -5, 6];
    expect(vec3Add(a, b)).toEqual([5, -3, 9]);
    expect(vec3Sub(a, b)).toEqual([-3, 7, -3]);
    expect(vec3Scale(a, -2)).toEqual([-2, -4, -6]);
    expect(vec3Dot(a, b)).toBe(12);
    expect(vec3Cross([1, 0, 0], [0, 1, 0])).toEqual([0, 0, 1]);
    expect(vec3NormSq([3, 4, 0])).toBe(25);
    expect(vec3Norm([3, 4, 0])).toBe(5);
    const n = vec3Normalize([0, 3, 4]);
    expect(n[0]).toBe(0);
    expect(n[1]).toBeCloseTo(0.6, 15);
    expect(n[2]).toBeCloseTo(0.8, 15);
    expect(() => vec3Normalize([0, 0, 0])).toThrow(RangeError);
  });
});

describe('@forge-arena/math: quat & Spec 9 canonicalization', () => {
  it('canonicalizes q and -q identically and handles w=0 boundary noise', () => {
    const q1 = quatFromAxisAngle([1, 2, 3], 1.1);
    const qNeg: Quat = [-q1[0], -q1[1], -q1[2], -q1[3]];
    expect(canonicalizeQuat(q1)).toEqual(canonicalizeQuat(qNeg));

    // w = 0 boundary (180-deg rotation around Y): tiny negative w noise (<1e-12) snaps to 0
    const q180a: Quat = [0, 1, 0, 1e-13];
    const q180b: Quat = [0, -1, 0, -1e-13];
    const cA = canonicalizeQuat(q180a);
    const cB = canonicalizeQuat(q180b);
    expect(cA).toEqual([0, 1, 0, 0]);
    expect(cB).toEqual([0, 1, 0, 0]);
    expect(Object.is(cA[3], 0)).toBe(true);
    expect(Object.is(cB[0], 0)).toBe(true);

    // Grid version snaps <1e-12 to 0 and keeps w,x,y,z sign priority
    const g = canonicalizeQuatGrid([0, 0, -1, -5e-13]);
    expect(g).toEqual([0, 0, 1, 0]);
  });

  it('rejects input quaternions whose norm deviates by > 1e-5 when checkInputNorm=true', () => {
    expect(() => canonicalizeQuat([0, 0, 0, 1.0001], true)).toThrow(RangeError);
    expect(() => canonicalizeQuat([0, 0, 0, 0], false)).toThrow(RangeError);
    expect(canonicalizeQuat([0, 0, 0, 1.000005], true)).toEqual([0, 0, 0, 1]);
  });

  it('roundtrips mat3FromQuat <-> quatFromMat3 including angle = pi (Shepperd method)', () => {
    const cases: Quat[] = [
      quatIdentity(),
      quatFromAxisAngle([1, 0, 0], Math.PI),
      quatFromAxisAngle([0, 1, 0], Math.PI),
      quatFromAxisAngle([0, 0, 1], Math.PI),
      quatFromAxisAngle([1, -2, 3], 2.345),
    ];
    for (const q of cases) {
      const m = mat3FromQuat(q);
      const qBack = canonicalizeQuat(quatFromMat3(m), false);
      const qRef = canonicalizeQuat(q, false);
      const diff = Math.hypot(
        qBack[0] - qRef[0],
        qBack[1] - qRef[1],
        qBack[2] - qRef[2],
        qBack[3] - qRef[3],
      );
      expect(diff).toBeLessThan(1e-11);
    }
  });

  it('rotates vectors and composes rotations consistently', () => {
    const qz90 = quatFromAxisAngle([0, 0, 1], Math.PI / 2);
    const v = quatRotateVec3(qz90, [1, 0, 0]);
    expect(v[0]).toBeCloseTo(0, 12);
    expect(v[1]).toBeCloseTo(1, 12);
    expect(v[2]).toBeCloseTo(0, 12);

    const prod = quatMul(qz90, quatConj(qz90));
    expect(quatNormalize(prod)).toEqual([0, 0, 0, 1]);
  });
});

describe('@forge-arena/math: inertia & Spec 5 Jacobi eigensolver', () => {
  it('computes exact primitive inertias', () => {
    expect(boxInertia(12, [1, 2, 3])).toEqual([13, 10, 5, 0, 0, 0]);
    const cyl = cylinderXInertia(2, 0.6, 0.1, 0);
    expect(cyl[0]).toBeCloseTo(0.01, 14);
    expect(cyl[1]).toBeCloseTo(0.065, 14);
    expect(cyl[2]).toBeCloseTo(0.065, 14);
    const sph = sphereInertia(2.5, 0.2);
    expect(sph[0]).toBeCloseTo(0.04, 15);
    expect(sph[1]).toBeCloseTo(0.04, 15);
    expect(sph[2]).toBeCloseTo(0.04, 15);
    expect(sph[3]).toBe(0);
    expect(sph[4]).toBe(0);
    expect(sph[5]).toBe(0);
  });

  it('solves non-diagonal L-shape composite inertia to <= 1e-12 relative Frobenius error', () => {
    const props = computeCompositeMassProperties([
      {
        massKg: 2.0,
        position: [0.2, 0, 0],
        rotation: quatIdentity(),
        localInertia: boxInertia(2.0, [0.4, 0.1, 0.1]),
      },
      {
        massKg: 1.0,
        position: [0.35, 0.25, 0],
        rotation: quatIdentity(),
        localInertia: boxInertia(1.0, [0.1, 0.4, 0.1]),
      },
    ]);

    expect(props.massKg).toBe(3.0);
    expect(props.localCom[0]).toBeCloseTo(0.25, 14);
    expect(props.localCom[1]).toBeCloseTo(1 / 12, 14);
    expect(props.localCom[2]).toBe(0);

    const exact: SymMat3 = [71 / 1200, 9 / 200, 119 / 1200, -1 / 40, 0, 0];
    expect(frobeniusDiffSymMat3(props.inertiaTensor, exact) / frobeniusNormSymMat3(exact)).toBeLessThan(1e-14);

    // Ascending eigenvalues
    expect(props.principalInertia[0]).toBeLessThan(props.principalInertia[1]);
    expect(props.principalInertia[1]).toBeLessThan(props.principalInertia[2]);
    expect(props.eigen.relativeFrobeniusError).toBeLessThan(1e-12);
    expect(props.eigen.degenerateCluster).toBe('none');

    // Reconstruct via canonical quaternion
    const rec = rotateSymMat3(
      mat3FromQuat(props.principalFrame),
      symMat3FromDiag(props.principalInertia),
    );
    expect(frobeniusDiffSymMat3(rec, exact) / frobeniusNormSymMat3(exact)).toBeLessThan(1e-10);
  });

  it('handles 3-fold degenerate (sphere), 2-fold degenerate (tilted cylinder), and near-degenerate tensors', () => {
    // 3-fold degenerate
    const s = jacobiEigenSym3x3(sphereInertia(2.5, 0.2));
    expect(s.degenerateCluster).toBe('triple');
    expect(s.quaternion).toEqual([0, 0, 0, 1]);
    expect(s.relativeFrobeniusError).toBeLessThan(1e-14);

    // 2-fold degenerate tilted cylinder
    const tilt = quatMul(
      quatFromAxisAngle([0, 1, 0], 0.4),
      quatFromAxisAngle([0, 0, 1], 0.7),
    );
    const cTensor = rotateSymMat3(mat3FromQuat(tilt), cylinderXInertia(2.0, 0.6, 0.1));
    const c = jacobiEigenSym3x3(cTensor);
    expect(c.degenerateCluster).toBe('double');
    expect(c.relativeFrobeniusError).toBeLessThan(1e-12);

    // Near-degenerate (relative gap ~1.8e-5 > 1e-12): must NOT be treated as degenerate
    const ndTilt = quatFromAxisAngle([0, 0, 1], Math.PI / 6);
    const ndTensor = rotateSymMat3(
      mat3FromQuat(ndTilt),
      boxInertia(3.0, [0.3, 0.3 * (1 + 1e-5), 0.1]),
    );
    const nd = jacobiEigenSym3x3(ndTensor);
    expect(nd.degenerateCluster).toBe('none');
    expect(nd.relativeFrobeniusError).toBeLessThan(1e-12);
  });

  it('rejects non-positive-definite or triangle-inequality-violating tensors', () => {
    // Non-positive-definite
    expect(() => jacobiEigenSym3x3([-0.1, 1, 1, 0, 0, 0])).toThrow(RangeError);
    // Triangle inequality violated: 0.1 + 0.1 < 0.5
    expect(() => jacobiEigenSym3x3([0.1, 0.1, 0.5, 0, 0, 0])).toThrow(RangeError);
  });
});

describe('@forge-arena/math: sha256 & BinaryWriter', () => {
  it('matches NIST FIPS 180-4 SHA-256 test vectors', () => {
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(
      sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    ).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
    expect(sha256Bytes(new Uint8Array(0)).length).toBe(32);
  });

  it('writes little-endian binary fields and normalizes -0 in writeF64', () => {
    const w1 = new BinaryWriter(8);
    w1.writeAscii('FORGE-STATE-1')
      .writeU8(0)
      .writeU16(0x1234)
      .writeU32(0x12345678)
      .writeI32(-42)
      .writeF64(-0)
      .writeBytes(new Uint8Array([0xaa, 0xbb]));

    const w2 = new BinaryWriter(8);
    w2.writeAscii('FORGE-STATE-1')
      .writeU8(0)
      .writeU16(0x1234)
      .writeU32(0x12345678)
      .writeI32(-42)
      .writeF64(+0)
      .writeBytes(new Uint8Array([0xaa, 0xbb]));

    expect(sha256Hex(w1.toUint8Array())).toBe(sha256Hex(w2.toUint8Array()));
    expect(() => new BinaryWriter().writeF64(Number.NaN)).toThrow(RangeError);
  });
});
