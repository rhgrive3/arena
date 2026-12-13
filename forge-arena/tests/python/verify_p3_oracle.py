#!/usr/bin/env python3
"""
FORGE ARENA P3 — Independent QA Python Oracle (Agent 8)

Derived strictly from FORGE_ARENA_design_v1.3.md (Sections 8.1, 8.2, 8.3, 8.4,
9, 9.1, 9.2, 10.4) and docs/p1/state-layout-p1.json using only Python 3
standard library modules (`argparse`, `base64`, `fractions`, `hashlib`, `json`,
`math`, `pathlib`, `struct`, `sys`, `typing`, `zlib`) with zero shared
TypeScript code.

Usage:
  python3 tests/python/verify_p3_oracle.py --self-test
  python3 tests/python/verify_p3_oracle.py --verify-json <path>
  python3 tests/python/verify_p3_oracle.py --self-test --verify-json <path>
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import struct
import sys
import zlib
from fractions import Fraction
from pathlib import Path
from typing import Any

# ===========================================================================
# 1. xorshift32 PRNG (Spec Section 9)
# ===========================================================================
U32_MASK = 0xFFFFFFFF
MIX_ZERO_FALLBACK = 0x6D2B79F5
PRNG_RANGE_N = 0xFFFFFFFF  # 2^32 - 1 (outputs are in [1, 2^32 - 1])


def mix_seed32(seed: int) -> int:
    """
    Murmur3-style fmix32 seed mixer (Spec Section 9).
    Rejects seed == 0 (or out-of-range uint32). Maps 0 result -> 0x6d2b79f5.
    """
    if isinstance(seed, bool) or not isinstance(seed, int):
        raise TypeError(f"seed must be an int, got {type(seed).__name__}")
    if seed <= 0 or seed > U32_MASK:
        raise ValueError(f"seed must be a non-zero uint32 in [1, 2^32-1], got {seed}")
    return _fmix32_raw(seed)


def _fmix32_raw(x: int) -> int:
    """Raw 32-bit unsigned fmix32 with 0 -> 0x6d2b79f5 fallback."""
    x &= U32_MASK
    x = (x ^ (x >> 16)) & U32_MASK
    x = (x * 0x7FEB352D) & U32_MASK
    x = (x ^ (x >> 15)) & U32_MASK
    x = (x * 0x846CA68B) & U32_MASK
    x = (x ^ (x >> 16)) & U32_MASK
    if x == 0:
        x = MIX_ZERO_FALLBACK
    return x


class XorShift32:
    """Independent 32-bit xorshift32 PRNG (Spec Section 9)."""

    def __init__(self, seed: int) -> None:
        self.initial_seed = seed
        self.state = mix_seed32(seed)

    def next_u32(self) -> int:
        x = self.state
        x = (x ^ ((x << 13) & U32_MASK)) & U32_MASK
        x = (x ^ (x >> 17)) & U32_MASK
        x = (x ^ ((x << 5) & U32_MASK)) & U32_MASK
        self.state = x
        return x

    def next_int(self, lo: int, hi: int) -> int:
        """
        Unbiased rejection-sampled integer in inclusive range [lo, hi].
        Spec 9: u = x - 1 in [0, N-1] with N = 2^32 - 1;
        reject while u >= floor(N / n) * n, return lo + (u % n).
        """
        if lo > hi:
            raise ValueError(f"Invalid range [{lo}, {hi}]")
        n = hi - lo + 1
        if n > PRNG_RANGE_N:
            raise ValueError(f"Range width {n} exceeds 2^32 - 1")
        limit = (PRNG_RANGE_N // n) * n
        while True:
            u = self.next_u32() - 1
            if u < limit:
                return lo + (u % n)


# ===========================================================================
# 2. 5-Course Procedural Generator & practice-01 Geometry (Spec Section 8.2)
# ===========================================================================
COURSE_LENGTH_M = 40.0
COURSE_RUNOUT_LENGTH_M = 44.0
COURSE_WIDTH_M = 4.0
COURSE_HALF_WIDTH_M = 2.0
COURSE_HALF_WIDTH_MM = 2000
TERRAIN_STEP_MM = 50
TERRAIN_SAMPLE_COUNT = 881  # 0..44000 mm inclusive, step 50 mm
GATE_DISTANCES_M = (4.0, 10.0, 14.0, 20.0, 28.0, 36.0, 40.0)
SPAWN_S_M = 2.0

# practice-01 fixed obstacles (in exact mm)
PRACTICE_OBSTACLES_BASE: tuple[dict[str, Any], ...] = (
    {"id": "step", "type": "box",    "x_mm": 0,    "s_mm": 12500, "w_mm": 4000, "d_mm": 600, "h_mm": 80,  "material": "rock"},
    {"id": "b1",   "type": "box",    "x_mm": -850, "s_mm": 21500, "w_mm": 1000, "d_mm": 450, "h_mm": 80,  "material": "rock"},
    {"id": "b2",   "type": "box",    "x_mm": 850,  "s_mm": 23500, "w_mm": 1000, "d_mm": 450, "h_mm": 100, "material": "rock"},
    {"id": "b3",   "type": "box",    "x_mm": -850, "s_mm": 25500, "w_mm": 900,  "d_mm": 450, "h_mm": 120, "material": "rock"},
    {"id": "b4",   "type": "box",    "x_mm": 850,  "s_mm": 27000, "w_mm": 900,  "d_mm": 450, "h_mm": 60,  "material": "rock"},
    {"id": "r1",   "type": "convex", "x_mm": -850, "s_mm": 29500, "w_mm": 850,  "d_mm": 750, "h_mm": 120, "material": "rock"},
    {"id": "r2",   "type": "convex", "x_mm": 850,  "s_mm": 31500, "w_mm": 850,  "d_mm": 750, "h_mm": 150, "material": "rock"},
    {"id": "r3",   "type": "convex", "x_mm": 0,    "s_mm": 34000, "w_mm": 700,  "d_mm": 800, "h_mm": 120, "material": "rock"},
)

JITTER_OBSTACLE_ORDER: tuple[str, ...] = ("b1", "b2", "b3", "b4", "r1", "r2", "r3")

# Exact 5-course generator table (Spec 8.2)
FIVE_COURSE_SPECS: tuple[dict[str, Any], ...] = (
    {"id": "hill",   "H_mm": (2000, 2600), "step_h_mm": (50, 80),   "B_pct": (70, 100),  "R_pct": (70, 100),  "x_jitter_mm": (-100, 100)},
    {"id": "step",   "H_mm": (1000, 1600), "step_h_mm": (100, 160), "B_pct": (100, 130), "R_pct": (100, 130), "x_jitter_mm": (-100, 100)},
    {"id": "grip",   "H_mm": (1000, 1600), "step_h_mm": (50, 80),   "B_pct": (70, 100),  "R_pct": (70, 100),  "x_jitter_mm": (-100, 100)},
    {"id": "offset", "H_mm": (1400, 2000), "step_h_mm": (70, 100),  "B_pct": (100, 150), "R_pct": (90, 120),  "x_jitter_mm": (-200, 200)},
    {"id": "mixed",  "H_mm": (1600, 2400), "step_h_mm": (80, 130),  "B_pct": (100, 140), "R_pct": (100, 140), "x_jitter_mm": (-150, 150)},
)


def round_half_away_from_zero_frac(val: Fraction) -> int:
    """Exact half-away-from-zero rounding from Fraction to int."""
    if val >= 0:
        return (2 * val.numerator + val.denominator) // (2 * val.denominator)
    n = -val.numerator
    d = val.denominator
    return -((2 * n + d) // (2 * d))


def terrain_height_exact_mm(s_mm: int, plateau_h_mm: int) -> Fraction:
    """
    Exact rational terrain height in mm at progression s_mm (0..44000)
    with piecewise quadratic C1 transitions at s = 4, 10, 14, 20 m (±0.50 m).
    h(s) = hL + mL*(s - L) + (mR - mL)*(s - L)^2 / (2*(R - L))
    """
    s = Fraction(s_mm, 1000)  # meters
    H = Fraction(plateau_h_mm, 1000)  # meters
    m_up = H / Fraction(6)
    m_down = -H / Fraction(6)

    if s <= Fraction(7, 2):  # [0, 3.5]
        h_m = Fraction(0)
    elif s < Fraction(9, 2):  # (3.5, 4.5): L=3.5, R=4.5, hL=0, mL=0, mR=H/6
        ds = s - Fraction(7, 2)
        h_m = m_up * ds * ds / Fraction(2)
    elif s <= Fraction(19, 2):  # [4.5, 9.5]: linear 0 -> H on [4, 10]
        h_m = m_up * (s - Fraction(4))
    elif s < Fraction(21, 2):  # (9.5, 10.5): L=9.5, R=10.5, hL=11H/12, mL=H/6, mR=0
        ds = s - Fraction(19, 2)
        hL = Fraction(11, 12) * H
        h_m = hL + m_up * ds + (-m_up) * ds * ds / Fraction(2)
    elif s <= Fraction(27, 2):  # [10.5, 13.5]: plateau H
        h_m = H
    elif s < Fraction(29, 2):  # (13.5, 14.5): L=13.5, R=14.5, hL=H, mL=0, mR=-H/6
        ds = s - Fraction(27, 2)
        h_m = H + m_down * ds * ds / Fraction(2)
    elif s <= Fraction(39, 2):  # [14.5, 19.5]: linear H -> 0 on [14, 20]
        h_m = H + m_down * (s - Fraction(14))
    elif s < Fraction(41, 2):  # (19.5, 20.5): L=19.5, R=20.5, hL=H/12, mL=-H/6, mR=0
        ds = s - Fraction(39, 2)
        hL = Fraction(1, 12) * H
        h_m = hL + m_down * ds + (-m_down) * ds * ds / Fraction(2)
    else:  # [20.5, 44.0]
        h_m = Fraction(0)

    return h_m * 1000


def sample_terrain_heights_mm(plateau_h_mm: int) -> list[int]:
    """Sample all 881 heights (0..44000 mm step 50 mm), half-away-from-zero to int mm."""
    return [
        round_half_away_from_zero_frac(terrain_height_exact_mm(i * TERRAIN_STEP_MM, plateau_h_mm))
        for i in range(TERRAIN_SAMPLE_COUNT)
    ]


def terrain_material_at_segment(course_id: str, s_start_m: float) -> str:
    """
    Material for strip [s_start_m, s_start_m + 0.05] (Spec 8.2).
    Transitions at 4/10/14/20m switch materials at original segment boundaries.
    """
    if course_id == "grip" and 4.0 <= s_start_m < 20.0:
        return "wet"
    if course_id == "mixed" and 14.0 <= s_start_m < 20.0:
        return "wet"
    if s_start_m < 10.0:
        return "asphalt"
    if s_start_m < 14.0:
        return "rock"
    if s_start_m < 28.0:
        return "gravel"
    if s_start_m < 36.0:
        return "rock"
    return "asphalt"


def build_terrain_mesh_and_check_winding(heights_mm: list[int]) -> dict[str, Any]:
    """
    Build 880-strip (1760-triangle) terrain mesh with X = ±2m vertices and
    diagonal left-start -> right-end; verify every triangle has strictly upward (+Y) normal.
    """
    if len(heights_mm) != TERRAIN_SAMPLE_COUNT:
        raise ValueError(f"Expected {TERRAIN_SAMPLE_COUNT} samples, got {len(heights_mm)}")

    min_ny = float("inf")
    tri_count = 0
    for i in range(TERRAIN_SAMPLE_COUNT - 1):
        s0 = (i * TERRAIN_STEP_MM) / 1000.0
        s1 = ((i + 1) * TERRAIN_STEP_MM) / 1000.0
        y0 = heights_mm[i] / 1000.0
        y1 = heights_mm[i + 1] / 1000.0

        l0 = (-COURSE_HALF_WIDTH_M, y0, -s0)
        r0 = (COURSE_HALF_WIDTH_M, y0, -s0)
        l1 = (-COURSE_HALF_WIDTH_M, y1, -s1)
        r1 = (COURSE_HALF_WIDTH_M, y1, -s1)

        # Diagonal: l0 -> r1. Two CCW upward-facing triangles: (l0, r0, r1) and (l0, r1, l1)
        for a, b, c in ((l0, r0, r1), (l0, r1, l1)):
            ab = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
            ac = (c[0] - a[0], c[1] - a[1], c[2] - a[2])
            nx = ab[1] * ac[2] - ab[2] * ac[1]
            ny = ab[2] * ac[0] - ab[0] * ac[2]
            nz = ab[0] * ac[1] - ab[1] * ac[0]
            norm = math.sqrt(nx * nx + ny * ny + nz * nz)
            if norm <= 0.0:
                raise ValueError(f"Degenerate triangle at strip {i}")
            unit_ny = ny / norm
            if unit_ny <= 0.0:
                raise ValueError(f"Downward triangle normal at strip {i}: ny={unit_ny}")
            if unit_ny < min_ny:
                min_ny = unit_ny
            tri_count += 1

    return {
        "vertexCount": TERRAIN_SAMPLE_COUNT * 2,
        "triangleCount": tri_count,
        "minUnitNormalY": min_ny,
        "allUpward": min_ny > 0.0,
    }


def convex_frustum_vertices(
    x_m: float, ground_m: float, s_m: float, w_m: float, d_m: float, h_m: float
) -> list[list[float]]:
    """
    Spec 8.2 8-vertex convex obstacle frustum:
      bottom 4: (x ± w/2, ground, -(s ± d/2))
      top 4:    (x ± w/4, ground + h, -(s ± d/4))
    """
    hw, hd = w_m / 2.0, d_m / 2.0
    tw, td = w_m / 4.0, d_m / 4.0
    return [
        # Bottom face (y = ground)
        [x_m - hw, ground_m, -(s_m - hd)],
        [x_m + hw, ground_m, -(s_m - hd)],
        [x_m + hw, ground_m, -(s_m + hd)],
        [x_m - hw, ground_m, -(s_m + hd)],
        # Top face (y = ground + h)
        [x_m - tw, ground_m + h_m, -(s_m - td)],
        [x_m + tw, ground_m + h_m, -(s_m - td)],
        [x_m + tw, ground_m + h_m, -(s_m + td)],
        [x_m - tw, ground_m + h_m, -(s_m + td)],
    ]


def build_course(
    course_id: str,
    plateau_h_mm: int,
    step_h_mm: int,
    b_pct: int,
    r_pct: int,
    x_jitters_mm: dict[str, int],
) -> dict[str, Any]:
    """Build complete course geometry, obstacles, gates, and verify invariants."""
    heights_mm = sample_terrain_heights_mm(plateau_h_mm)
    mesh_check = build_terrain_mesh_and_check_winding(heights_mm)

    obstacles: list[dict[str, Any]] = []
    for base in PRACTICE_OBSTACLES_BASE:
        oid = base["id"]
        dx_mm = x_jitters_mm.get(oid, 0)
        x_mm = base["x_mm"] + dx_mm
        s_mm = base["s_mm"]
        w_mm = base["w_mm"]
        d_mm = base["d_mm"]

        if oid == "step":
            h_mm = step_h_mm
            ground_mm = plateau_h_mm
        elif oid.startswith("b"):
            h_mm = round_half_away_from_zero_frac(Fraction(base["h_mm"] * b_pct, 100))
            ground_mm = 0
        else:
            h_mm = round_half_away_from_zero_frac(Fraction(base["h_mm"] * r_pct, 100))
            ground_mm = 0

        # Geometric bounds checks (Spec 8.2)
        if x_mm - w_mm / 2 < -COURSE_HALF_WIDTH_MM or x_mm + w_mm / 2 > COURSE_HALF_WIDTH_MM:
            raise ValueError(
                f"Course {course_id} obstacle {oid} X bounds exceed ±2m: x={x_mm}mm, w={w_mm}mm"
            )

        x_m = x_mm / 1000.0
        s_m = s_mm / 1000.0
        w_m = w_mm / 1000.0
        d_m = d_mm / 1000.0
        h_m = h_mm / 1000.0
        ground_m = ground_mm / 1000.0

        obs: dict[str, Any] = {
            "id": oid,
            "type": base["type"],
            "xMm": x_mm,
            "sMm": s_mm,
            "wMm": w_mm,
            "dMm": d_mm,
            "hMm": h_mm,
            "groundMm": ground_mm,
            "x": x_m,
            "s": s_m,
            "w": w_m,
            "d": d_m,
            "h": h_m,
            "ground": ground_m,
            "material": base["material"],
        }
        if base["type"] == "box":
            obs["center"] = [x_m, ground_m + h_m / 2.0, -s_m]
            obs["rotation"] = [0.0, 0.0, 0.0, 1.0]
        else:
            obs["vertices"] = convex_frustum_vertices(x_m, ground_m, s_m, w_m, d_m, h_m)
        obstacles.append(obs)

    # Verify no s-interval overlap between obstacles
    sorted_obs = sorted(obstacles, key=lambda o: o["sMm"])
    for a, b in zip(sorted_obs, sorted_obs[1:]):
        a_end = a["sMm"] + a["dMm"] / 2
        b_start = b["sMm"] - b["dMm"] / 2
        if a_end > b_start:
            raise ValueError(f"Course {course_id} s-overlap between {a['id']} and {b['id']}")

    # Verify rock field (r1..r3) has a passable lane (>= 0.8m) on left or right
    for obs in obstacles:
        if obs["id"].startswith("r"):
            left_gap = (obs["xMm"] - obs["wMm"] / 2) - (-COURSE_HALF_WIDTH_MM)
            right_gap = COURSE_HALF_WIDTH_MM - (obs["xMm"] + obs["wMm"] / 2)
            if max(left_gap, right_gap) < 800:
                raise ValueError(f"Course {course_id} obstacle {obs['id']} blocks passage")

    gates = []
    for g_s in GATE_DISTANCES_M:
        idx = int(round(g_s * 1000 / TERRAIN_STEP_MM))
        g_y = heights_mm[idx] / 1000.0
        gates.append({
            "s": g_s,
            "center": [0.0, g_y, -g_s],
            "normal": [0.0, 0.0, -1.0],
            "widthM": COURSE_WIDTH_M,
            "minHeightM": g_y - 0.2,
            "maxHeightM": None,
            "isGoal": g_s == COURSE_LENGTH_M,
        })

    return {
        "id": course_id,
        "lengthM": COURSE_LENGTH_M,
        "runoutLengthM": COURSE_RUNOUT_LENGTH_M,
        "widthM": COURSE_WIDTH_M,
        "plateauHMm": plateau_h_mm,
        "stepHMm": step_h_mm,
        "bPct": b_pct,
        "rPct": r_pct,
        "xJittersMm": dict(x_jitters_mm),
        "terrainHeightsMm": heights_mm,
        "meshCheck": mesh_check,
        "obstacles": obstacles,
        "gates": gates,
    }


def build_practice_01() -> dict[str, Any]:
    """Construct the canonical practice-01 fixture."""
    return build_course(
        course_id="practice-01",
        plateau_h_mm=2000,
        step_h_mm=80,
        b_pct=100,
        r_pct=100,
        x_jitters_mm={oid: 0 for oid in JITTER_OBSTACLE_ORDER},
    )


def generate_five_courses(seed: int) -> list[dict[str, Any]]:
    """
    Generate the 5 production courses in exact Spec 8.2 order:
    hill, step, grip, offset, mixed.
    Per course: H, step_h, B, R, then b1, b2, b3, b4, r1, r2, r3 x jitter.
    """
    rng = XorShift32(seed)
    courses: list[dict[str, Any]] = []
    for spec in FIVE_COURSE_SPECS:
        h_mm = rng.next_int(*spec["H_mm"])
        step_h_mm = rng.next_int(*spec["step_h_mm"])
        b_pct = rng.next_int(*spec["B_pct"])
        r_pct = rng.next_int(*spec["R_pct"])
        x_jitters = {
            oid: rng.next_int(*spec["x_jitter_mm"])
            for oid in JITTER_OBSTACLE_ORDER
        }
        courses.append(build_course(spec["id"], h_mm, step_h_mm, b_pct, r_pct, x_jitters))
    return courses


# ===========================================================================
# 3. 3D Math, Dynamic Envelope & Support Geometry (Spec Sections 8.1, 8.2)
# ===========================================================================
ENVELOPE_RADIUS_M = 1.75
ENVELOPE_TOL_M = 0.001
WIDTH_OOB_MARGIN_M = 0.01
FALL_PLANE_Y_M = -2.0


def vec3_add(a: list[float], b: list[float]) -> list[float]:
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]


def vec3_sub(a: list[float], b: list[float]) -> list[float]:
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]


def vec3_scale(v: list[float], s: float) -> list[float]:
    return [v[0] * s, v[1] * s, v[2] * s]


def vec3_dot(a: list[float], b: list[float]) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def vec3_norm(v: list[float]) -> float:
    return math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])


def vec3_lerp(a: list[float], b: list[float], alpha: float) -> list[float]:
    t = 1.0 - alpha
    return [t * a[0] + alpha * b[0], t * a[1] + alpha * b[1], t * a[2] + alpha * b[2]]


def quat_normalize(q: list[float]) -> list[float]:
    x, y, z, w = q
    n = math.sqrt(x * x + y * y + z * z + w * w)
    if n == 0.0:
        raise ValueError("Zero-norm quaternion")
    return [x / n, y / n, z / n, w / n]


def quat_conj(q: list[float]) -> list[float]:
    return [-q[0], -q[1], -q[2], q[3]]


def quat_mul(a: list[float], b: list[float]) -> list[float]:
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return [
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
        aw * bw - ax * bx - ay * by - az * bz,
    ]


def quat_to_mat3(q: list[float]) -> list[list[float]]:
    x, y, z, w = quat_normalize(q)
    xx, yy, zz = x * x, y * y, z * z
    xy, xz, yz = x * y, x * z, y * z
    wx, wy, wz = w * x, w * y, w * z
    return [
        [1.0 - 2.0 * (yy + zz), 2.0 * (xy - wz), 2.0 * (xz + wy)],
        [2.0 * (xy + wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz - wx)],
        [2.0 * (xz - wy), 2.0 * (yz + wx), 1.0 - 2.0 * (xx + yy)],
    ]


def quat_rotate_vec3(q: list[float], v: list[float]) -> list[float]:
    m = quat_to_mat3(q)
    return [
        m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
        m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
        m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
    ]


def quat_from_axis_angle(axis: list[float], angle_rad: float) -> list[float]:
    n = vec3_norm(axis)
    half = 0.5 * angle_rad
    s = math.sin(half) / n
    return [axis[0] * s, axis[1] * s, axis[2] * s, math.cos(half)]


def quat_slerp_shortest(qa: list[float], qb: list[float], alpha: float) -> list[float]:
    """Shortest-path slerp with normalized lerp fallback when dot > 0.999999."""
    a = quat_normalize(qa)
    b = quat_normalize(qb)
    dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]
    if dot < 0.0:
        b = [-c for c in b]
        dot = -dot
    if dot > 0.999999:
        out = [(1.0 - alpha) * a[i] + alpha * b[i] for i in range(4)]
        return quat_normalize(out)
    dot = min(1.0, max(-1.0, dot))
    theta = math.acos(dot)
    sin_t = math.sin(theta)
    w0 = math.sin((1.0 - alpha) * theta) / sin_t
    w1 = math.sin(alpha * theta) / sin_t
    return quat_normalize([w0 * a[i] + w1 * b[i] for i in range(4)])


def box_max_dist_to_com(
    com: list[float], pos: list[float], quat: list[float], half_extents: list[float]
) -> float:
    """Exact 8-vertex maximum distance from box collider to COM (Spec 8.1)."""
    m = quat_to_mat3(quat)
    hx, hy, hz = half_extents
    max_d2 = 0.0
    for sx in (-hx, hx):
        for sy in (-hy, hy):
            for sz in (-hz, hz):
                px = pos[0] + m[0][0] * sx + m[0][1] * sy + m[0][2] * sz
                py = pos[1] + m[1][0] * sx + m[1][1] * sy + m[1][2] * sz
                pz = pos[2] + m[2][0] * sx + m[2][1] * sy + m[2][2] * sz
                dx, dy, dz = px - com[0], py - com[1], pz - com[2]
                d2 = dx * dx + dy * dy + dz * dz
                if d2 > max_d2:
                    max_d2 = d2
    return math.sqrt(max_d2)


def cylinder_max_dist_to_com(
    com: list[float],
    pos: list[float],
    quat: list[float],
    radius: float,
    length: float,
    local_axis: list[float] | None = None,
) -> float:
    """
    Exact cylinder maximum distance to COM (Spec 8.1):
    sqrt((|a| + L/2)^2 + (b + r)^2)
    where a is axial distance and b is perpendicular distance from center to COM.
    """
    axis_l = local_axis if local_axis is not None else [0.0, 1.0, 0.0]
    u = quat_rotate_vec3(quat, axis_l)
    un = vec3_norm(u)
    u = [u[0] / un, u[1] / un, u[2] / un]
    v = vec3_sub(pos, com)
    a = vec3_dot(v, u)
    v_perp = vec3_sub(v, vec3_scale(u, a))
    b = vec3_norm(v_perp)
    return math.hypot(abs(a) + length / 2.0, b + radius)


def sphere_max_dist_to_com(com: list[float], pos: list[float], radius: float) -> float:
    """Exact sphere maximum distance to COM (Spec 8.1): d + r."""
    return vec3_norm(vec3_sub(pos, com)) + radius


def convex_max_dist_to_com(
    com: list[float], pos: list[float], quat: list[float], vertices: list[list[float]]
) -> float:
    """Exact convex hull maximum vertex distance to COM (Spec 8.1)."""
    m = quat_to_mat3(quat)
    max_d2 = 0.0
    for vx, vy, vz in vertices:
        px = pos[0] + m[0][0] * vx + m[0][1] * vy + m[0][2] * vz
        py = pos[1] + m[1][0] * vx + m[1][1] * vy + m[1][2] * vz
        pz = pos[2] + m[2][0] * vx + m[2][1] * vy + m[2][2] * vz
        dx, dy, dz = px - com[0], py - com[1], pz - com[2]
        d2 = dx * dx + dy * dy + dz * dz
        if d2 > max_d2:
            max_d2 = d2
    return math.sqrt(max_d2)


def collider_max_dist_to_com(com: list[float], col: dict[str, Any]) -> float:
    shape = col["shape"]
    pos = col["pos"]
    quat = col.get("quat", [0.0, 0.0, 0.0, 1.0])
    if shape == "box":
        he = col["halfExtents"] if "halfExtents" in col else [s / 2.0 for s in col["size"]]
        return box_max_dist_to_com(com, pos, quat, he)
    if shape == "cylinder":
        return cylinder_max_dist_to_com(
            com, pos, quat, col["radius"], col["length"], col.get("localAxis")
        )
    if shape == "sphere":
        return sphere_max_dist_to_com(com, pos, col["radius"])
    if shape == "convex":
        return convex_max_dist_to_com(com, pos, quat, col["vertices"])
    raise ValueError(f"Unknown collider shape: {shape}")


def collider_support_interval(col: dict[str, Any], direction: list[float]) -> tuple[float, float]:
    """Exact support [min, max] of a collider along unit world direction d."""
    dn = vec3_norm(direction)
    d = [direction[0] / dn, direction[1] / dn, direction[2] / dn]
    shape = col["shape"]
    pos = col["pos"]
    quat = col.get("quat", [0.0, 0.0, 0.0, 1.0])
    c = vec3_dot(pos, d)

    if shape == "sphere":
        r = col["radius"]
        return (c - r, c + r)
    if shape == "box":
        he = col["halfExtents"] if "halfExtents" in col else [s / 2.0 for s in col["size"]]
        m = quat_to_mat3(quat)
        ext = (
            he[0] * abs(m[0][0] * d[0] + m[1][0] * d[1] + m[2][0] * d[2])
            + he[1] * abs(m[0][1] * d[0] + m[1][1] * d[1] + m[2][1] * d[2])
            + he[2] * abs(m[0][2] * d[0] + m[1][2] * d[1] + m[2][2] * d[2])
        )
        return (c - ext, c + ext)
    if shape == "cylinder":
        axis_l = col.get("localAxis", [0.0, 1.0, 0.0])
        u = quat_rotate_vec3(quat, axis_l)
        un = vec3_norm(u)
        u = [u[0] / un, u[1] / un, u[2] / un]
        cos_t = min(1.0, abs(vec3_dot(u, d)))
        sin_t = math.sqrt(max(0.0, 1.0 - cos_t * cos_t))
        ext = (col["length"] / 2.0) * cos_t + col["radius"] * sin_t
        return (c - ext, c + ext)
    if shape == "convex":
        m = quat_to_mat3(quat)
        lo = float("inf")
        hi = float("-inf")
        for vx, vy, vz in col["vertices"]:
            px = pos[0] + m[0][0] * vx + m[0][1] * vy + m[0][2] * vz
            py = pos[1] + m[1][0] * vx + m[1][1] * vy + m[1][2] * vz
            pz = pos[2] + m[2][0] * vx + m[2][1] * vy + m[2][2] * vz
            proj = px * d[0] + py * d[1] + pz * d[2]
            if proj < lo:
                lo = proj
            if proj > hi:
                hi = proj
        return (lo, hi)
    raise ValueError(f"Unknown collider shape: {shape}")


def evaluate_envelope_and_support(
    com: list[float],
    colliders: list[dict[str, Any]],
    radius_limit: float = ENVELOPE_RADIUS_M,
    tol: float = ENVELOPE_TOL_M,
    half_width: float = COURSE_HALF_WIDTH_M,
    width_margin: float = WIDTH_OOB_MARGIN_M,
) -> dict[str, Any]:
    """Compute aggregate envelope max distance and world X / S(-Z) support bounds."""
    max_dist = 0.0
    min_x, max_x = float("inf"), float("-inf")
    min_s, max_s = float("inf"), float("-inf")
    for col in colliders:
        d = collider_max_dist_to_com(com, col)
        if d > max_dist:
            max_dist = d
        x0, x1 = collider_support_interval(col, [1.0, 0.0, 0.0])
        s0, s1 = collider_support_interval(col, [0.0, 0.0, -1.0])
        min_x = min(min_x, x0)
        max_x = max(max_x, x1)
        min_s = min(min_s, s0)
        max_s = max(max_s, s1)
    return {
        "maxDistM": max_dist,
        "envelopeViolated": max_dist > radius_limit + tol,
        "supportX": [min_x, max_x],
        "supportS": [min_s, max_s],
        "widthOutOfBounds": (min_x < -(half_width + width_margin)) or (max_x > (half_width + width_margin)),
    }


# ===========================================================================
# 4. Scoring & 5-Key Lexicographic Ranking (Spec Sections 8.3, 9.1)
# ===========================================================================
DEFAULT_T_REF_S = 6.0
DEFAULT_E_REF_J = 3500.0
DEFAULT_C_MAX_CR = 1000.0

NORMAL_TERMINATION_REASONS = frozenset({"FINISHED", "TIME_LIMIT", "OUT_OF_BOUNDS", "ENVELOPE_LIMIT"})
ABNORMAL_TERMINATION_REASONS = frozenset({"INVALID_DESIGN", "SIM_NUMERICAL_FAILURE", "VM_ERROR", "HOST_ABORT"})


def compute_score(
    progress: float,
    finished: bool,
    time_s: float,
    energy_j: float,
    cost_cr: float,
    t_ref: float = DEFAULT_T_REF_S,
    e_ref: float = DEFAULT_E_REF_J,
    c_max: float = DEFAULT_C_MAX_CR,
) -> float:
    """
    Exact Spec 8.3 score formula:
      40*P + F*30*T_ref/(T_ref+T) + F*20*E_ref/(E_ref+E) + F*10*(1 - C/C_max)
    clamped to [0, 100].
    """
    if t_ref <= 0.0 or e_ref <= 0.0 or c_max <= 0.0:
        raise ValueError("Reference constants must be strictly positive")
    if time_s < 0.0 or energy_j < 0.0:
        raise ValueError("time_s and energy_j must be non-negative")
    f = 1.0 if finished else 0.0
    progress_pts = 40.0 * progress
    speed_pts = f * 30.0 * t_ref / (t_ref + time_s)
    energy_pts = f * 20.0 * e_ref / (e_ref + energy_j)
    cost_pts = f * 10.0 * (1.0 - cost_cr / c_max)
    raw = progress_pts + speed_pts + energy_pts + cost_pts
    return max(0.0, min(100.0, raw))


def summarize_submission_for_ranking(
    submission: dict[str, Any], expected_course_count: int = 5
) -> dict[str, Any]:
    """
    Evaluate whether a submission is HELD or eligible, and compute its 5-key
    lexicographic ranking vector (Spec 8.3).
    """
    sid = submission["id"]
    results = submission.get("results", [])

    if len(results) != expected_course_count:
        return {"id": sid, "held": True, "reason": "MISSING_COURSES", "key": None}

    for r in results:
        if r.get("reason") not in NORMAL_TERMINATION_REASONS or r.get("untested", False):
            return {"id": sid, "held": True, "reason": r.get("reason", "UNTESTED"), "key": None}

    finish_count = sum(1 for r in results if r["reason"] == "FINISHED")
    mean_score = sum(float(r["score"]) for r in results) / expected_course_count
    mean_progress = sum(float(r["progress"]) for r in results) / expected_course_count

    if finish_count == expected_course_count:
        total_time_s = sum(float(r["timeS"]) for r in results)
        total_energy_j = sum(float(r["energyJ"]) for r in results)
    else:
        total_time_s = 0.0
        total_energy_j = 0.0

    # Key sorted ascending: negate descending metrics so smaller tuple = better rank
    sort_key = (
        -finish_count,
        -mean_score,
        -mean_progress,
        total_time_s,
        total_energy_j,
    )
    return {
        "id": sid,
        "held": False,
        "finishCount": finish_count,
        "meanScore": mean_score,
        "meanProgress": mean_progress,
        "totalTimeS": total_time_s,
        "totalEnergyJ": total_energy_j,
        "key": sort_key,
    }


def rank_submissions(
    submissions: list[dict[str, Any]], expected_course_count: int = 5
) -> dict[str, Any]:
    """
    Rank submissions using Spec 8.3 5-key lexicographic comparator with HELD exclusion.
    Returns ranked entries (with 1-based tie-aware rank) and held IDs.
    """
    summaries = [summarize_submission_for_ranking(s, expected_course_count) for s in submissions]
    eligible = [s for s in summaries if not s["held"]]
    held = [s["id"] for s in summaries if s["held"]]

    eligible.sort(key=lambda s: s["key"])

    ranked: list[dict[str, Any]] = []
    prev_key = None
    prev_rank = 0
    for idx, item in enumerate(eligible):
        rank = prev_rank if (prev_key is not None and item["key"] == prev_key) else (idx + 1)
        prev_key = item["key"]
        prev_rank = rank
        ranked.append({
            "rank": rank,
            "id": item["id"],
            "finishCount": item["finishCount"],
            "meanScore": item["meanScore"],
            "meanProgress": item["meanProgress"],
            "totalTimeS": item["totalTimeS"],
            "totalEnergyJ": item["totalEnergyJ"],
        })

    return {"ranked": ranked, "held": held}


# ===========================================================================
# 5. FORGE-STATE-1 Tag 1–7 Binary Framing & SHA-256 (Spec 9.1 & state-layout-p1.json)
# ===========================================================================
STATE_MAGIC = b"FORGE-STATE-1\x00"
STATE_HEADER_BYTES = 211


def _pack_f64(val: float) -> bytes:
    f = float(val)
    if not math.isfinite(f):
        raise ValueError(f"Non-finite f64 in FORGE-STATE-1: {val!r}")
    if f == 0.0:
        f = 0.0  # normalize -0.0 -> +0.0
    return struct.pack("<d", f)


def _sign_canonicalize_quat_no_quant(qx: float, qy: float, qz: float, qw: float) -> tuple[float, float, float, float]:
    """
    Spec 9.1 / state-layout-p1.json quaternion rule for stateDigest:
    Sign-canonicalize only (first non-zero in w, x, y, z order made positive;
    NO grid quantization), normalize -0.0 -> +0.0.
    """
    vals = [0.0 if float(c) == 0.0 else float(c) for c in (qx, qy, qz, qw)]
    for c in vals:
        if not math.isfinite(c):
            raise ValueError(f"Non-finite quaternion component: {c!r}")
    x, y, z, w = vals
    flip = False
    for c in (w, x, y, z):
        if c != 0.0:
            if c < 0.0:
                flip = True
            break
    if flip:
        x, y, z, w = -x, -y, -z, -w
    return (
        0.0 if x == 0.0 else x,
        0.0 if y == 0.0 else y,
        0.0 if z == 0.0 else z,
        0.0 if w == 0.0 else w,
    )


def _parse_bytes32(hex_str: str) -> bytes:
    raw = bytes.fromhex(hex_str)
    if len(raw) != 32:
        raise ValueError(f"Expected 32-byte hex hash, got {len(raw)} bytes")
    return raw


def _pack_section(tag: int, payload: bytes) -> bytes:
    return struct.pack("<HI", tag, len(payload)) + payload


def encode_forge_state_v1(state: dict[str, Any]) -> bytes:
    """
    Encode a complete FORGE-STATE-1 binary frame (211-byte header + Tags 1..7)
    strictly following docs/p1/state-layout-p1.json.
    """
    hdr = state["header"]
    phase_val = hdr["phase"]
    if isinstance(phase_val, str):
        phase_u8 = 0 if phase_val == "SETTLING" else 1 if phase_val == "COMPETITION" else -1
        if phase_u8 < 0:
            raise ValueError(f"Unknown phase string: {phase_val!r}")
    else:
        phase_u8 = int(phase_val)
        if phase_u8 not in (0, 1):
            raise ValueError(f"Invalid phase u8: {phase_u8}")

    out = bytearray()
    out += STATE_MAGIC
    for hash_key in ("physicsHash", "rulesetHash", "catalogHash", "engineHash", "courseHash", "simCoreHash"):
        out += _parse_bytes32(hdr[hash_key])
    out += struct.pack("<BI", phase_u8, int(hdr["tick"]))
    assert len(out) == STATE_HEADER_BYTES, f"Header length {len(out)} != {STATE_HEADER_BYTES}"

    # Tag 1: bodies (u32 count + count * 105 bytes)
    bodies = state.get("bodies", [])
    t1 = bytearray(struct.pack("<I", len(bodies)))
    for b in bodies:
        for v in (b["positionX"], b["positionY"], b["positionZ"]):
            t1 += _pack_f64(v)
        rx, ry, rz, rw = _sign_canonicalize_quat_no_quant(
            b["rotationX"], b["rotationY"], b["rotationZ"], b["rotationW"]
        )
        for v in (rx, ry, rz, rw):
            t1 += _pack_f64(v)
        for v in (b["linvelX"], b["linvelY"], b["linvelZ"], b["angvelX"], b["angvelY"], b["angvelZ"]):
            t1 += _pack_f64(v)
        t1 += struct.pack("<B", 1 if b["isSleeping"] else 0)
    out += _pack_section(1, bytes(t1))

    # Tag 2: joints (u32 count + count * 24 bytes)
    joints = state.get("joints", [])
    t2 = bytearray(struct.pack("<I", len(joints)))
    for j in joints:
        t2 += _pack_f64(j["positionOrAngle"])
        t2 += _pack_f64(j["velocity"])
        t2 += _pack_f64(j["unwrappedAngle"])
    out += _pack_section(2, bytes(t2))

    # Tag 3: power_and_actuators (base 20 bytes + actCount * 24 bytes)
    power = state["power"]
    acts = power.get("actuators", [])
    t3 = bytearray()
    t3 += _pack_f64(power["batteryRemainingJ"])
    t3 += _pack_f64(power["cumulativeEnergyJ"])
    t3 += struct.pack("<I", len(acts))
    for a in acts:
        t3 += _pack_f64(a["command"])
        t3 += _pack_f64(a["actualCurrentA"])
        t3 += _pack_f64(a["passiveBrake"])
    out += _pack_section(3, bytes(t3))

    # Tag 4: controller_vm (base 28 bytes + regCount*8 + actCount*16)
    vm = state["vm"]
    regs = vm.get("registers", [])
    vm_acts = vm.get("actuatorOutputs", [])
    diag_flags = int(vm["lastTickDiagFlags"])
    if diag_flags & ~15:
        raise ValueError(f"Invalid lastTickDiagFlags: {diag_flags}")
    dc = vm["cumulativeDiagCounts"]
    t4 = bytearray(struct.pack("<I", len(regs)))
    for r in regs:
        t4 += struct.pack("<q", int(r))
    t4 += struct.pack("<I", len(vm_acts))
    for a in vm_acts:
        t4 += struct.pack("<qq", int(a["drive"]), int(a["brake"]))
    t4 += struct.pack(
        "<IIIII",
        diag_flags,
        int(dc["divZero"]),
        int(dc["modDomain"]),
        int(dc["sqrtDomain"]),
        int(dc["saturated"]),
    )
    out += _pack_section(4, bytes(t4))

    # Tag 5: contacts (u32 count + count * 2 bytes)
    contacts = state.get("contacts", [])
    t5 = bytearray(struct.pack("<I", len(contacts)))
    for c in contacts:
        t5 += struct.pack("<BB", 1 if c["latchedContact"] else 0, 1 if c["contactNow"] else 0)
    out += _pack_section(5, bytes(t5))

    # Tag 6: course_progress_and_rules (base 38 bytes + utf8 len)
    prog = state["progress"]
    reason_bytes = str(prog["terminationReason"]).encode("utf-8")
    t6 = bytearray()
    t6 += _pack_f64(prog["progressDistanceM"])
    t6 += _pack_f64(prog["originM"])
    t6 += _pack_f64(prog["maxProjectionM"])
    t6 += struct.pack(
        "<iBIBI",
        int(prog["confirmedGateIndex"]),
        1 if prog["pendingGate"] else 0,
        int(prog["outOfBoundsTicks"]),
        1 if prog["envelopeViolated"] else 0,
        len(reason_bytes),
    )
    t6 += reason_bytes
    out += _pack_section(6, bytes(t6))

    # Tag 7: extension_state (raw bytes)
    ext = state.get("extension", b"")
    if isinstance(ext, str):
        ext_bytes = bytes.fromhex(ext) if ext else b""
    elif isinstance(ext, (bytes, bytearray)):
        ext_bytes = bytes(ext)
    elif isinstance(ext, list):
        ext_bytes = bytes(ext)
    else:
        raise TypeError(f"Unsupported extension_state type: {type(ext).__name__}")
    out += _pack_section(7, ext_bytes)

    return bytes(out)


def compute_state_digest_v1(state: dict[str, Any]) -> tuple[str, int]:
    """Return (sha256_hex, total_byte_length) for FORGE-STATE-1."""
    raw = encode_forge_state_v1(state)
    return hashlib.sha256(raw).hexdigest(), len(raw)


# ===========================================================================
# 6. Replay v2 CRC32, Size Budget & Continuous-Hinge Twist Interpolation (Spec 9.2, 10.4)
# ===========================================================================
REPLAY_MAX_BYTES_32MIB = 32 * 1024 * 1024  # 33,554,432 bytes
REPLAY_CHUNK_HEADER_BYTES = 8  # u32 snapshotCount + u32 reservedZero (0)


def crc32_ieee(data: bytes) -> int:
    """IEEE 802.3 CRC32 (unsigned 32-bit)."""
    return zlib.crc32(data) & U32_MASK


def align8(n: int) -> int:
    """Round n up to next 8-byte boundary."""
    return ((n + 7) // 8) * 8


def replay_snapshot_byte_size(body_count: int, continuous_joint_count: int) -> int:
    """
    Spec 9.2 / 10.4 8-byte aligned Replay v2 snapshot stride:
      align8(4 + bodyCount * 28) + continuousJointCount * 8
    where the leading 4 bytes are `u32 tick`, followed by `bodyCount * 28` pose bytes
    zero-padded as a unit to an 8-byte boundary, followed by `continuousJointCount * 8`
    float64 angles. Always 0 mod 8 so every snapshot's float64 array is 8-byte aligned.
    """
    return align8(4 + body_count * 28) + continuous_joint_count * 8


def replay_chunk_raw_byte_size(
    snapshot_count: int,
    body_count: int,
    continuous_joint_count: int,
) -> int:
    """
    Raw (uncompressed) byte length of a Replay v2 chunk:
      8-byte header (u32 snapshotCount + u32 reservedZero = 0)
      + snapshotCount * (align8(4 + bodyCount * 28) + continuousJointCount * 8).
    """
    return REPLAY_CHUNK_HEADER_BYTES + snapshot_count * replay_snapshot_byte_size(
        body_count, continuous_joint_count
    )


def replay_payload_byte_size(
    body_count: int,
    continuous_joint_count: int,
    hz: int,
    duration_s: int,
    include_tick0: bool = False,
) -> dict[str, int]:
    pose_per_snap = align8(4 + body_count * 28)
    angle_per_snap = continuous_joint_count * 8
    snap_bytes = pose_per_snap + angle_per_snap
    snap_count = hz * duration_s + (1 if include_tick0 else 0)
    return {
        "snapshotCount": snap_count,
        "bytesPerSnapshot": snap_bytes,
        "poseBytes": snap_count * pose_per_snap,
        "angleBytes": snap_count * angle_per_snap,
        "totalBytes": snap_count * snap_bytes,
    }


def transform_mul(
    t1: tuple[list[float], list[float]], t2: tuple[list[float], list[float]]
) -> tuple[list[float], list[float]]:
    p1, q1 = t1
    p2, q2 = t2
    return (vec3_add(p1, quat_rotate_vec3(q1, p2)), quat_normalize(quat_mul(q1, q2)))


def transform_inv(t: tuple[list[float], list[float]]) -> tuple[list[float], list[float]]:
    p, q = t
    qc = quat_conj(quat_normalize(q))
    neg_p = [-p[0], -p[1], -p[2]]
    return (quat_rotate_vec3(qc, neg_p), qc)


def rot_x_transform(theta_rad: float) -> tuple[list[float], list[float]]:
    half = 0.5 * theta_rad
    return ([0.0, 0.0, 0.0], [math.sin(half), 0.0, 0.0, math.cos(half)])


def interpolate_continuous_hinge_child(
    parent_a: tuple[list[float], list[float]],
    parent_b: tuple[list[float], list[float]],
    child_a: tuple[list[float], list[float]],
    child_b: tuple[list[float], list[float]],
    joint_frame_a: tuple[list[float], list[float]],
    joint_frame_b: tuple[list[float], list[float]],
    theta_a: float,
    theta_b: float,
    alpha: float,
    parent_render: tuple[list[float], list[float]] | None = None,
) -> tuple[list[float], list[float]]:
    """
    Spec 10.4 continuous-hinge tree twist interpolation:
      D = RotX(theta)^-1 * A^-1 * T_parent^-1 * T_child * B
      theta_render = theta_A + alpha * (theta_B - theta_A)
      D_render = (lerp(D_A.p, D_B.p, alpha), slerp_shortest(D_A.q, D_B.q, alpha))
      T_child(render) = T_parent(render) * A * RotX(theta_render) * D_render * B^-1
    """
    a_clamped = max(0.0, min(1.0, float(alpha)))
    if parent_render is None:
        parent_render = (
            vec3_lerp(parent_a[0], parent_b[0], a_clamped),
            quat_slerp_shortest(parent_a[1], parent_b[1], a_clamped),
        )

    a_inv = transform_inv(joint_frame_a)
    b_inv = transform_inv(joint_frame_b)

    def error_transform(
        t_parent: tuple[list[float], list[float]],
        t_child: tuple[list[float], list[float]],
        theta: float,
    ) -> tuple[list[float], list[float]]:
        t = transform_mul(rot_x_transform(-theta), a_inv)
        t = transform_mul(t, transform_inv(t_parent))
        t = transform_mul(t, t_child)
        t = transform_mul(t, joint_frame_b)
        return t

    d_a = error_transform(parent_a, child_a, theta_a)
    d_b = error_transform(parent_b, child_b, theta_b)
    d_render = (
        vec3_lerp(d_a[0], d_b[0], a_clamped),
        quat_slerp_shortest(d_a[1], d_b[1], a_clamped),
    )

    theta_render = theta_a + a_clamped * (theta_b - theta_a)
    t_out = transform_mul(parent_render, joint_frame_a)
    t_out = transform_mul(t_out, rot_x_transform(theta_render))
    t_out = transform_mul(t_out, d_render)
    t_out = transform_mul(t_out, b_inv)
    return t_out


def quat_angular_distance_rad(qa: list[float], qb: list[float]) -> float:
    a = quat_normalize(qa)
    b = quat_normalize(qb)
    dot = abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3])
    dot = min(1.0, dot)
    return 2.0 * math.acos(dot)


# ===========================================================================
# 7. Self-Test Suite
# ===========================================================================
def run_self_test() -> dict[str, Any]:
    checks: dict[str, str] = {}

    # --- 1. PRNG checks ---
    try:
        mix_seed32(0)
        raise AssertionError("mix_seed32(0) must raise ValueError")
    except ValueError:
        pass
    assert _fmix32_raw(0) == MIX_ZERO_FALLBACK, "fmix32(0) fallback must be 0x6d2b79f5"

    rng1 = XorShift32(1)
    rng1_dup = XorShift32(1)
    seq1 = [rng1.next_u32() for _ in range(16)]
    seq1_dup = [rng1_dup.next_u32() for _ in range(16)]
    assert seq1 == seq1_dup, "PRNG must be deterministic"
    assert all(1 <= v <= U32_MASK for v in seq1), "xorshift32 outputs must be in [1, 2^32-1]"
    assert len(set(seq1)) == 16, "xorshift32 outputs should not repeat immediately"

    rng_r = XorShift32(42)
    draws = [rng_r.next_int(-100, 100) for _ in range(500)]
    assert all(-100 <= v <= 100 for v in draws), "next_int out of bounds"
    assert min(draws) < -50 and max(draws) > 50, "next_int range coverage sanity"
    checks["prng"] = "PASS"

    # --- 2. practice-01 & 5-Course Procedural Generator ---
    practice = build_practice_01()
    h = practice["terrainHeightsMm"]
    assert len(h) == 881
    assert h[0] == 0 and h[70] == 0  # s=0m, s=3.5m
    # At s=4.0m (idx 80): ds=0.5m, h = (2/6)*0.25/2 = 1/24 m = 41.666... mm -> 42 mm
    assert h[80] == 42, f"Expected 42 mm at s=4.0m, got {h[80]}"
    # At s=4.5m (idx 90): 2/12 m = 166.666... mm -> 167 mm
    assert h[90] == 167, f"Expected 167 mm at s=4.5m, got {h[90]}"
    # At s=7.0m (idx 140): exact midpoint 1000 mm
    assert h[140] == 1000, f"Expected 1000 mm at s=7.0m, got {h[140]}"
    # At s=10.0m (idx 200): 2000 - 41.666... = 1958.333... -> 1958 mm
    assert h[200] == 1958, f"Expected 1958 mm at s=10.0m, got {h[200]}"
    # Plateau s=10.5..13.5m (idx 210..270): 2000 mm
    assert all(h[i] == 2000 for i in range(210, 271))
    # Symmetry: ascent [3.5..10.5] mirrors descent [13.5..20.5]
    for k in range(141):  # 7.0m span = 140 steps
        assert h[70 + k] == h[410 - k], f"Asymmetry at offset {k}: {h[70+k]} vs {h[410-k]}"
    assert all(h[i] == 0 for i in range(410, 881))
    assert practice["meshCheck"]["triangleCount"] == 1760
    assert practice["meshCheck"]["allUpward"] is True
    assert len(practice["obstacles"]) == 8
    assert len(practice["gates"]) == 7

    # Check 8-vertex convex hull geometry for r1..r3
    for obs in practice["obstacles"]:
        if obs["type"] == "convex":
            assert len(obs["vertices"]) == 8
            ys = [v[1] for v in obs["vertices"]]
            assert min(ys) == obs["ground"] and abs(max(ys) - (obs["ground"] + obs["h"])) < 1e-12

    # Generate 5 courses for calibration seeds (1, 2, 3) and validation seeds (101, 102, 103)
    for seed in (1, 2, 3, 101, 102, 103):
        cset = generate_five_courses(seed)
        assert [c["id"] for c in cset] == ["hill", "step", "grip", "offset", "mixed"]
        for c, spec in zip(cset, FIVE_COURSE_SPECS):
            assert spec["H_mm"][0] <= c["plateauHMm"] <= spec["H_mm"][1]
            assert spec["step_h_mm"][0] <= c["stepHMm"] <= spec["step_h_mm"][1]
            assert spec["B_pct"][0] <= c["bPct"] <= spec["B_pct"][1]
            assert spec["R_pct"][0] <= c["rPct"] <= spec["R_pct"][1]
            assert c["meshCheck"]["allUpward"] is True
        # Material assignments check
        assert terrain_material_at_segment("grip", 4.0) == "wet"
        assert terrain_material_at_segment("grip", 19.95) == "wet"
        assert terrain_material_at_segment("grip", 20.0) == "gravel"
        assert terrain_material_at_segment("mixed", 10.0) == "rock"
        assert terrain_material_at_segment("mixed", 14.0) == "wet"
        assert terrain_material_at_segment("mixed", 20.0) == "gravel"
    checks["course_generator"] = "PASS"

    # --- 3. Dynamic Envelope & Support Geometry ---
    # Box at origin, size 1x2x3 -> half (0.5, 1.0, 1.5), dist to origin = sqrt(0.25+1+2.25) = sqrt(3.5)
    d_box = box_max_dist_to_com([0.0, 0.0, 0.0], [0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [0.5, 1.0, 1.5])
    assert abs(d_box - math.sqrt(3.5)) < 1e-12
    # Rotation invariance of envelope around COM
    q_rot = quat_from_axis_angle([1.0, 2.0, 3.0], 1.234)
    d_box_rot = box_max_dist_to_com([0.0, 0.0, 0.0], [0.0, 0.0, 0.0], q_rot, [0.5, 1.0, 1.5])
    assert abs(d_box_rot - d_box) < 1e-12
    # Cylinder: center at (0.3, 0.4, 0), axis Y, r=0.2, L=0.6 -> a=0.4, b=0.3 -> sqrt(0.7^2 + 0.5^2)
    d_cyl = cylinder_max_dist_to_com([0.0, 0.0, 0.0], [0.3, 0.4, 0.0], [0.0, 0.0, 0.0, 1.0], 0.2, 0.6)
    assert abs(d_cyl - math.hypot(0.7, 0.5)) < 1e-12
    # Sphere: center at (1, 0, 0), r=0.5 -> 1.5
    d_sph = sphere_max_dist_to_com([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], 0.5)
    assert abs(d_sph - 1.5) < 1e-12
    # Support X and S check
    ev = evaluate_envelope_and_support(
        [0.0, 0.5, -2.0],
        [
            {"shape": "box", "pos": [0.0, 0.5, -2.0], "quat": [0.0, 0.0, 0.0, 1.0], "halfExtents": [0.5, 0.2, 0.4]},
            {"shape": "sphere", "pos": [1.8, 0.5, -2.5], "radius": 0.25},
        ],
    )
    assert ev["envelopeViolated"] is True  # sphere dist = hypot(1.8, 0.5) + 0.25 > 1.751
    assert abs(ev["supportX"][0] - (-0.5)) < 1e-12 and abs(ev["supportX"][1] - 2.05) < 1e-12
    assert ev["widthOutOfBounds"] is True  # 2.05 > 2.01
    assert abs(ev["supportS"][0] - 1.6) < 1e-12 and abs(ev["supportS"][1] - 2.75) < 1e-12
    checks["envelope_and_support"] = "PASS"

    # --- 4. Scoring & Lexicographic Ranking ---
    # Spec 9.1 worked example: T=60s, E=12000J, C=430cr -> 52.94340175953079...
    worked = compute_score(progress=1.0, finished=True, time_s=60.0, energy_j=12000.0, cost_cr=430.0)
    expected_worked = 40.0 + 30.0 * 6.0 / 66.0 + 20.0 * 3500.0 / 15500.0 + 10.0 * (1.0 - 430.0 / 1000.0)
    assert abs(worked - expected_worked) < 1e-12
    assert abs(worked - 52.943401759531) < 1e-11, f"Worked example mismatch: {worked}"

    # Monotonicity & non-saturation checks
    assert compute_score(1.0, True, 1.0, 3500.0, 500.0) > compute_score(1.0, True, 2.0, 3500.0, 500.0)
    assert compute_score(1.0, True, 6.0, 500.0, 500.0) > compute_score(1.0, True, 6.0, 1000.0, 500.0)
    assert compute_score(1.0, True, 6.0, 3500.0, 100.0) > compute_score(1.0, True, 6.0, 3500.0, 200.0)
    # Finished > 40 > DNF
    assert compute_score(1.0, True, 120.0, 1_000_000.0, 1000.0) > 40.0
    assert compute_score(1.0 - 1e-9, False, 0.0, 0.0, 0.0) < 40.0

    # 5-key lexicographic ranking with HELD exclusion
    def mk_run(reason: str, score: float, prog: float, t: float, e: float) -> dict[str, Any]:
        return {"reason": reason, "score": score, "progress": prog, "timeS": t, "energyJ": e}

    subs = [
        {"id": "held_err", "results": [mk_run("FINISHED", 90.0, 1.0, 5.0, 1000.0)] * 4 + [mk_run("VM_ERROR", 0.0, 0.0, 0.0, 0.0)]},
        {"id": "dnf4",     "results": [mk_run("FINISHED", 95.0, 1.0, 4.0, 1000.0)] * 4 + [mk_run("TIME_LIMIT", 39.0, 0.975, 120.0, 5000.0)]},
        {"id": "fin5_slow","results": [mk_run("FINISHED", 60.0, 1.0, 20.0, 5000.0)] * 5},
        {"id": "fin5_tieA","results": [mk_run("FINISHED", 75.0, 1.0, 10.0, 3000.0)] * 5},
        {"id": "fin5_tieB","results": [mk_run("FINISHED", 75.0, 1.0, 10.0, 3000.0)] * 5},
        {"id": "fin5_eff", "results": [mk_run("FINISHED", 75.0, 1.0, 10.0, 2500.0)] * 5},
    ]
    ranked_res = rank_submissions(subs)
    assert ranked_res["held"] == ["held_err"]
    assert [r["id"] for r in ranked_res["ranked"]] == ["fin5_eff", "fin5_tieA", "fin5_tieB", "fin5_slow", "dnf4"]
    assert [r["rank"] for r in ranked_res["ranked"]] == [1, 2, 2, 4, 5]
    checks["scoring_and_ranking"] = "PASS"

    # --- 5. FORGE-STATE-1 Tag 1-7 Binary Framing & SHA-256 ---
    h0 = "00" * 32
    sample_state = {
        "header": {
            "physicsHash": h0, "rulesetHash": h0, "catalogHash": h0,
            "engineHash": h0, "courseHash": h0, "simCoreHash": h0,
            "phase": "COMPETITION", "tick": 120,
        },
        "bodies": [{
            "positionX": -0.0, "positionY": 0.5, "positionZ": -2.0,
            "rotationX": 0.0, "rotationY": 0.0, "rotationZ": 0.0, "rotationW": -1.0,
            "linvelX": 0.0, "linvelY": -0.0, "linvelZ": -1.5,
            "angvelX": 0.0, "angvelY": 0.0, "angvelZ": 0.0,
            "isSleeping": False,
        }],
        "joints": [{"positionOrAngle": 1.25, "velocity": 0.5, "unwrappedAngle": 7.533185307179586}],
        "power": {
            "batteryRemainingJ": 350000.0, "cumulativeEnergyJ": 10000.0,
            "actuators": [{"command": 0.75, "actualCurrentA": 12.5, "passiveBrake": 0.0}],
        },
        "vm": {
            "registers": [1000000, -500000],
            "actuatorOutputs": [{"drive": 750000, "brake": 0}],
            "lastTickDiagFlags": 0,
            "cumulativeDiagCounts": {"divZero": 0, "modDomain": 0, "sqrtDomain": 0, "saturated": 0},
        },
        "contacts": [{"latchedContact": True, "contactNow": False}],
        "progress": {
            "progressDistanceM": 12.5, "originM": 2.0, "maxProjectionM": 14.5,
            "confirmedGateIndex": 2, "pendingGate": False, "outOfBoundsTicks": 0,
            "envelopeViolated": False, "terminationReason": "",
        },
        "extension": b"",
    }
    digest_a, size_a = compute_state_digest_v1(sample_state)
    # Expected byte length:
    # Header: 211
    # Tag 1: 6 + 4 + 1*105 = 115
    # Tag 2: 6 + 4 + 1*24  = 34
    # Tag 3: 6 + 20 + 1*24 = 50
    # Tag 4: 6 + 28 + 2*8 + 1*16 = 66
    # Tag 5: 6 + 4 + 1*2   = 12
    # Tag 6: 6 + 38 + 0    = 44
    # Tag 7: 6 + 0         = 6
    # Total = 538 bytes
    assert size_a == 538, f"Expected 538 bytes, got {size_a}"
    # Verify q -> -q and -0.0 -> +0.0 invariance
    sample_state_b = json.loads(json.dumps({**sample_state, "extension": ""}))
    sample_state_b["bodies"][0]["positionX"] = 0.0
    sample_state_b["bodies"][0]["linvelY"] = 0.0
    sample_state_b["bodies"][0]["rotationW"] = 1.0
    digest_b, size_b = compute_state_digest_v1(sample_state_b)
    assert digest_a == digest_b and size_a == size_b, "stateDigest must normalize -0.0 and q -> -q"
    checks["forge_state_v1"] = "PASS"

    # --- 6. Replay v2 CRC32, Size Budget & Continuous-Hinge Twist Interpolation ---
    assert crc32_ieee(b"123456789") == 0xCBF43926, "IEEE 802.3 CRC32 check vector failed"
    budget_120 = replay_payload_byte_size(48, 47, 30, 120, include_tick0=False)
    assert budget_120["poseBytes"] == 4_867_200
    assert budget_120["angleBytes"] == 1_353_600
    assert budget_120["totalBytes"] == 6_220_800
    assert budget_120["bytesPerSnapshot"] == 1_728
    budget_120_t0 = replay_payload_byte_size(48, 47, 30, 120, include_tick0=True)
    assert budget_120_t0["totalBytes"] == 6_220_800 + 1_728

    budget_600 = replay_payload_byte_size(48, 47, 30, 600, include_tick0=False)
    assert budget_600["totalBytes"] == 31_104_000
    assert budget_600["totalBytes"] < REPLAY_MAX_BYTES_32MIB

    # Verify 8-byte alignment for every snapshot (even & odd) across odd & even body counts
    for bc, jc in ((1, 1), (2, 1), (3, 4), (48, 47)):
        stride = replay_snapshot_byte_size(bc, jc)
        assert stride % 8 == 0, f"Snapshot stride {stride} not 8-byte aligned for ({bc}, {jc})"
        pose_block = align8(4 + bc * 28)
        assert pose_block % 8 == 0
        for snap_idx in range(4):
            f64_offset = REPLAY_CHUNK_HEADER_BYTES + snap_idx * stride + pose_block
            assert f64_offset % 8 == 0, f"float64 offset {f64_offset} misaligned at snap {snap_idx}"
        assert replay_chunk_raw_byte_size(60, bc, jc) == REPLAY_CHUNK_HEADER_BYTES + 60 * stride

    # Continuous-hinge twist interpolation checks: exact at alpha=0/1 and ±240°/400°/1200° continuity
    parent_a = ([0.0, 0.5, -1.0], quat_from_axis_angle([0.0, 1.0, 0.0], 0.2))
    parent_b = ([1.0, 0.5, -2.0], quat_from_axis_angle([0.0, 1.0, 0.0], 0.4))
    joint_a = ([0.35, -0.1, 0.0], [0.0, 0.0, 0.0, 1.0])
    joint_b = ([0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0])
    # Small residual compliance transform D_err
    d_err_a = ([0.001, -0.002, 0.0005], quat_from_axis_angle([0.0, 1.0, 0.0], 0.01))
    d_err_b = ([-0.001, 0.001, 0.0002], quat_from_axis_angle([0.0, 0.0, 1.0], -0.01))

    for deg in (240.0, -240.0, 400.0, 1200.0):
        th_a = 0.0
        th_b = math.radians(deg)
        child_a = transform_mul(transform_mul(transform_mul(parent_a, joint_a), rot_x_transform(th_a)), d_err_a)
        child_b = transform_mul(transform_mul(transform_mul(parent_b, joint_b if False else joint_a), rot_x_transform(th_b)), d_err_b)

        # Exact endpoint recovery at alpha=0 and alpha=1
        c0 = interpolate_continuous_hinge_child(parent_a, parent_b, child_a, child_b, joint_a, joint_b, th_a, th_b, 0.0)
        c1 = interpolate_continuous_hinge_child(parent_a, parent_b, child_a, child_b, joint_a, joint_b, th_a, th_b, 1.0)
        assert vec3_norm(vec3_sub(c0[0], child_a[0])) < 1e-12
        assert quat_angular_distance_rad(c0[1], child_a[1]) < 1e-12
        assert vec3_norm(vec3_sub(c1[0], child_b[0])) < 1e-12
        assert quat_angular_distance_rad(c1[1], child_b[1]) < 1e-12

        # Continuity check: 20 steps across [0, 1], verify total angular travel matches |deg|
        steps = 40
        prev_q = c0[1]
        accum_rad = 0.0
        for s_idx in range(1, steps + 1):
            a = s_idx / steps
            ci = interpolate_continuous_hinge_child(parent_a, parent_b, child_a, child_b, joint_a, joint_b, th_a, th_b, a)
            step_ang = quat_angular_distance_rad(prev_q, ci[1])
            assert step_ang < math.pi / 2.0, f"Discontinuity detected for {deg} deg at step {s_idx}"
            accum_rad += step_ang
            prev_q = ci[1]
        # Total accumulated angle must be close to |th_b - th_a| (within parent yaw + small D_err)
        assert abs(accum_rad - abs(th_b - th_a)) < 0.35, (
            f"Continuous twist travel mismatch for {deg} deg: got {math.degrees(accum_rad):.2f} deg"
        )
    checks["replay_and_twist"] = "PASS"

    return {
        "oracleVersion": "p3-1.0",
        "specVersion": "v1.3",
        "status": "PASS",
        "checks": checks,
        "summary": {
            "practice01Samples": len(h),
            "practice01MidHeightMm": h[140],
            "workedScore": worked,
            "sampleStateDigestSha256": digest_a,
            "sampleStateByteLength": size_a,
            "replay120sBytes": budget_120["totalBytes"],
            "replay600sBytes": budget_600["totalBytes"],
            "replayCapBytes": REPLAY_MAX_BYTES_32MIB,
        },
    }


# ===========================================================================
# 8. Cross-Verification Mode (--verify-json <path>)
# ===========================================================================
def verify_json_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """
    Independently recompute every value in a TS-exported JSON payload and
    assert bit-exact / tolerance-strict agreement.
    """
    verified_counts: dict[str, int] = {}
    errors: list[str] = []

    # 1. PRNG
    if "prng" in payload:
        count = 0
        for i, case in enumerate(payload["prng"]):
            seed = case["seed"]
            if case.get("expectError"):
                try:
                    mix_seed32(seed)
                    errors.append(f"prng[{i}]: expected error for seed={seed}, got success")
                except ValueError:
                    count += 1
                continue
            rng = XorShift32(seed)
            if "mixedSeed" in case and rng.state != case["mixedSeed"]:
                errors.append(f"prng[{i}]: mixedSeed mismatch: oracle={rng.state} vs ts={case['mixedSeed']}")
            for j, exp_u32 in enumerate(case.get("u32Draws", [])):
                got = rng.next_u32()
                if got != exp_u32:
                    errors.append(f"prng[{i}].u32Draws[{j}]: oracle={got} vs ts={exp_u32}")
            for j, draw in enumerate(case.get("intDraws", [])):
                got = rng.next_int(draw["lo"], draw["hi"])
                if got != draw["expected"]:
                    errors.append(
                        f"prng[{i}].intDraws[{j}] [{draw['lo']},{draw['hi']}]: oracle={got} vs ts={draw['expected']}"
                    )
            count += 1
        verified_counts["prng"] = count

    # 2. Courses
    if "courses" in payload:
        count = 0
        courses_sec = payload["courses"]
        if "practice01" in courses_sec:
            p01 = build_practice_01()
            ts_p01 = courses_sec["practice01"]
            if "terrainHeightsMm" in ts_p01:
                if ts_p01["terrainHeightsMm"] != p01["terrainHeightsMm"]:
                    diffs = [
                        (k, p01["terrainHeightsMm"][k], ts_p01["terrainHeightsMm"][k])
                        for k in range(min(len(p01["terrainHeightsMm"]), len(ts_p01["terrainHeightsMm"])))
                        if p01["terrainHeightsMm"][k] != ts_p01["terrainHeightsMm"][k]
                    ]
                    errors.append(f"practice01.terrainHeightsMm mismatch (first 5): {diffs[:5]}")
            if "obstacles" in ts_p01:
                by_id = {o["id"]: o for o in p01["obstacles"]}
                for obs in ts_p01["obstacles"]:
                    ref = by_id.get(obs["id"])
                    if ref is None:
                        errors.append(f"practice01: unknown obstacle {obs['id']}")
                        continue
                    for key in ("xMm", "sMm", "wMm", "dMm", "hMm", "groundMm"):
                        if key in obs and obs[key] != ref[key]:
                            errors.append(f"practice01.obstacle[{obs['id']}].{key}: oracle={ref[key]} vs ts={obs[key]}")
            count += 1

        for s_idx, gset in enumerate(courses_sec.get("generatedSets", [])):
            ref_courses = generate_five_courses(gset["seed"])
            ts_courses = gset["courses"]
            if len(ts_courses) != len(ref_courses):
                errors.append(f"generatedSets[{s_idx}]: expected 5 courses, got {len(ts_courses)}")
                continue
            for ref_c, ts_c in zip(ref_courses, ts_courses):
                cid = ref_c["id"]
                if ts_c.get("id") != cid:
                    errors.append(f"generatedSets[{s_idx}]: course id mismatch oracle={cid} vs ts={ts_c.get('id')}")
                for k in ("plateauHMm", "stepHMm", "bPct", "rPct"):
                    if k in ts_c and ts_c[k] != ref_c[k]:
                        errors.append(f"generatedSets[{s_idx}].{cid}.{k}: oracle={ref_c[k]} vs ts={ts_c[k]}")
                if "xJittersMm" in ts_c and ts_c["xJittersMm"] != ref_c["xJittersMm"]:
                    errors.append(
                        f"generatedSets[{s_idx}].{cid}.xJittersMm: oracle={ref_c['xJittersMm']} vs ts={ts_c['xJittersMm']}"
                    )
                if "terrainHeightsMm" in ts_c and ts_c["terrainHeightsMm"] != ref_c["terrainHeightsMm"]:
                    errors.append(f"generatedSets[{s_idx}].{cid}.terrainHeightsMm mismatch")
            count += 1
        verified_counts["courses"] = count

    # 3. Envelope & Support
    if "envelope" in payload:
        count = 0
        for i, case in enumerate(payload["envelope"]):
            res = evaluate_envelope_and_support(case["com"], case["colliders"])
            if "expectedMaxDist" in case and abs(res["maxDistM"] - case["expectedMaxDist"]) > 1e-9:
                errors.append(f"envelope[{i}].maxDistM: oracle={res['maxDistM']} vs ts={case['expectedMaxDist']}")
            if "expectedViolated" in case and res["envelopeViolated"] != case["expectedViolated"]:
                errors.append(f"envelope[{i}].violated: oracle={res['envelopeViolated']} vs ts={case['expectedViolated']}")
            if "expectedSupportX" in case:
                for k in (0, 1):
                    if abs(res["supportX"][k] - case["expectedSupportX"][k]) > 1e-9:
                        errors.append(f"envelope[{i}].supportX[{k}]: oracle={res['supportX'][k]} vs ts={case['expectedSupportX'][k]}")
            if "expectedSupportS" in case:
                for k in (0, 1):
                    if abs(res["supportS"][k] - case["expectedSupportS"][k]) > 1e-9:
                        errors.append(f"envelope[{i}].supportS[{k}]: oracle={res['supportS'][k]} vs ts={case['expectedSupportS'][k]}")
            count += 1
        verified_counts["envelope"] = count

    # 4. Scoring & Ranking
    if "scoring" in payload:
        count = 0
        sc = payload["scoring"]
        for i, case in enumerate(sc.get("cases", [])):
            got = compute_score(
                progress=case["progress"],
                finished=case["finished"],
                time_s=case["timeS"],
                energy_j=case["energyJ"],
                cost_cr=case["costCr"],
                t_ref=case.get("tRef", DEFAULT_T_REF_S),
                e_ref=case.get("eRef", DEFAULT_E_REF_J),
                c_max=case.get("cMax", DEFAULT_C_MAX_CR),
            )
            if abs(got - case["expectedScore"]) > 1e-12:
                errors.append(f"scoring.cases[{i}]: oracle={got:.15g} vs ts={case['expectedScore']:.15g}")
            count += 1
        if "ranking" in sc:
            rk = sc["ranking"]
            res = rank_submissions(rk["submissions"])
            got_order = [r["id"] for r in res["ranked"]]
            if "expectedOrder" in rk and got_order != rk["expectedOrder"]:
                errors.append(f"scoring.ranking.order: oracle={got_order} vs ts={rk['expectedOrder']}")
            if "expectedHeld" in rk and sorted(res["held"]) != sorted(rk["expectedHeld"]):
                errors.append(f"scoring.ranking.held: oracle={res['held']} vs ts={rk['expectedHeld']}")
            count += 1
        verified_counts["scoring"] = count

    # 5. FORGE-STATE-1 Digests
    if "stateDigests" in payload:
        count = 0
        for i, case in enumerate(payload["stateDigests"]):
            got_hex, got_len = compute_state_digest_v1(case["input"])
            if got_hex.lower() != str(case["expectedHex"]).lower():
                errors.append(f"stateDigests[{i}].hex: oracle={got_hex} vs ts={case['expectedHex']}")
            if "expectedByteLength" in case and got_len != case["expectedByteLength"]:
                errors.append(f"stateDigests[{i}].byteLength: oracle={got_len} vs ts={case['expectedByteLength']}")
            count += 1
        verified_counts["stateDigests"] = count

    # 6. Replay v2 CRC32, SHA-256, Size Budgets, Twist Interpolation
    if "replays" in payload:
        count = 0
        rep = payload["replays"]
        for i, case in enumerate(rep.get("crc32Cases", [])):
            raw = base64.b64decode(case["dataBase64"]) if "dataBase64" in case else bytes.fromhex(case["dataHex"])
            got = crc32_ieee(raw)
            if got != case["expectedCrc32"]:
                errors.append(f"replays.crc32[{i}]: oracle={got:#010x} vs ts={case['expectedCrc32']:#010x}")
            count += 1
        for i, case in enumerate(rep.get("sha256Cases", [])):
            raw = base64.b64decode(case["dataBase64"]) if "dataBase64" in case else bytes.fromhex(case["dataHex"])
            got = hashlib.sha256(raw).hexdigest()
            if got.lower() != str(case["expectedSha256"]).lower():
                errors.append(f"replays.sha256[{i}]: oracle={got} vs ts={case['expectedSha256']}")
            count += 1
        for i, case in enumerate(rep.get("sizeBudgets", [])):
            got = replay_payload_byte_size(
                case["bodyCount"],
                case["continuousJointCount"],
                case["hz"],
                case["durationS"],
                case.get("includeTick0", False),
            )["totalBytes"]
            if got != case["expectedBytes"]:
                errors.append(f"replays.sizeBudgets[{i}]: oracle={got} vs ts={case['expectedBytes']}")
            count += 1
        for i, case in enumerate(rep.get("twistInterpolation", [])):
            pos, quat = interpolate_continuous_hinge_child(
                (case["parentA"]["pos"], case["parentA"]["quat"]),
                (case["parentB"]["pos"], case["parentB"]["quat"]),
                (case["childA"]["pos"], case["childA"]["quat"]),
                (case["childB"]["pos"], case["childB"]["quat"]),
                (case["jointA"]["pos"], case["jointA"]["quat"]),
                (case["jointB"]["pos"], case["jointB"]["quat"]),
                case["thetaA"],
                case["thetaB"],
                case["alpha"],
            )
            if vec3_norm(vec3_sub(pos, case["expectedChildPos"])) > 1e-9:
                errors.append(f"replays.twist[{i}].pos: oracle={pos} vs ts={case['expectedChildPos']}")
            if quat_angular_distance_rad(quat, case["expectedChildQuat"]) > 1e-9:
                errors.append(f"replays.twist[{i}].quat: oracle={quat} vs ts={case['expectedChildQuat']}")
            count += 1
        verified_counts["replays"] = count

    return {
        "status": "PASS" if not errors else "FAIL",
        "verifiedCounts": verified_counts,
        "errors": errors,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="FORGE ARENA P3 Independent Python Oracle")
    parser.add_argument("--self-test", action="store_true", help="Run all internal spec self-checks")
    parser.add_argument("--verify-json", type=str, default=None, help="Verify TS-exported JSON payload")
    args = parser.parse_args()

    if not args.self_test and not args.verify_json:
        args.self_test = True

    overall_ok = True
    output: dict[str, Any] = {}

    if args.self_test:
        try:
            st = run_self_test()
            output["selfTest"] = st
        except Exception as exc:
            overall_ok = False
            output["selfTest"] = {"status": "FAIL", "error": repr(exc)}

    if args.verify_json:
        try:
            payload = json.loads(Path(args.verify_json).read_text(encoding="utf-8"))
            vr = verify_json_payload(payload)
            output["verifyJson"] = vr
            if vr["status"] != "PASS":
                overall_ok = False
        except Exception as exc:
            overall_ok = False
            output["verifyJson"] = {"status": "FAIL", "error": repr(exc)}

    print(json.dumps(output, indent=2, ensure_ascii=False))
    return 0 if overall_ok else 1


if __name__ == "__main__":
    sys.exit(main())
