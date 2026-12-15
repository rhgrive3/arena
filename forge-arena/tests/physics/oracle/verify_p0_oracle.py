#!/usr/bin/env python3
"""
Unified Analytical Python Oracle & Anti-Fabrication Verifier for FORGE ARENA P0
Compliant with Design Spec v1.3 Sections 2.1, 5, 6.2, 6.2.5, 10.3, and 14.2.

Zero-side-effect CLI:
  --self-test            Run all 7 analytical oracle sections and print JSON to stdout (writes NO files).
  --verify <report.json> Strictly verify a P0 browser report JSON (all 15 required gates) or PR #6 bench
                         JSON against independent Python analytical physics & Spec v1.3 tolerances.
                         NEVER trusts "PASS" strings alone; rejects missing/duplicate/NOT_RUN/UNKNOWN/FAIL
                         gates, non-finite metrics, cross-field inconsistencies, and out-of-tolerance values.
  --out <path>           Explicitly write output JSON to <path> (rejects /tmp paths).
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

import numpy as np

try:
    from scipy.integrate import solve_ivp as _scipy_solve_ivp
    HAS_SCIPY = True
except ImportError:
    _scipy_solve_ivp = None
    HAS_SCIPY = False

# =============================================================================
# Spec v1.3 Constants
# =============================================================================
G_STD = 9.80665
G_WRONG = 9.5
SUBSTEP_DT = 1.0 / 240.0
OUTER_DT = 1.0 / 120.0
W_CLAMP_188_5 = 60.0 * math.pi  # 188.49555921538757 rad/s

FRICTION_MACHINE: Dict[str, float] = {
    "rubber": 0.95,
    "metal": 0.35,
    "polymer": 0.30,
}
FRICTION_TERRAIN: Dict[str, float] = {
    "asphalt": 0.85,
    "gravel": 0.55,
    "wet": 0.35,
    "rock": 0.75,
}
ALL_VALID_MU_GEOM: Tuple[float, ...] = tuple(
    math.sqrt(mu_m * mu_t)
    for mu_m in FRICTION_MACHINE.values()
    for mu_t in FRICTION_TERRAIN.values()
)

MOTORS: Dict[str, Dict[str, float]] = {
    "M200": {"R": 0.70, "Kt": 0.0382, "Ke": 0.0382, "tau_max": 0.8, "P_rated": 200.0},
    "M400": {"R": 0.35, "Kt": 0.0382, "Ke": 0.0382, "tau_max": 1.6, "P_rated": 400.0},
}
V_NOM = 24.0
V_LIM = 23.998
COMPUTER_POWER_W = 2.0
P_BLEND_W = 1.0
BISECTION_ITERS = 24
GEAR_EFFICIENCIES: Dict[int, float] = {
    1: 0.95,
    3: 0.92,
    5: 0.90,
    10: 0.87,
    20: 0.82,
}

REQUIRED_BROWSER_GATES: Tuple[str, ...] = (
    "PH01",
    "PH02",
    "PH04",
    "PH05",
    "PH06",
    "PH14",
    "PROBE_TRIMESH",
    "PROBE_BRAKE",
    "PROBE_CHECKPOINT",
    "PROBE_IMPLICIT_DRIVE",
    "PROBE_CCD_STEP",
    "PROBE_ANGVEL_CLAMP",
    "PROBE_WORKER_POOL",
    "CF01",
    "PERF_P0",
)

REQUIRED_PR6_GATES: Tuple[str, ...] = (
    "PH01",
    "PH02",
    "PH04",
    "PH05",
    "PH06",
    "PH14_MAX_SCALE_48_160",
    "CF01_DETERMINISM_10X",
    "P0-IMPLICIT-DRIVE-POC",
)


# =============================================================================
# Helper math & inspection utilities
# =============================================================================
def _is_finite_number(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val))


def _check_all_finite(obj: Any, path: str = "") -> List[str]:
    """Recursively find any non-finite numbers (NaN, Inf, -Inf) in a JSON-like structure."""
    bad: List[str] = []
    if isinstance(obj, bool) or obj is None or isinstance(obj, str):
        return bad
    if isinstance(obj, (int, float)):
        if not math.isfinite(float(obj)):
            bad.append(f"{path or '<root>'}: {obj!r}")
        return bad
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            sub = f"{path}.{k}" if path else str(k)
            bad.extend(_check_all_finite(v, sub))
        return bad
    if isinstance(obj, (list, tuple)):
        for i, v in enumerate(obj):
            sub = f"{path}[{i}]"
            bad.extend(_check_all_finite(v, sub))
        return bad
    return bad


def _get_num(metrics: Mapping[str, Any], *candidate_keys: str) -> Optional[float]:
    for k in candidate_keys:
        if k in metrics and _is_finite_number(metrics[k]):
            return float(metrics[k])
    return None


def _get_bool(metrics: Mapping[str, Any], *candidate_keys: str) -> Optional[bool]:
    for k in candidate_keys:
        if k in metrics and isinstance(metrics[k], bool):
            return metrics[k]
    return None


def _get_str(metrics: Mapping[str, Any], *candidate_keys: str) -> Optional[str]:
    for k in candidate_keys:
        if k in metrics and isinstance(metrics[k], str) and len(metrics[k].strip()) > 0:
            return metrics[k].strip()
    return None


def _is_hex(val: Optional[str], min_len: int = 8, exact_len: Optional[int] = None) -> bool:
    if val is None:
        return False
    if exact_len is not None and len(val) != exact_len:
        return False
    if len(val) < min_len:
        return False
    return all(ch in "0123456789abcdefABCDEF" for ch in val)


def _rot_z(theta_rad: float) -> np.ndarray:
    c = math.cos(theta_rad)
    s = math.sin(theta_rad)
    return np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)


def _box_inertia(m: float, sx: float, sy: float, sz: float) -> np.ndarray:
    k = m / 12.0
    return np.diag([k * (sy * sy + sz * sz), k * (sx * sx + sz * sz), k * (sx * sx + sy * sy)])


def _cylinder_x_inertia(m: float, length: float, radius: float, inner_radius: float = 0.0) -> np.ndarray:
    r2 = radius * radius + inner_radius * inner_radius
    ix = 0.5 * m * r2
    iyz = (m / 12.0) * (3.0 * r2 + length * length)
    return np.diag([ix, iyz, iyz])


def _sphere_inertia(m: float, r: float) -> np.ndarray:
    v = 0.4 * m * r * r
    return np.diag([v, v, v])


def _parallel_axis(I_local: np.ndarray, m: float, d: np.ndarray) -> np.ndarray:
    d2 = float(np.dot(d, d))
    return I_local + m * (d2 * np.eye(3) - np.outer(d, d))


def _quat_mul(q1: np.ndarray, q2: np.ndarray) -> np.ndarray:
    """Quaternion multiplication in [x, y, z, w] order."""
    x1, y1, z1, w1 = q1
    x2, y2, z2, w2 = q2
    return np.array([
        w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2,
        w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
        w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2,
        w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2,
    ], dtype=np.float64)


def _quat_to_mat3(q: np.ndarray) -> np.ndarray:
    """Convert unit quaternion [x, y, z, w] to 3x3 rotation matrix."""
    x, y, z, w = q / np.linalg.norm(q)
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ], dtype=np.float64)


# =============================================================================
# Section 1: PH01 — Freefall (K=1 & K=8 + TGS-Soft 0.3s + g=9.5 negative)
# =============================================================================
def compute_ph01() -> Dict[str, Any]:
    y0 = 10.0
    t_total = 1.0

    def semi_implicit_euler(g: float, dt: float, steps: int, y_init: float = y0) -> Tuple[float, float]:
        v_n = -g * dt * steps
        y_n = y_init - g * (dt * dt) * (steps * (steps + 1) / 2.0)
        return y_n, v_n

    y_cont = y0 - 0.5 * G_STD * (t_total ** 2)
    v_cont = -G_STD * t_total

    y_k1, v_k1 = semi_implicit_euler(G_STD, OUTER_DT, 120)
    y_k8, v_k8 = semi_implicit_euler(G_STD, SUBSTEP_DT, 240)

    y_wrong, v_wrong = semi_implicit_euler(G_WRONG, SUBSTEP_DT, 240)
    wrong_err_vs_k8 = abs(y_wrong - y_k8)
    wrong_err_vs_cont = abs(y_wrong - y_cont)

    # TGS-Soft K=8 at t = 0.3 s (matching browser PH01 & PR #6 60/120/240/480 Hz)
    t_03 = 0.3
    k_tgs = 8
    tgs_cases: Dict[str, Dict[str, float]] = {}
    for hz in (60, 120, 240, 480):
        dt_hz = 1.0 / hz
        n_eff = int(round(t_03 * hz)) * k_tgs
        dt_eff = dt_hz / k_tgs
        y_disc, v_disc = semi_implicit_euler(G_STD, dt_eff, n_eff, y_init=1.0)
        y_c03 = 1.0 - 0.5 * G_STD * (t_03 ** 2)
        pos_lag_m = abs(y_disc - y_c03)
        tgs_cases[f"{hz}Hz"] = {
            "dt_s": dt_hz,
            "pos_err_vs_cont_m": pos_lag_m,
            "pos_err_vs_cont_cm": pos_lag_m * 100.0,
            "y_discrete_m": y_disc,
            "v_discrete_mps": v_disc,
        }

    neg_vel_err_03 = abs((G_STD - G_WRONG) * t_03)  # 0.091995 m/s
    y_std_03, _ = semi_implicit_euler(G_STD, SUBSTEP_DT / k_tgs, 72 * k_tgs, y_init=1.0)
    y_wrg_03, _ = semi_implicit_euler(G_WRONG, SUBSTEP_DT / k_tgs, 72 * k_tgs, y_init=1.0)
    neg_pos_diff_03_m = abs(y_wrg_03 - y_std_03)

    passed = (
        abs(y_k8 - (y_cont - 0.5 * G_STD * SUBSTEP_DT * t_total)) < 1e-12
        and abs(v_k8 - v_cont) < 1e-12
        and wrong_err_vs_k8 > 0.15
        and wrong_err_vs_cont > 0.10
    )

    return {
        "status": "PASS" if passed else "FAIL",
        "g_std": G_STD,
        "g_wrong": G_WRONG,
        "continuous": {"y_1s": y_cont, "v_1s": v_cont},
        "K1_120Hz": {"dt": OUTER_DT, "steps": 120, "y_1s": y_k1, "v_1s": v_k1, "err_vs_cont": abs(y_k1 - y_cont)},
        "K8_240Hz": {"dt": SUBSTEP_DT, "steps": 240, "y_1s": y_k8, "v_1s": v_k8, "err_vs_cont": abs(y_k8 - y_cont)},
        "tgs_k8_0_3s": tgs_cases,
        "negative_g9_5": {
            "y_1s": y_wrong,
            "v_1s": v_wrong,
            "err_vs_K8": wrong_err_vs_k8,
            "err_vs_cont": wrong_err_vs_cont,
            "vel_err_at_0_3s_mps": neg_vel_err_03,
            "pos_diff_at_0_3s_m": neg_pos_diff_03_m,
            "rejected_at_1mm_tol": wrong_err_vs_k8 > 0.001,
        },
    }


# =============================================================================
# Section 2: PH02 — Mass, Inertia & Torque-Free Precession (Vector L)
# =============================================================================
def compute_ph02() -> Dict[str, Any]:
    theta = math.radians(30.0)
    R30 = _rot_z(theta)
    comp_a_m, comp_a_pos_local = 2.0, np.array([0.0, 0.0, 0.0])
    comp_b_m, comp_b_pos_local = 1.5, np.array([0.4, 0.25, 0.0])
    I_a_local = _box_inertia(comp_a_m, 0.6, 0.2, 0.2)
    I_b_local = _box_inertia(comp_b_m, 0.2, 0.5, 0.2)

    pos_a = R30 @ comp_a_pos_local
    pos_b = R30 @ comp_b_pos_local
    total_m = comp_a_m + comp_b_m
    com = (comp_a_m * pos_a + comp_b_m * pos_b) / total_m

    I_a_rot = R30 @ I_a_local @ R30.T
    I_b_rot = R30 @ I_b_local @ R30.T
    I_total = _parallel_axis(I_a_rot, comp_a_m, pos_a - com) + _parallel_axis(I_b_rot, comp_b_m, pos_b - com)

    eigvals, eigvecs = np.linalg.eigh(I_total)
    if np.linalg.det(eigvecs) < 0:
        eigvecs[:, 2] *= -1.0
    I_recon = eigvecs @ np.diag(eigvals) @ eigvecs.T
    rel_frob_lshape = float(np.linalg.norm(I_recon - I_total, "fro") / np.linalg.norm(I_total, "fro"))

    I_w140 = _cylinder_x_inertia(0.85, 0.08, 0.14)
    I_w210 = _cylinder_x_inertia(1.80, 0.11, 0.21)
    I_sphere = _sphere_inertia(2.0, 0.25)

    eps = 1e-10
    I_near_deg = R30 @ np.diag([0.05, 0.05 + eps, 0.08]) @ R30.T
    ev_nd, Q_nd = np.linalg.eigh(I_near_deg)
    rel_frob_nd = float(np.linalg.norm(Q_nd @ np.diag(ev_nd) @ Q_nd.T - I_near_deg, "fro") / np.linalg.norm(I_near_deg, "fro"))

    I_prec = np.array([0.04, 0.07, 0.11], dtype=np.float64)
    omega0 = np.array([3.0, 2.0, 1.5], dtype=np.float64)
    q0 = np.array([0.0, 0.0, 0.0, 1.0], dtype=np.float64)

    def rhs(_t: float, y: np.ndarray) -> np.ndarray:
        q = y[:4]
        w = y[4:7]
        q_norm = q / np.linalg.norm(q)
        dq = 0.5 * _quat_mul(q_norm, np.array([w[0], w[1], w[2], 0.0]))
        Iw = I_prec * w
        dw = -np.cross(w, Iw) / I_prec
        return np.concatenate([dq, dw])

    y_init = np.concatenate([q0, omega0])
    t_end = 1.0
    if HAS_SCIPY and _scipy_solve_ivp is not None:
        sol = _scipy_solve_ivp(rhs, (0.0, t_end), y_init, method="RK45", rtol=1e-12, atol=1e-14)
        y_end = sol.y[:, -1]
        integrator = "scipy_RK45"
    else:
        y_cur = y_init.copy()
        dt_rk = t_end / 2000.0
        for step_i in range(2000):
            t_cur = step_i * dt_rk
            k1 = rhs(t_cur, y_cur)
            k2 = rhs(t_cur + 0.5 * dt_rk, y_cur + 0.5 * dt_rk * k1)
            k3 = rhs(t_cur + 0.5 * dt_rk, y_cur + 0.5 * dt_rk * k2)
            k4 = rhs(t_cur + dt_rk, y_cur + dt_rk * k3)
            y_cur = y_cur + (dt_rk / 6.0) * (k1 + 2 * k2 + 2 * k3 + k4)
            y_cur[:4] /= np.linalg.norm(y_cur[:4])
        y_end = y_cur
        integrator = "rk4_fallback"

    R0 = _quat_to_mat3(q0)
    R_end = _quat_to_mat3(y_end[:4])
    w_end = y_end[4:7]

    L0_world = R0 @ (I_prec * omega0)
    L_end_world = R_end @ (I_prec * w_end)
    vec_L_rel_err = float(np.linalg.norm(L_end_world - L0_world) / np.linalg.norm(L0_world))

    T0 = 0.5 * float(np.dot(omega0, I_prec * omega0))
    T_end = 0.5 * float(np.dot(w_end, I_prec * w_end))
    T_rel_err = abs(T_end - T0) / T0

    w140_flat_wheel_ok = bool(I_w140[0, 0] > I_w140[1, 1] and abs(I_w140[1, 1] - I_w140[2, 2]) < 1e-15)

    passed = (
        rel_frob_lshape < 1e-12
        and rel_frob_nd < 1e-12
        and w140_flat_wheel_ok
        and vec_L_rel_err < 1e-9
        and T_rel_err < 1e-9
    )

    return {
        "status": "PASS" if passed else "FAIL",
        "l_shape_30deg": {
            "total_mass": total_m,
            "com": com.tolist(),
            "principal_inertia": eigvals.tolist(),
            "rel_frob_err": rel_frob_lshape,
        },
        "w140_cylinderX": {
            "mass": 0.85,
            "Ix": float(I_w140[0, 0]),
            "Iy": float(I_w140[1, 1]),
            "Iz": float(I_w140[2, 2]),
            "is_flat_wheel_Ix_gt_Iy": w140_flat_wheel_ok,
        },
        "w210_cylinderX": {
            "mass": 1.80,
            "Ix": float(I_w210[0, 0]),
            "Iy": float(I_w210[1, 1]),
            "Iz": float(I_w210[2, 2]),
        },
        "sphere": {"mass": 2.0, "radius": 0.25, "I_diag": float(I_sphere[0, 0])},
        "near_degenerate_eps": {"eps": eps, "eigenvalues": ev_nd.tolist(), "rel_frob_err": rel_frob_nd},
        "torque_free_precession": {
            "integrator": integrator,
            "L0_world": L0_world.tolist(),
            "L_end_world": L_end_world.tolist(),
            "vector_L_rel_err": vec_L_rel_err,
            "T0": T0,
            "T_end": T_end,
            "T_rel_err": T_rel_err,
        },
    }


# =============================================================================
# Section 3: PH04 — Friction Slope (All 12 pairs + Combine-Rule Discrimination)
# =============================================================================
def compute_ph04() -> Dict[str, Any]:
    pairs: List[Dict[str, Any]] = []
    pairs_by_key: Dict[str, Dict[str, Any]] = {}
    max_mul_vs_avg_diff = 0.0
    max_mul_vs_min_diff = 0.0
    max_mul_vs_max_diff = 0.0

    for m_name, mu_m in FRICTION_MACHINE.items():
        for t_name, mu_t in FRICTION_TERRAIN.items():
            c_m = math.sqrt(mu_m)
            c_t = math.sqrt(mu_t)
            mu_mul = c_m * c_t
            mu_avg = 0.5 * (c_m + c_t)
            mu_min = min(c_m, c_t)
            mu_max = max(c_m, c_t)
            theta_crit_deg = math.degrees(math.atan(mu_mul))
            theta_slide_rad = math.radians(theta_crit_deg + 2.0)
            slide_accel = G_STD * (math.sin(theta_slide_rad) - mu_mul * math.cos(theta_slide_rad))

            max_mul_vs_avg_diff = max(max_mul_vs_avg_diff, abs(mu_mul - mu_avg))
            max_mul_vs_min_diff = max(max_mul_vs_min_diff, abs(mu_mul - mu_min))
            max_mul_vs_max_diff = max(max_mul_vs_max_diff, abs(mu_mul - mu_max))

            rec = {
                "pair": f"{m_name}_on_{t_name}",
                "mu_machine": mu_m,
                "mu_terrain": mu_t,
                "stored_sqrt_m": c_m,
                "stored_sqrt_t": c_t,
                "mu_eff_multiply": mu_mul,
                "critical_angle_deg": theta_crit_deg,
                "slide_accel_plus2deg_mps2": slide_accel,
                "mu_if_average": mu_avg,
                "mu_if_min": mu_min,
                "mu_if_max": mu_max,
            }
            pairs.append(rec)
            pairs_by_key[f"{m_name}-{t_name}"] = rec

    combine_rule_discriminated = (
        len(pairs) == 12
        and max_mul_vs_avg_diff > 0.02
        and max_mul_vs_min_diff > 0.10
        and max_mul_vs_max_diff > 0.10
    )

    return {
        "status": "PASS" if combine_rule_discriminated else "FAIL",
        "pair_count": len(pairs),
        "pairs": pairs,
        "pairs_by_key": pairs_by_key,
        "combine_rule_discrimination": {
            "max_abs_diff_multiply_vs_average": max_mul_vs_avg_diff,
            "max_abs_diff_multiply_vs_min": max_mul_vs_min_diff,
            "max_abs_diff_multiply_vs_max": max_mul_vs_max_diff,
            "discriminated": combine_rule_discriminated,
        },
    }


# =============================================================================
# Section 4: PH05 — Isolated Collision (1D + 3D Oblique + Static)
# =============================================================================
def compute_ph05() -> Dict[str, Any]:
    m1, m2 = 2.0, 3.0
    v1_0, v2_0 = 4.0, -1.0
    cases_1d: List[Dict[str, Any]] = []
    ok_1d = True
    for e in (0.05, 0.5, 1.0):
        v_rel = v1_0 - v2_0
        j_n = -(1.0 + e) * v_rel / (1.0 / m1 + 1.0 / m2)
        v1_1 = v1_0 + j_n / m1
        v2_1 = v2_0 - j_n / m2
        p0 = m1 * v1_0 + m2 * v2_0
        p1 = m1 * v1_1 + m2 * v2_1
        ke0 = 0.5 * m1 * v1_0 ** 2 + 0.5 * m2 * v2_0 ** 2
        ke1 = 0.5 * m1 * v1_1 ** 2 + 0.5 * m2 * v2_1 ** 2
        p_err = abs(p1 - p0)
        if p_err > 1e-12 or ke1 > ke0 + 1e-12:
            ok_1d = False
        cases_1d.append({
            "restitution": e,
            "impulse_n": j_n,
            "v1_after": v1_1,
            "v2_after": v2_1,
            "momentum_err": p_err,
            "ke_before": ke0,
            "ke_after": ke1,
            "ke_loss": ke0 - ke1,
        })

    # PR #6 Case A reference (m1=2, m2=1, v1=4, v2=0, e=0.05)
    j_a = -(1.0 + 0.05) * (4.0 - 0.0) / (1.0 / 2.0 + 1.0 / 1.0)
    case_a_v1_x = 4.0 + j_a / 2.0
    case_a_v2_x = 0.0 - j_a / 1.0

    m_ball = 1.5
    v_in = np.array([3.0, -4.0, 1.0], dtype=np.float64)
    n_hat = np.array([0.0, 1.0, 0.0], dtype=np.float64)
    e_oblique = 0.05
    mu_oblique = 0.40
    v_n = float(np.dot(v_in, n_hat))
    j_n_ob = -(1.0 + e_oblique) * v_n * m_ball
    v_t = v_in - v_n * n_hat
    v_t_norm = float(np.linalg.norm(v_t))
    t_hat = v_t / v_t_norm if v_t_norm > 0 else np.zeros(3)
    j_t_mag = min(mu_oblique * j_n_ob, m_ball * v_t_norm)
    v_out = v_in + (j_n_ob * n_hat - j_t_mag * t_hat) / m_ball
    cone_ok = j_t_mag <= mu_oblique * j_n_ob + 1e-12

    m_static = 2.5
    normal_force_static = m_static * G_STD

    passed = ok_1d and cone_ok and abs(normal_force_static - 2.5 * G_STD) < 1e-12
    return {
        "status": "PASS" if passed else "FAIL",
        "collision_1d": cases_1d,
        "caseA_m2_m1_e0_05": {"v1_after_x": case_a_v1_x, "v2_after_x": case_a_v2_x},
        "collision_3d_oblique": {
            "v_in": v_in.tolist(),
            "v_out": v_out.tolist(),
            "j_n": j_n_ob,
            "j_t_mag": j_t_mag,
            "friction_cone_max": mu_oblique * j_n_ob,
            "within_cone": cone_ok,
        },
        "static_equilibrium": {
            "mass": m_static,
            "normal_force_N": normal_force_static,
        },
    }


# =============================================================================
# Section 5: SEC6_2 — Motor Model, Bisection (24 vs 80), 4xM400 Bus, No-Regen, Blend
# =============================================================================
def _motor_eval(motor_name: str, cmd: float, omega_m: float, v_bus: float = V_NOM) -> Dict[str, float]:
    m = MOTORS[motor_name]
    R, Kt, Ke, tau_max, P_rated = m["R"], m["Kt"], m["Ke"], m["tau_max"], m["P_rated"]
    P_lim = P_rated - 0.02

    v_cmd = max(-V_LIM, min(V_LIM, cmd * v_bus))
    emf = Ke * omega_m
    i_raw = (v_cmd - emf) / R
    i_max = tau_max / Kt
    i_clamped = max(-i_max, min(i_max, i_raw))
    v_eff = emf + i_clamped * R
    p_elec = v_eff * i_clamped

    if p_elec > P_lim and v_eff != 0.0:
        sign_i = 1.0 if i_clamped >= 0 else -1.0
        disc = emf * emf + 4.0 * R * P_lim
        i_cap = (-emf + sign_i * math.sqrt(max(0.0, disc))) / (2.0 * R)
        i_clamped = i_cap
        v_eff = emf + i_clamped * R
        p_elec = v_eff * i_clamped

    tau_m = Kt * i_clamped
    return {"v_eff": v_eff, "i": i_clamped, "tau_m": tau_m, "p_elec": p_elec}


def _solve_bus_scale(
    motor_specs: Sequence[Tuple[str, float, float]],
    p_cap_total: float,
    iters: int,
) -> Dict[str, Any]:
    p_avail = max(0.0, p_cap_total - COMPUTER_POWER_W)

    def bus_load(alpha: float) -> float:
        total = 0.0
        for name, cmd, omega_m in motor_specs:
            ev = _motor_eval(name, alpha * cmd, omega_m)
            total += max(0.0, ev["p_elec"])
        return total

    load_at_1 = bus_load(1.0)
    if load_at_1 <= p_avail:
        return {"alpha": 1.0, "bus_load_W": load_at_1, "capped": False}

    lo, hi = 0.0, 1.0
    for _ in range(iters):
        mid = 0.5 * (lo + hi)
        if bus_load(mid) <= p_avail:
            lo = mid
        else:
            hi = mid
    return {"alpha": lo, "bus_load_W": bus_load(lo), "capped": True}


def compute_sec6_2() -> Dict[str, Any]:
    m200_stall = _motor_eval("M200", 1.0, 0.0)
    m400_stall = _motor_eval("M400", 1.0, 0.0)

    fleet_high = [("M400", 1.0, 260.0)] * 4
    res_2kw_24 = _solve_bus_scale(fleet_high, 2000.0, BISECTION_ITERS)
    res_1kw_24 = _solve_bus_scale(fleet_high, 1000.0, BISECTION_ITERS)
    res_1kw_80 = _solve_bus_scale(fleet_high, 1000.0, 80)
    bisection_diff = abs(res_1kw_24["alpha"] - res_1kw_80["alpha"])

    regen_ev = _motor_eval("M400", 0.0, 400.0)
    mixed_fleet = [
        ("M400", 1.0, 260.0),
        ("M400", 1.0, 260.0),
        ("M400", 0.0, 400.0),
        ("M400", 0.0, 400.0),
    ]
    motoring_only_fleet = [
        ("M400", 1.0, 260.0),
        ("M400", 1.0, 260.0),
    ]
    res_mixed = _solve_bus_scale(mixed_fleet, 500.0, BISECTION_ITERS)
    res_motoring_only = _solve_bus_scale(motoring_only_fleet, 500.0, BISECTION_ITERS)
    no_regen_offset_ok = (
        regen_ev["p_elec"] < 0.0
        and abs(res_mixed["alpha"] - res_motoring_only["alpha"]) < 1e-12
    )

    def blend_weight(p_excess: float) -> float:
        if p_excess <= 0.0:
            return 0.0
        if p_excess >= P_BLEND_W:
            return 1.0
        t = p_excess / P_BLEND_W
        return t * t * (3.0 - 2.0 * t)

    blend_0 = blend_weight(0.0)
    blend_half = blend_weight(0.5 * P_BLEND_W)
    blend_1 = blend_weight(P_BLEND_W)
    blend_ok = (blend_0 == 0.0 and abs(blend_half - 0.5) < 1e-12 and blend_1 == 1.0)

    passed = (
        abs(m200_stall["p_elec"] - (MOTORS["M200"]["P_rated"] - 0.02)) < 1e-9
        and abs(m400_stall["p_elec"] - (MOTORS["M400"]["P_rated"] - 0.02)) < 1e-9
        and bisection_diff <= (2.0 ** -BISECTION_ITERS) + 1e-15
        and res_1kw_24["capped"] is True
        and no_regen_offset_ok
        and blend_ok
    )

    return {
        "status": "PASS" if passed else "FAIL",
        "m200_stall": m200_stall,
        "m400_stall": m400_stall,
        "fleet_4xM400_2kW": res_2kw_24,
        "fleet_4xM400_1kW_24iter": res_1kw_24,
        "fleet_4xM400_1kW_80iter": res_1kw_80,
        "bisection_24_vs_80_diff": bisection_diff,
        "no_regen_offset": {
            "regen_motor_p_elec_W": regen_ev["p_elec"],
            "mixed_alpha": res_mixed["alpha"],
            "motoring_only_alpha": res_motoring_only["alpha"],
            "verified": no_regen_offset_ok,
        },
        "blend_band_1W": {"w_0": blend_0, "w_0.5": blend_half, "w_1.0": blend_1, "verified": blend_ok},
    }


# =============================================================================
# Section 6: SEC6_2_5_BRAKE — TGS-8 Passive Brake, Hill-Hold/Slip, Zero-Crossing
# =============================================================================
def compute_sec6_2_5_brake() -> Dict[str, Any]:
    I_wheel = 0.00833
    tau_max = 4.0
    c_damp = 2.0
    dt = SUBSTEP_DT

    omega = 0.05
    reversed_sign = False
    for _ in range(120):
        tau_req = c_damp * omega
        tau_applied = min(tau_max, abs(tau_req))
        delta_w_max = (tau_applied * dt) / I_wheel
        if abs(omega) <= delta_w_max:
            omega = 0.0
        else:
            omega -= math.copysign(delta_w_max, omega)
        if omega < -1e-15:
            reversed_sign = True

    r = 0.14
    m_share = 5.0
    tau_grav_hold = m_share * G_STD * math.sin(math.radians(20.0)) * r
    tau_grav_slip = m_share * G_STD * math.sin(math.radians(45.0)) * r
    tau_brake_cap = 3.5
    holds_at_20deg = tau_grav_hold < tau_brake_cap
    slips_at_45deg = tau_grav_slip > tau_brake_cap

    omega_after_bad = 0.05 - (tau_max * dt) / I_wheel
    explicit_would_reverse = omega_after_bad < 0.0

    passed = (
        not reversed_sign
        and omega == 0.0
        and holds_at_20deg
        and slips_at_45deg
        and explicit_would_reverse
    )

    return {
        "status": "PASS" if passed else "FAIL",
        "tgs8_damping": {
            "I_wheel": I_wheel,
            "tau_max": tau_max,
            "c_damp": c_damp,
            "final_omega_after_zero_crossing": omega,
            "reversed_sign": reversed_sign,
        },
        "hill_hold_vs_slip": {
            "tau_brake_cap_Nm": tau_brake_cap,
            "tau_grav_20deg_Nm": tau_grav_hold,
            "holds_20deg": holds_at_20deg,
            "tau_grav_45deg_Nm": tau_grav_slip,
            "slips_45deg": slips_at_45deg,
        },
        "negative_reverse_acceleration_detected": explicit_would_reverse,
    }


# =============================================================================
# Section 7: SEC6_2_ANGVEL_CLAMP_188_5 — Ratio 1 & 3 Phantom Energy Sink Table
# =============================================================================
def compute_sec6_2_angvel_clamp_188_5() -> Dict[str, Any]:
    w_clamp = W_CLAMP_188_5
    w_m_noload = V_NOM / MOTORS["M200"]["Ke"]

    rows: List[Dict[str, Any]] = []
    for motor_name in ("M200", "M400"):
        m = MOTORS[motor_name]
        R, Kt, Ke = m["R"], m["Kt"], m["Ke"]
        for ratio, eff in GEAR_EFFICIENCIES.items():
            w_j_noload = w_m_noload / ratio
            hits_clamp = w_j_noload > w_clamp
            if hits_clamp:
                w_m_at_clamp = w_clamp * ratio
                emf_at_clamp = Ke * w_m_at_clamp
                i_max = m["tau_max"] / Kt
                i_at_clamp = min(i_max, max(0.0, (V_LIM - emf_at_clamp) / R))
                tau_m_at_clamp = Kt * i_at_clamp
                p_sink = eff * tau_m_at_clamp * w_m_at_clamp
            else:
                emf_at_clamp = V_NOM
                i_at_clamp = 0.0
                p_sink = 0.0

            rows.append({
                "motor": motor_name,
                "ratio": ratio,
                "efficiency": eff,
                "w_j_noload_rad_s": w_j_noload,
                "hits_188_5_clamp": hits_clamp,
                "emf_at_clamp_V": emf_at_clamp,
                "I_at_clamp_A": i_at_clamp,
                "P_sink_at_clamp_W": p_sink,
            })

    by_key = {(r["motor"], r["ratio"]): r for r in rows}
    expected_sinks = {
        ("M200", 1): 143.26,
        ("M200", 3): 68.04,
        ("M400", 1): 286.51,
        ("M400", 3): 136.07,
    }
    checks_ok = True
    for key, exp_w in expected_sinks.items():
        if not by_key[key]["hits_188_5_clamp"]:
            checks_ok = False
        if abs(by_key[key]["P_sink_at_clamp_W"] - exp_w) > 0.02:
            checks_ok = False
    for motor_name in ("M200", "M400"):
        for ratio in (5, 10, 20):
            if by_key[(motor_name, ratio)]["hits_188_5_clamp"]:
                checks_ok = False
            if by_key[(motor_name, ratio)]["P_sink_at_clamp_W"] != 0.0:
                checks_ok = False

    return {
        "status": "PASS" if checks_ok else "FAIL",
        "w_clamp_rad_s": w_clamp,
        "w_m_noload_rad_s": w_m_noload,
        "table": rows,
    }


# =============================================================================
# Self-Test Orchestrator
# =============================================================================
def run_self_test() -> Dict[str, Any]:
    sections = {
        "PH01": compute_ph01(),
        "PH02": compute_ph02(),
        "PH04": compute_ph04(),
        "PH05": compute_ph05(),
        "SEC6_2": compute_sec6_2(),
        "SEC6_2_5_BRAKE": compute_sec6_2_5_brake(),
        "SEC6_2_ANGVEL_CLAMP_188_5": compute_sec6_2_angvel_clamp_188_5(),
    }
    non_finite = _check_all_finite(sections)
    all_pass = (
        len(non_finite) == 0
        and all(sec.get("status") == "PASS" for sec in sections.values())
    )
    return {
        "oracle_version": "2.0-unified-antifabrication",
        "overall_status": "PASS" if all_pass else "FAIL",
        "has_scipy": HAS_SCIPY,
        "non_finite_issues": non_finite,
        "sections": sections,
    }


# =============================================================================
# Strict Anti-Fabrication Report Verifier (15-Gate Browser & PR #6 Bench)
# =============================================================================
def _extract_gate_map_with_duplicates(
    report: Mapping[str, Any],
) -> Tuple[Dict[str, Mapping[str, Any]], List[str], int]:
    """
    Extract gate map while explicitly detecting duplicate gate IDs.
    Returns (gate_map, duplicate_ids, total_gate_entries).
    """
    gate_map: Dict[str, Mapping[str, Any]] = {}
    duplicates: List[str] = []
    total_entries = 0

    gates_field = report.get("gates")
    if isinstance(gates_field, list):
        for entry in gates_field:
            if not isinstance(entry, Mapping):
                continue
            total_entries += 1
            gid = entry.get("id") or entry.get("gateId") or entry.get("gate")
            if isinstance(gid, str) and gid.strip():
                gid_clean = gid.strip()
                if gid_clean in gate_map:
                    duplicates.append(gid_clean)
                else:
                    gate_map[gid_clean] = entry
    elif isinstance(gates_field, Mapping):
        for gid, entry in gates_field.items():
            if isinstance(entry, Mapping):
                total_entries += 1
                gate_map[str(gid).strip()] = entry
    else:
        for gid, entry in report.items():
            if isinstance(entry, Mapping) and ("status" in entry or "metrics" in entry):
                total_entries += 1
                gate_map[str(gid).strip()] = entry

    return gate_map, duplicates, total_entries


def verify_report_data(
    data: Any,
    source_label: str = "<memory>",
    oracle_self_test: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Verify an already-parsed P0 report dictionary against independent Python analytical physics.
    NEVER trusts reported "PASS" strings alone.
    """
    if oracle_self_test is None:
        oracle_self_test = run_self_test()
    sec = oracle_self_test["sections"]

    checks: List[Dict[str, Any]] = []
    errors: List[str] = []

    def add_check(gate_id: str, check_name: str, passed: bool, detail: Dict[str, Any]) -> None:
        checks.append({
            "gateId": gate_id,
            "check": check_name,
            "status": "PASS" if passed else "FAIL",
            "detail": detail,
        })
        if not passed:
            errors.append(f"[{gate_id}] {check_name} FAILED: {detail}")

    if not isinstance(data, Mapping):
        add_check("GLOBAL", "root_is_object", False, {"type": type(data).__name__})
        return {
            "status": "FAIL",
            "report_path": source_label,
            "check_count": len(checks),
            "failed_count": len(errors),
            "checks": checks,
            "errors": errors,
        }

    # 1. Global finiteness check (catches NaN, Infinity, -Infinity anywhere in the report)
    non_finite = _check_all_finite(data)
    add_check("GLOBAL", "all_numbers_finite", len(non_finite) == 0, {"non_finite": non_finite})

    # 2. Extract gates & detect duplicates
    gate_map, duplicates, total_entries = _extract_gate_map_with_duplicates(data)
    add_check("GLOBAL", "no_duplicate_gate_ids", len(duplicates) == 0, {"duplicates": duplicates})

    # Detect schema: PR #6 8-gate bench JSON vs PR #8 15-gate browser-p0-report.json
    is_pr6_schema = (
        "PH14_MAX_SCALE_48_160" in gate_map
        or "CF01_DETERMINISM_10X" in gate_map
        or "P0-IMPLICIT-DRIVE-POC" in gate_map
    ) and "PERF_P0" not in gate_map

    required_gates = REQUIRED_PR6_GATES if is_pr6_schema else REQUIRED_BROWSER_GATES

    # 3. Verify EVERY required gate is present & has status == "PASS", and NO extra gate is NOT_RUN/UNKNOWN/FAIL
    for gid in required_gates:
        g = gate_map.get(gid)
        if g is None:
            add_check(gid, "required_gate_present", False, {"error": "missing_required_gate"})
            continue
        status_raw = g.get("status")
        status_ok = isinstance(status_raw, str) and status_raw == "PASS"
        add_check(gid, "reported_status_is_PASS", status_ok, {"status": status_raw})
        metrics = g.get("metrics")
        add_check(
            gid,
            "metrics_is_dict",
            isinstance(metrics, Mapping) and len(metrics) > 0,
            {"has_metrics": isinstance(metrics, Mapping), "key_count": len(metrics) if isinstance(metrics, Mapping) else 0},
        )

    for gid, g in gate_map.items():
        if gid not in required_gates:
            st = g.get("status")
            ok_extra = isinstance(st, str) and st == "PASS"
            add_check(gid, "extra_gate_status_is_PASS", ok_extra, {"status": st})

    def req_num(gid: str, check_name: str, m: Mapping[str, Any], key: str) -> Optional[float]:
        v = _get_num(m, key)
        if v is None:
            add_check(gid, check_name, False, {"error": "missing_or_non_finite_numeric_metric", "key": key, "raw": m.get(key)})
            return None
        return v

    def req_bool(gid: str, check_name: str, m: Mapping[str, Any], key: str) -> Optional[bool]:
        v = _get_bool(m, key)
        if v is None:
            add_check(gid, check_name, False, {"error": "missing_or_non_bool_metric", "key": key, "raw": m.get(key)})
            return None
        return v

    # -------------------------------------------------------------------------
    # Cross-field top-level consistency (Browser 15-gate schema)
    # -------------------------------------------------------------------------
    if not is_pr6_schema:
        # Top-level status
        add_check("GLOBAL", "top_level_status_OK", data.get("status") == "OK", {"status": data.get("status")})

        # Summary block
        summary = data.get("summary")
        if not isinstance(summary, Mapping):
            add_check("GLOBAL", "summary_block_present", False, {"error": "missing summary"})
        else:
            req_passed = _get_num(summary, "requiredPassed")
            req_total = _get_num(summary, "requiredGates")
            tot_gates = _get_num(summary, "totalGates")
            passed_cnt = _get_num(summary, "passed")
            failed_cnt = _get_num(summary, "failed")
            not_run_cnt = _get_num(summary, "notRun")
            req_failed = _get_num(summary, "requiredFailed")
            req_not_run = _get_num(summary, "requiredNotRun")
            all_req_passed = _get_bool(summary, "allRequiredPassed")
            tot_dur = _get_num(summary, "totalDurationMs")

            actual_pass_count = sum(1 for g in gate_map.values() if g.get("status") == "PASS")
            summary_ok = (
                req_passed == 15
                and req_total == 15
                and tot_gates == total_entries
                and passed_cnt == actual_pass_count
                and failed_cnt == 0
                and not_run_cnt == 0
                and req_failed == 0
                and req_not_run == 0
                and all_req_passed is True
                and tot_dur is not None and tot_dur > 0
            )
            add_check("GLOBAL", "summary_cross_field_consistency", summary_ok, {
                "requiredPassed": req_passed,
                "requiredGates": req_total,
                "totalGates": tot_gates,
                "totalEntries": total_entries,
                "passed": passed_cnt,
                "actualPassCount": actual_pass_count,
                "failed": failed_cnt,
                "notRun": not_run_cnt,
                "allRequiredPassed": all_req_passed,
                "totalDurationMs": tot_dur,
            })

        # Environment solverConfig
        env = data.get("environment")
        if isinstance(env, Mapping) and isinstance(env.get("solverConfig"), Mapping):
            sc = env["solverConfig"]
            grav = sc.get("gravity")
            grav_ok = (
                isinstance(grav, list)
                and len(grav) == 3
                and all(_is_finite_number(x) for x in grav)
                and abs(float(grav[0])) < 1e-9
                and abs(float(grav[1]) - (-G_STD)) < 1e-6
                and abs(float(grav[2])) < 1e-9
            )
            sc_ok = (
                grav_ok
                and _get_num(sc, "externalHz") == 120
                and _get_num(sc, "internalSubsteps") == 2
                and _get_num(sc, "substepDt") is not None
                and abs(_get_num(sc, "substepDt") - SUBSTEP_DT) < 1e-9
                and _get_num(sc, "numSolverIterations") == 8
                and _get_num(sc, "maxCcdSubsteps") == 2
            )
            add_check("GLOBAL", "environment_solver_config", sc_ok, {"solverConfig": dict(sc)})
        else:
            add_check("GLOBAL", "environment_solver_config", False, {"error": "missing environment.solverConfig"})

        # e2eVerification block (consoleErrors === 0, pageErrors === 0, etc.)
        e2e = data.get("e2eVerification")
        if isinstance(e2e, Mapping):
            ce = _get_num(e2e, "consoleErrorCount")
            pe = _get_num(e2e, "pageErrorCount")
            add_check("E2E", "zero_console_and_page_errors", ce == 0 and pe == 0, {
                "consoleErrorCount": ce,
                "pageErrorCount": pe,
            })
            e2e_flags_ok = (
                _get_bool(e2e, "secureContext") is True
                and _get_bool(e2e, "workerRestartVerified") is True
                and _get_bool(e2e, "cooperativeAbortVerified") is True
                and _get_bool(e2e, "downloadVerified") is True
            )
            add_check("E2E", "e2e_verification_flags", e2e_flags_ok, {
                "secureContext": e2e.get("secureContext"),
                "workerRestartVerified": e2e.get("workerRestartVerified"),
                "cooperativeAbortVerified": e2e.get("cooperativeAbortVerified"),
                "downloadVerified": e2e.get("downloadVerified"),
            })
            dv = e2e.get("desktopViewport")
            mv = e2e.get("mobileViewport")
            if isinstance(dv, Mapping) and isinstance(mv, Mapping):
                vp_ok = (
                    _get_num(dv, "canvasCount") == 0
                    and _get_num(dv, "preRunOverflowPx") == 0
                    and _get_num(dv, "postRunOverflowPx") == 0
                    and _get_num(mv, "preRunOverflowPx") == 0
                    and _get_num(mv, "postRunOverflowPx") == 0
                    and _get_bool(mv, "mobileAllRequiredPassed") is True
                )
                add_check("E2E", "viewport_overflow_and_mobile_pass", vp_ok, {
                    "desktopCanvasCount": dv.get("canvasCount"),
                    "mobileAllRequiredPassed": mv.get("mobileAllRequiredPassed"),
                })
            else:
                add_check("E2E", "viewport_blocks_present", False, {
                    "error": "missing_or_invalid_viewport",
                    "hasDesktopViewport": isinstance(dv, Mapping),
                    "hasMobileViewport": isinstance(mv, Mapping),
                })
        else:
            add_check("E2E", "e2e_verification_present", False, {
                "error": "missing_or_invalid_e2eVerification",
                "type": type(e2e).__name__,
            })

    # =========================================================================
    # Quantitative Gate-by-Gate Independent Physics Verification
    # =========================================================================

    # --- 1. PH01 ---
    if "PH01" in gate_map and isinstance(gate_map["PH01"].get("metrics"), Mapping):
        m = gate_map["PH01"]["metrics"]
        tgs_ref = sec["PH01"]["tgs_k8_0_3s"]
        if is_pr6_schema:
            for k in ("posErr60HzM", "posErr120HzM", "posErr240HzM", "posErr480HzM"):
                v = req_num("PH01", f"discrete_{k}", m, k)
                if v is not None:
                    add_check("PH01", f"discrete_{k}", 0.0 <= v <= 1e-3, {"measured": v, "limit": 1e-3})
            for k in ("velErr60HzMs", "velErr120HzMs", "velErr240HzMs"):
                v = req_num("PH01", f"vel_{k}", m, k)
                if v is not None:
                    add_check("PH01", f"vel_{k}", 0.0 <= v <= 1e-3, {"measured": v, "limit": 1e-3})
            for hz, mk in (("60Hz", "lag60HzCm"), ("120Hz", "lag120HzCm"), ("240Hz", "lag240HzCm"), ("480Hz", "lag480HzCm")):
                v = req_num("PH01", f"tgs_lag_{hz}", m, mk)
                if v is not None:
                    exp_cm = tgs_ref[hz]["pos_err_vs_cont_cm"]
                    add_check("PH01", f"tgs_lag_{hz}", abs(v - exp_cm) <= 0.01, {"measured_cm": v, "expected_cm": exp_cm})
            for sk in ("slope60To120", "slope120To240"):
                v = req_num("PH01", f"convergence_{sk}", m, sk)
                if v is not None:
                    add_check("PH01", f"convergence_{sk}", 0.95 <= v <= 1.05, {"measured": v})
            neg_mm = req_num("PH01", "negative_g95_pos_err", m, "negG95PosErrMm")
            if neg_mm is not None:
                exp_mm = sec["PH01"]["negative_g9_5"]["pos_diff_at_0_3s_m"] * 1000.0
                add_check("PH01", "negative_g95_pos_err", neg_mm > 1.0 and abs(neg_mm - exp_mm) <= 0.5, {
                    "measured_mm": neg_mm, "expected_mm": exp_mm,
                })
        else:
            y_err = req_num("PH01", "y240_discrete_err", m, "y240DiscreteErrM")
            if y_err is not None:
                add_check("PH01", "y240_discrete_err", 0.0 <= y_err <= 1e-3, {"measured_m": y_err, "limit_m": 1e-3})
            v_err = req_num("PH01", "v240_cont_err", m, "v240ContErrMs")
            if v_err is not None:
                add_check("PH01", "v240_cont_err", 0.0 <= v_err <= 1e-3, {"measured_mps": v_err, "limit_mps": 1e-3})
            for hz, mk in (("60Hz", "contPosErr60HzM"), ("120Hz", "contPosErr120HzM"), ("240Hz", "contPosErr240HzM")):
                v = req_num("PH01", f"tgs_k8_cont_lag_{hz}_vs_oracle", m, mk)
                if v is not None:
                    exp_m = tgs_ref[hz]["pos_err_vs_cont_m"]
                    add_check("PH01", f"tgs_k8_cont_lag_{hz}_vs_oracle", abs(v - exp_m) <= 1e-4, {
                        "measured_m": v, "expected_m": exp_m, "abs_err_m": abs(v - exp_m),
                    })
            for rk in ("convergenceRatio60to120", "convergenceRatio120to240"):
                r = req_num("PH01", f"first_order_{rk}", m, rk)
                if r is not None:
                    add_check("PH01", f"first_order_{rk}", 1.95 <= r <= 2.05, {"measured": r, "expected": 2.0})
            neg_rej = req_bool("PH01", "negative_g95_rejected", m, "negativeControlRejected")
            if neg_rej is not None:
                add_check("PH01", "negative_g95_rejected", neg_rej is True, {"negativeControlRejected": neg_rej})
            neg_v = req_num("PH01", "negative_g95_vel_err_vs_oracle", m, "negativeControlVelErrMs")
            if neg_v is not None:
                exp_v = sec["PH01"]["negative_g9_5"]["vel_err_at_0_3s_mps"]  # 0.091995 m/s
                add_check("PH01", "negative_g95_vel_err_vs_oracle", neg_v > 0.05 and abs(neg_v - exp_v) <= 0.005, {
                    "measured_mps": neg_v, "expected_mps": exp_v,
                })

    # --- 2. PH02 ---
    if "PH02" in gate_map and isinstance(gate_map["PH02"].get("metrics"), Mapping):
        m = gate_map["PH02"]["metrics"]
        if is_pr6_schema:
            for k, lim in (
                ("lShapeMassRelErr", 1e-5),
                ("lShapeComErrM", 1e-5),
                ("lShapeRelFrobErr", 1e-5),
                ("lShapeRotatedRelFrobErr", 1e-5),
                ("sphereRelFrobErr", 1e-5),
                ("cylinderRelFrobErr", 1e-5),
                ("nearDegenerateRelFrobErr", 1e-5),
                ("torqueImpulseRelErr", 1e-5),
                ("precessionLDriftRel", 1e-2),
                ("precessionTDriftRel", 1e-2),
            ):
                v = req_num("PH02", k, m, k)
                if v is not None:
                    add_check("PH02", k, 0.0 <= v <= lim, {"measured": v, "limit": lim})
        else:
            am = req_num("PH02", "analytical_mass_positive", m, "analyticalMassKg")
            rm = req_num("PH02", "readback_mass_positive", m, "readbackMassKg")
            if am is not None and rm is not None:
                rel_m = abs(rm - am) / am if am > 0 else float("inf")
                add_check("PH02", "mass_readback_consistency", am > 0 and rm > 0 and rel_m <= 1e-5, {
                    "analyticalMassKg": am, "readbackMassKg": rm, "computedRelErr": rel_m,
                })
            for k, lim in (
                ("massRelErr", 1e-5),
                ("comErrM", 1e-5),
                ("inertiaRelFrobErr", 1e-5),
                ("rotResponseRelErr", 1e-4),
            ):
                v = req_num("PH02", k, m, k)
                if v is not None:
                    add_check("PH02", k, 0.0 <= v <= lim, {"measured": v, "limit": lim})
            ixy = req_num("PH02", "off_diagonal_inertia_nontrivial", m, "offDiagonalIxy")
            if ixy is not None:
                add_check("PH02", "off_diagonal_inertia_nontrivial", abs(ixy) > 1e-3, {"offDiagonalIxy": ixy})
            # Extensible checks if Specialist #7 adds precession or W140 keys
            if "precessionLDriftRel" in m:
                pl = req_num("PH02", "precessionLDriftRel", m, "precessionLDriftRel")
                if pl is not None:
                    add_check("PH02", "precessionLDriftRel", 0.0 <= pl <= 0.02, {"measured": pl, "limit": 0.02})

    # --- 3. PH04 ---
    if "PH04" in gate_map and isinstance(gate_map["PH04"].get("metrics"), Mapping):
        m = gate_map["PH04"]["metrics"]
        if is_pr6_schema:
            pairs_by_key = sec["PH04"]["pairs_by_key"]
            for prefix, okey in (("rubber_wet", "rubber-wet"), ("rubber_asphalt", "rubber-asphalt"), ("polymer_wet", "polymer-wet")):
                v = req_num("PH04", f"{prefix}_theta_crit_deg", m, f"{prefix}_theta_crit_deg")
                if v is not None:
                    exp = pairs_by_key[okey]["critical_angle_deg"]
                    add_check("PH04", f"{prefix}_theta_crit_deg", abs(v - exp) <= 0.05, {"measured": v, "expected": exp})
            mf = req_num("PH04", "rubber_wet_manifold_friction", m, "rubber_wet_manifold_friction")
            if mf is not None:
                exp = pairs_by_key["rubber-wet"]["mu_eff_multiply"]
                add_check("PH04", "rubber_wet_manifold_friction", abs(mf - exp) <= 1e-4, {"measured": mf, "expected": exp})
            sa = req_num("PH04", "rubber_wet_slide_accel_ms2", m, "rubber_wet_slide_accel_ms2")
            if sa is not None:
                exp = pairs_by_key["rubber-wet"]["slide_accel_plus2deg_mps2"]
                add_check("PH04", "rubber_wet_slide_accel_ms2", abs(sa - exp) <= 0.02, {"measured": sa, "expected": exp})
            nd = req_bool("PH04", "neg_avg_drift_detected", m, "neg_avg_drift_detected")
            if nd is not None:
                add_check("PH04", "neg_avg_drift_detected", nd is True, {"measured": nd})
        else:
            mu = req_num("PH04", "mu_effective_valid_geom_mean", m, "muEffective")
            tc = req_num("PH04", "theta_crit_matches_atan_mu", m, "thetaCritDeg")
            th = req_num("PH04", "theta_hold_offset", m, "thetaHoldDeg")
            ts = req_num("PH04", "theta_slide_offset", m, "thetaSlideDeg")
            if mu is not None:
                min_pair_diff = min(abs(mu - valid_mu) for valid_mu in ALL_VALID_MU_GEOM)
                add_check("PH04", "mu_effective_valid_geom_mean", mu > 0 and min_pair_diff <= 1e-4, {
                    "muEffective": mu, "minDiffToSpecPair": min_pair_diff,
                })
            if mu is not None and tc is not None:
                exp_tc = math.degrees(math.atan(mu))
                add_check("PH04", "theta_crit_matches_atan_mu", abs(tc - exp_tc) <= 0.05, {
                    "thetaCritDeg": tc, "expectedAtanDeg": exp_tc,
                })
            if tc is not None and th is not None and ts is not None:
                add_check("PH04", "theta_hold_slide_pm2deg", abs((tc - th) - 2.0) <= 0.05 and abs((ts - tc) - 2.0) <= 0.05, {
                    "thetaHoldDeg": th, "thetaCritDeg": tc, "thetaSlideDeg": ts,
                })
            hd = req_num("PH04", "hold_displacement_bounded", m, "holdDispM")
            hs = req_num("PH04", "hold_speed_bounded", m, "holdSpeedMs")
            sd = req_num("PH04", "slide_displacement_active", m, "slideDispM")
            ss = req_num("PH04", "slide_speed_active", m, "slideSpeedMs")
            if hd is not None and hs is not None:
                add_check("PH04", "static_hold_verified", abs(hd) <= 0.005 and abs(hs) <= 0.01, {
                    "holdDispM": hd, "holdSpeedMs": hs,
                })
            if sd is not None and ss is not None:
                add_check("PH04", "kinetic_slide_verified", sd >= 0.05 and ss >= 0.1, {
                    "slideDispM": sd, "slideSpeedMs": ss,
                })

    # --- 4. PH05 ---
    if "PH05" in gate_map and isinstance(gate_map["PH05"].get("metrics"), Mapping):
        m = gate_map["PH05"]["metrics"]
        if is_pr6_schema:
            for k in ("caseA_momentum_norm_err", "caseB_momentum_norm_err", "caseC_momentum_norm_err", "caseE_momentum_norm_err"):
                v = req_num("PH05", k, m, k)
                if v is not None:
                    add_check("PH05", k, 0.0 <= v <= 0.01, {"measured": v, "limit": 0.01})
            d = req_num("PH05", "caseD_momentum_abs_err", m, "caseD_momentum_abs_err")
            if d is not None:
                add_check("PH05", "caseD_momentum_abs_err", 0.0 <= d <= 1e-8, {"measured": d, "limit": 1e-8})
            ea = req_num("PH05", "caseA_e_measured", m, "caseA_e_measured")
            if ea is not None:
                add_check("PH05", "caseA_e_measured", abs(ea - 0.05) <= 0.01, {"measured": ea, "expected": 0.05})
            ec = req_num("PH05", "caseC_e_measured", m, "caseC_e_measured")
            if ec is not None:
                add_check("PH05", "caseC_e_measured", abs(ec - 1.0) <= 0.01, {"measured": ec, "expected": 1.0})
            v1 = req_num("PH05", "caseA_v1_after_x", m, "caseA_v1_after_x")
            v2 = req_num("PH05", "caseA_v2_after_x", m, "caseA_v2_after_x")
            if v1 is not None and v2 is not None:
                ref_a = sec["PH05"]["caseA_m2_m1_e0_05"]
                add_check("PH05", "caseA_post_velocities", max(abs(v1 - ref_a["v1_after_x"]), abs(v2 - ref_a["v2_after_x"])) <= 0.01, {
                    "measured": [v1, v2], "expected": [ref_a["v1_after_x"], ref_a["v2_after_x"]],
                })
        else:
            im = req_num("PH05", "inelastic_momentum_rel_err", m, "inelasticMomentumRelErr")
            if im is not None:
                add_check("PH05", "inelastic_momentum_rel_err", 0.0 <= im <= 1e-4, {"measured": im, "limit": 1e-4})
            ie = req_num("PH05", "inelastic_restitution_e0_05", m, "inelasticMeasuredE")
            if ie is not None:
                add_check("PH05", "inelastic_restitution_e0_05", abs(ie - 0.05) <= 0.01, {"measured": ie, "expected": 0.05})
            em = req_num("PH05", "elastic_momentum_rel_err", m, "elasticMomentumRelErr")
            if em is not None:
                add_check("PH05", "elastic_momentum_rel_err", 0.0 <= em <= 1e-4, {"measured": em, "limit": 1e-4})
            ee = req_num("PH05", "elastic_restitution_e1_0", m, "elasticMeasuredE")
            if ee is not None:
                add_check("PH05", "elastic_restitution_e1_0", abs(ee - 1.0) <= 0.01, {"measured": ee, "expected": 1.0})
            zm = req_num("PH05", "zero_momentum_rel_err", m, "zeroMomentumRelErr")
            if zm is not None:
                add_check("PH05", "zero_momentum_rel_err", 0.0 <= zm <= 1e-6, {"measured": zm, "limit": 1e-6})

    # --- 5. PH06 ---
    if "PH06" in gate_map and isinstance(gate_map["PH06"].get("metrics"), Mapping):
        m = gate_map["PH06"]["metrics"]
        if is_pr6_schema:
            for k, lim in (
                ("hingeMaxAnchorErrM", 0.002),
                ("hingeMaxAxisErrRad", 0.02),
                ("sliderMaxLateralErrM", 0.002),
                ("sliderMaxAxisErrRad", 0.02),
                ("chain20Iter8MaxAnchorErrM", 0.01),
            ):
                v = req_num("PH06", k, m, k)
                if v is not None:
                    add_check("PH06", k, 0.0 <= v <= lim, {"measured": v, "limit": lim})
            st20 = req_bool("PH06", "chain20Iter8Stable", m, "chain20Iter8Stable")
            if st20 is not None:
                add_check("PH06", "chain20Iter8Stable", st20 is True, {"measured": st20})
        else:
            for k, lim in (
                ("maxHingeAnchorDriftMm", 2.0),
                ("maxHingeLimitOvershootRad", 0.02),
                ("maxSliderLateralDriftMm", 2.0),
                ("maxSliderLimitOvershootMm", 2.0),
            ):
                v = req_num("PH06", k, m, k)
                if v is not None:
                    add_check("PH06", k, 0.0 <= v <= lim, {"measured": v, "limit": lim})
            # BEDA-02: 20-link hinge chain stability metrics
            c20_passed = req_bool("PH06", "chain20Passed", m, "chain20Passed")
            if c20_passed is not None:
                add_check("PH06", "chain20Passed", c20_passed is True, {"chain20Passed": c20_passed})
            c20_finite = req_bool("PH06", "chain20AllFinite", m, "chain20AllFinite")
            if c20_finite is not None:
                add_check("PH06", "chain20AllFinite", c20_finite is True, {"chain20AllFinite": c20_finite})
            c20_steps = req_num("PH06", "chain20AuditedSubsteps_ge_720", m, "chain20AuditedSubsteps")
            if c20_steps is not None:
                add_check("PH06", "chain20AuditedSubsteps_ge_720", c20_steps >= 720, {"measured": c20_steps, "min": 720})
            c20_anc = req_num("PH06", "chain20MaxAnchorErrorMm", m, "chain20MaxAnchorErrorMm")
            if c20_anc is not None:
                add_check("PH06", "chain20MaxAnchorErrorMm", 0.0 <= c20_anc <= 10.0, {"measured_mm": c20_anc, "limit_mm": 10.0})
            c20_ax = req_num("PH06", "chain20MaxAxisErrorRad", m, "chain20MaxAxisErrorRad")
            if c20_ax is not None:
                add_check("PH06", "chain20MaxAxisErrorRad", 0.0 <= c20_ax <= 0.05, {"measured_rad": c20_ax, "limit_rad": 0.05})
            c20_eg = req_num("PH06", "chain20MaxEnergyGainRatio", m, "chain20MaxEnergyGainRatio")
            if c20_eg is not None:
                add_check("PH06", "chain20MaxEnergyGainRatio", c20_eg <= 0.05, {"measured": c20_eg, "limit": 0.05})

    # --- 6. PH14 ---
    ph14_key = "PH14_MAX_SCALE_48_160" if is_pr6_schema else "PH14"
    if ph14_key in gate_map and isinstance(gate_map[ph14_key].get("metrics"), Mapping):
        m = gate_map[ph14_key]["metrics"]
        b_cnt = req_num(ph14_key, "dynamicBodyCount_48", m, "dynamicBodyCount")
        c_cnt = _get_num(m, "dynamicColliderCount", "machineColliderCount")
        j_cnt = _get_num(m, "jointCount", "movableJointCount")
        add_check(ph14_key, "exact_48_160_47_counts", b_cnt == 48 and c_cnt == 160 and j_cnt == 47, {
            "bodies": b_cnt, "colliders": c_cnt, "joints": j_cnt, "expected": [48, 160, 47],
        })
        if is_pr6_schema:
            ae = req_num(ph14_key, "maxJointAnchorErrorM", m, "maxJointAnchorErrorM")
            if ae is not None:
                add_check(ph14_key, "maxJointAnchorErrorM", 0.0 <= ae <= 0.02, {"measured": ae, "limit": 0.02})
            lv = req_num(ph14_key, "maxLimitViolation", m, "maxLimitViolation")
            if lv is not None:
                add_check(ph14_key, "maxLimitViolation", 0.0 <= lv <= 0.05, {"measured": lv, "limit": 0.05})
        else:
            af = req_bool(ph14_key, "allFinite", m, "allFinite")
            if af is not None:
                add_check(ph14_key, "allFinite", af is True, {"allFinite": af})
            ot = req_num(ph14_key, "outerTicks_min_120", m, "outerTicks")
            if ot is not None:
                add_check(ph14_key, "outerTicks_min_120", ot >= 120, {"outerTicks": ot})
            mp = req_num(ph14_key, "maxPosNormM_bounded", m, "maxPosNormM")
            if mp is not None:
                add_check(ph14_key, "maxPosNormM_bounded", 0.0 < mp <= 100.0, {"maxPosNormM": mp})
            ml = req_num(ph14_key, "maxLinSpeedMs_bounded", m, "maxLinSpeedMs")
            if ml is not None:
                add_check(ph14_key, "maxLinSpeedMs_bounded", 0.0 <= ml <= 50.0, {"maxLinSpeedMs": ml})
            ma = req_num(ph14_key, "maxAngSpeedRadS_bounded", m, "maxAngSpeedRadS")
            if ma is not None:
                add_check(ph14_key, "maxAngSpeedRadS_bounded", 0.0 <= ma <= 200.0, {"maxAngSpeedRadS": ma})
            anc_mm = req_num(ph14_key, "maxAnchorErrMm_strictly_positive_and_le_10mm", m, "maxAnchorErrMm")
            if anc_mm is not None:
                add_check(
                    ph14_key,
                    "maxAnchorErrMm_strictly_positive_and_le_10mm",
                    0.0 < anc_mm <= 10.0,
                    {"measured_mm": anc_mm, "range_mm": "(0, 10.0]"},
                )

    # --- 7. CF01 ---
    cf01_key = "CF01_DETERMINISM_10X" if is_pr6_schema else "CF01"
    if cf01_key in gate_map and isinstance(gate_map[cf01_key].get("metrics"), Mapping):
        m = gate_map[cf01_key]["metrics"]
        if is_pr6_schema:
            ai = req_bool(cf01_key, "allIdentical", m, "allIdentical")
            rc = req_num(cf01_key, "repeatCount", m, "repeatCount")
            sd = _get_str(m, "stateDigest")
            cd = _get_str(m, "checkpointDigest")
            add_check(cf01_key, "determinism_10x_digests", (
                ai is True and rc is not None and rc >= 10
                and _is_hex(sd, exact_len=64) and _is_hex(cd, exact_len=64)
            ), {"allIdentical": ai, "repeatCount": rc})
        else:
            runs = req_num("CF01", "runs_at_least_10", m, "runs")
            if runs is not None:
                add_check("CF01", "runs_at_least_10", runs >= 10, {"runs": runs})
            ticks = req_num("CF01", "externalTicksPerRun_at_least_120", m, "externalTicksPerRun")
            if ticks is not None:
                add_check("CF01", "externalTicksPerRun_at_least_120", ticks >= 120, {"externalTicksPerRun": ticks})
            ut = req_num("CF01", "uniqueTraceCount_1", m, "uniqueTraceCount")
            us = req_num("CF01", "uniqueStateDigestCount_1", m, "uniqueStateDigestCount")
            un = req_num("CF01", "uniqueSnapshotCount_1", m, "uniqueSnapshotCount")
            if ut is not None and us is not None and un is not None:
                add_check("CF01", "all_10_runs_bit_identical", ut == 1 and us == 1 and un == 1, {
                    "uniqueTraceCount": ut, "uniqueStateDigestCount": us, "uniqueSnapshotCount": un,
                })
            for dk in ("stateDigestSha256", "traceDigestSha256", "finalSnapshotSha256"):
                dv = _get_str(m, dk)
                add_check("CF01", f"{dk}_valid_sha256", _is_hex(dv, exact_len=64), {"key": dk, "valid": _is_hex(dv, exact_len=64)})

    # --- 8. PROBE_IMPLICIT_DRIVE / P0-IMPLICIT-DRIVE-POC ---
    drv_key = "P0-IMPLICIT-DRIVE-POC" if is_pr6_schema else "PROBE_IMPLICIT_DRIVE"
    if drv_key in gate_map and isinstance(gate_map[drv_key].get("metrics"), Mapping):
        m = gate_map[drv_key]["metrics"]
        if is_pr6_schema:
            cr = req_num(drv_key, "convergence_rate", m, "convergence_rate")
            mr = req_num(drv_key, "max_residual_rads", m, "max_residual_rads")
            if cr is not None and mr is not None:
                add_check(drv_key, "convergence_and_residual", cr == 1.0 and 0.0 <= mr <= 0.001, {
                    "convergence_rate": cr, "max_residual_rads": mr,
                })
            ae = req_num(drv_key, "max_accounting_err_j", m, "max_accounting_err_j")
            wg = req_num(drv_key, "min_wgear_j", m, "min_wgear_j")
            if ae is not None and wg is not None:
                add_check(drv_key, "energy_accounting", 0.0 <= ae <= 1e-4 and wg >= -1e-8, {
                    "max_accounting_err_j": ae, "min_wgear_j": wg,
                })
            p1 = req_num(drv_key, "cs04_1kw_maxBusPowerW", m, "cs04_1kw_maxBusPowerW")
            l1 = req_num(drv_key, "cs04_1kw_firstStepLambda", m, "cs04_1kw_firstStepLambda")
            l2 = req_num(drv_key, "cs04_2kw_firstStepLambda", m, "cs04_2kw_firstStepLambda")
            if p1 is not None and l1 is not None and l2 is not None:
                add_check(drv_key, "cs04_bus_power_cap", p1 <= 1000.0 and 0.80 <= l1 <= 0.90 and abs(l2 - 1.0) <= 1e-9, {
                    "p1": p1, "l1": l1, "l2": l2,
                })
        else:
            acc = req_bool("PROBE_IMPLICIT_DRIVE", "allAccepted", m, "allAccepted")
            if acc is not None:
                add_check("PROBE_IMPLICIT_DRIVE", "allAccepted", acc is True, {"allAccepted": acc})
            res = req_num("PROBE_IMPLICIT_DRIVE", "maxResidualRadS_le_0_001", m, "maxResidualRadS")
            if res is not None:
                add_check("PROBE_IMPLICIT_DRIVE", "maxResidualRadS_le_0_001", 0.0 <= res <= 0.001, {"maxResidualRadS": res, "limit": 0.001})
            v_max = req_num("PROBE_IMPLICIT_DRIVE", "maxTerminalVoltageV_le_24V", m, "maxTerminalVoltageV")
            if v_max is not None:
                add_check("PROBE_IMPLICIT_DRIVE", "maxTerminalVoltageV_le_24V", 0.0 < v_max <= V_NOM + 1e-4, {"maxTerminalVoltageV": v_max, "limit": V_NOM})
            fw = req_num("PROBE_IMPLICIT_DRIVE", "finalOmegaRadS_positive", m, "finalOmegaRadS")
            if fw is not None:
                add_check("PROBE_IMPLICIT_DRIVE", "finalOmegaRadS_positive", fw > 1.0, {"finalOmegaRadS": fw})
            eb = req_num("PROBE_IMPLICIT_DRIVE", "totalBusEnergyJ", m, "totalBusEnergyJ")
            ek = req_num("PROBE_IMPLICIT_DRIVE", "kineticEnergyJ", m, "kineticEnergyJ")
            if eb is not None and ek is not None:
                add_check("PROBE_IMPLICIT_DRIVE", "drive_energy_passivity", eb > 0 and ek > 0 and ek <= eb + 1e-6, {
                    "totalBusEnergyJ": eb, "kineticEnergyJ": ek,
                })

    # --- 9..15. Remaining 7 Browser-Schema Gates ---
    if not is_pr6_schema:
        # 9. PROBE_TRIMESH
        if "PROBE_TRIMESH" in gate_map and isinstance(gate_map["PROBE_TRIMESH"].get("metrics"), Mapping):
            m = gate_map["PROBE_TRIMESH"]["metrics"]
            flag = req_num("PROBE_TRIMESH", "fixInternalEdgesFlag_144", m, "fixInternalEdgesFlag")
            if flag is not None:
                add_check("PROBE_TRIMESH", "fixInternalEdgesFlag_144", flag == 144, {"flag": flag})
            sd = req_num("PROBE_TRIMESH", "sphereDisabledMaxVyMs", m, "sphereDisabledMaxVyMs")
            se = req_num("PROBE_TRIMESH", "sphereEnabledMaxVyMs", m, "sphereEnabledMaxVyMs")
            if sd is not None and se is not None:
                add_check("PROBE_TRIMESH", "sphere_ghost_collision_mitigated", sd > 0.05 and 0.0 <= se <= 0.05 and se < sd, {
                    "disabled": sd, "enabled": se,
                })
            cd = req_num("PROBE_TRIMESH", "cylinderDisabledMaxDeltaYM", m, "cylinderDisabledMaxDeltaYM")
            ce = req_num("PROBE_TRIMESH", "cylinderEnabledMaxDeltaYM", m, "cylinderEnabledMaxDeltaYM")
            if cd is not None and ce is not None:
                add_check("PROBE_TRIMESH", "cylinder_deltaY_reduced", ce < cd and 0.0 <= ce <= 0.005, {
                    "disabled": cd, "enabled": ce,
                })
            mb = req_num("PROBE_TRIMESH", "materialBoundaryMaxDeltaYM", m, "materialBoundaryMaxDeltaYM")
            if mb is not None:
                add_check("PROBE_TRIMESH", "materialBoundaryMaxDeltaYM", 0.0 <= mb <= 0.01, {"measured": mb, "limit": 0.01})

        # 10. PROBE_BRAKE
        if "PROBE_BRAKE" in gate_map and isinstance(gate_map["PROBE_BRAKE"].get("metrics"), Mapping):
            m = gate_map["PROBE_BRAKE"]["metrics"]
            mm = _get_str(m, "motorModel")
            add_check("PROBE_BRAKE", "motorModel_ForceBased", mm == "ForceBased", {"motorModel": mm})
            mt = req_num("PROBE_BRAKE", "maxBrakeTorqueNm_positive", m, "maxBrakeTorqueNm")
            if mt is not None:
                add_check("PROBE_BRAKE", "maxBrakeTorqueNm_positive", mt > 0, {"maxBrakeTorqueNm": mt})
            smin = req_num("PROBE_BRAKE", "no_reverse_acceleration", m, "spindownMinOmegaRadS")
            if smin is not None:
                add_check("PROBE_BRAKE", "no_reverse_acceleration", smin >= -1e-6, {"spindownMinOmegaRadS": smin})
            sfin = req_num("PROBE_BRAKE", "spindown_reaches_zero", m, "spindownFinalOmegaRadS")
            if sfin is not None:
                add_check("PROBE_BRAKE", "spindown_reaches_zero", abs(sfin) <= 0.01, {"spindownFinalOmegaRadS": sfin})
            mei = req_num("PROBE_BRAKE", "brake_passivity_maxEnergyIncreaseJ", m, "maxEnergyIncreaseJ")
            if mei is not None:
                add_check("PROBE_BRAKE", "brake_passivity_maxEnergyIncreaseJ", mei <= 1e-6, {"maxEnergyIncreaseJ": mei})
            ho = req_num("PROBE_BRAKE", "hill_hold_below_limit", m, "holdOmegaAt1_5NmRadS")
            so = req_num("PROBE_BRAKE", "hill_slip_above_limit", m, "slipOmegaAt3_0NmRadS")
            if ho is not None and so is not None:
                add_check("PROBE_BRAKE", "hold_vs_slip_discrimination", abs(ho) <= 0.1 and so >= 1.0, {
                    "holdOmega": ho, "slipOmega": so,
                })

        # 11. PROBE_CHECKPOINT
        if "PROBE_CHECKPOINT" in gate_map and isinstance(gate_map["PROBE_CHECKPOINT"].get("metrics"), Mapping):
            m = gate_map["PROBE_CHECKPOINT"]["metrics"]
            cb = req_num("PROBE_CHECKPOINT", "checkpointBytes_positive", m, "checkpointBytes")
            if cb is not None:
                add_check("PROBE_CHECKPOINT", "checkpointBytes_positive", cb > 0, {"checkpointBytes": cb})
            for bk in ("paramsMatch", "handlesReacquired", "eventsMatch", "digestsMatch", "snapshotsByteIdentical"):
                bv = req_bool("PROBE_CHECKPOINT", bk, m, bk)
                if bv is not None:
                    add_check("PROBE_CHECKPOINT", bk, bv is True, {bk: bv})
            msd = req_num("PROBE_CHECKPOINT", "maxStateDiff_zero", m, "maxStateDiff")
            if msd is not None:
                add_check("PROBE_CHECKPOINT", "maxStateDiff_zero", msd == 0.0, {"maxStateDiff": msd})
            dp = _get_str(m, "digestPrefix")
            add_check("PROBE_CHECKPOINT", "digestPrefix_valid_hex", _is_hex(dp, min_len=8), {"digestPrefix": dp})

        # 12. PROBE_CCD_STEP
        if "PROBE_CCD_STEP" in gate_map and isinstance(gate_map["PROBE_CCD_STEP"].get("metrics"), Mapping):
            m = gate_map["PROBE_CCD_STEP"]["metrics"]
            sc = req_bool("PROBE_CCD_STEP", "stepClimbPassed", m, "stepClimbPassed")
            wz = req_num("PROBE_CCD_STEP", "wheelFinalZM", m, "wheelFinalZM")
            if sc is not None and wz is not None:
                add_check("PROBE_CCD_STEP", "step_climb_verified", sc is True and wz < -1.0, {
                    "stepClimbPassed": sc, "wheelFinalZM": wz,
                })
            cdt = req_bool("PROBE_CCD_STEP", "ccdDisabledTunneled", m, "ccdDisabledTunneled")
            cdz = req_num("PROBE_CCD_STEP", "ccdDisabledFinalZM", m, "ccdDisabledFinalZM")
            if cdt is not None and cdz is not None:
                add_check("PROBE_CCD_STEP", "ccd_disabled_negative_control", cdt is True and cdz < 0.0, {
                    "ccdDisabledTunneled": cdt, "ccdDisabledFinalZM": cdz,
                })
            cpt = req_bool("PROBE_CCD_STEP", "ccdPreventedTunneling", m, "ccdPreventedTunneling")
            cbz = req_num("PROBE_CCD_STEP", "ccdBallFinalZM", m, "ccdBallFinalZM")
            if cpt is not None and cbz is not None:
                add_check("PROBE_CCD_STEP", "ccd_enabled_positive_control", cpt is True and cbz > 0.0, {
                    "ccdPreventedTunneling": cpt, "ccdBallFinalZM": cbz,
                })

        # 13. PROBE_ANGVEL_CLAMP
        if "PROBE_ANGVEL_CLAMP" in gate_map and isinstance(gate_map["PROBE_ANGVEL_CLAMP"].get("metrics"), Mapping):
            m = gate_map["PROBE_ANGVEL_CLAMP"]["metrics"]
            af = req_bool("PROBE_ANGVEL_CLAMP", "allFinite", m, "allFinite")
            if af is not None:
                add_check("PROBE_ANGVEL_CLAMP", "allFinite", af is True, {"allFinite": af})
            mer = req_num("PROBE_ANGVEL_CLAMP", "maxUnclampedRelErr", m, "maxUnclampedRelErr")
            if mer is not None:
                add_check("PROBE_ANGVEL_CLAMP", "maxUnclampedRelErr", 0.0 <= mer <= 1e-3, {"measured": mer, "limit": 1e-3})
            det = req_bool("PROBE_ANGVEL_CLAMP", "rapierInternalClampDetectedAt200", m, "rapierInternalClampDetectedAt200")
            if det is not None:
                add_check("PROBE_ANGVEL_CLAMP", "rapierInternalClampDetectedAt200", det is True, {"detected": det})
            for nom, k in ((50.0, "omega_50_after"), (100.0, "omega_100_after"), (150.0, "omega_150_after")):
                v = req_num("PROBE_ANGVEL_CLAMP", f"{k}_unclamped", m, k)
                if v is not None:
                    add_check("PROBE_ANGVEL_CLAMP", f"{k}_unclamped", abs(v - nom) / nom <= 1e-3, {
                        "measured": v, "expected": nom,
                    })
            w200 = req_num("PROBE_ANGVEL_CLAMP", "omega_200_clamped_to_60pi", m, "omega_200_after")
            if w200 is not None:
                add_check("PROBE_ANGVEL_CLAMP", "omega_200_clamped_to_60pi", abs(w200 - W_CLAMP_188_5) <= 0.05, {
                    "measured": w200, "expected_60pi": W_CLAMP_188_5, "abs_err": abs(w200 - W_CLAMP_188_5),
                })

        # 14. PROBE_WORKER_POOL
        if "PROBE_WORKER_POOL" in gate_map and isinstance(gate_map["PROBE_WORKER_POOL"].get("metrics"), Mapping):
            m = gate_map["PROBE_WORKER_POOL"]["metrics"]
            ao = req_num("PROBE_WORKER_POOL", "alignedAnglesOffset_mod8", m, "alignedAnglesOffset")
            sl = req_num("PROBE_WORKER_POOL", "snapshotByteLength_mod8", m, "snapshotByteLength")
            if ao is not None and sl is not None:
                add_check("PROBE_WORKER_POOL", "align8_layout", ao > 0 and ao % 8 == 0 and sl > ao and sl % 8 == 0, {
                    "alignedAnglesOffset": ao, "snapshotByteLength": sl,
                })
            for bk in (
                "oddBodyAlignment",
                "exceptionSafeCommit",
                "detachVerifiedOnAll4",
                "exhaustionSkipsGracefully",
                "all4RecycledFree",
                "rejectsStaleEpoch",
                "rejectsRunIdMismatch",
                "rejectsStaleGeneration",
                "rejectsByteLengthMismatch",
            ):
                bv = req_bool("PROBE_WORKER_POOL", bk, m, bk)
                if bv is not None:
                    add_check("PROBE_WORKER_POOL", bk, bv is True, {bk: bv})
            rmp = req_num("PROBE_WORKER_POOL", "recycleMessagesProcessed_ge_4", m, "recycleMessagesProcessed")
            if rmp is not None:
                add_check("PROBE_WORKER_POOL", "recycleMessagesProcessed_ge_4", rmp >= 4, {"recycleMessagesProcessed": rmp})

        # 15. PERF_P0 + performance block cross-check
        if "PERF_P0" in gate_map and isinstance(gate_map["PERF_P0"].get("metrics"), Mapping):
            m = gate_map["PERF_P0"]["metrics"]
            sp50 = req_num("PERF_P0", "smallTickP50Ms", m, "smallTickP50Ms")
            sp95 = req_num("PERF_P0", "smallTickP95Ms", m, "smallTickP95Ms")
            sp99 = req_num("PERF_P0", "smallTickP99Ms", m, "smallTickP99Ms")
            sbud = req_num("PERF_P0", "smallTickBudgetP95Ms", m, "smallTickBudgetP95Ms")
            smet = req_bool("PERF_P0", "smallTickMeets4msTarget", m, "smallTickMeets4msTarget")
            if None not in (sp50, sp95, sp99, sbud, smet):
                add_check("PERF_P0", "small_tick_budget_le_4ms", (
                    sbud == 4.0 and smet is True and 0.0 < sp50 <= sp95 <= sp99 and sp95 <= 4.0
                ), {"p50": sp50, "p95": sp95, "p99": sp99, "budget": sbud, "meets": smet})

            mp50 = req_num("PERF_P0", "maxTickP50Ms", m, "maxTickP50Ms")
            mp95 = req_num("PERF_P0", "maxTickP95Ms", m, "maxTickP95Ms")
            mp99 = req_num("PERF_P0", "maxTickP99Ms", m, "maxTickP99Ms")
            if None not in (mp50, mp95, mp99):
                add_check("PERF_P0", "max_tick_budget_lt_8_33ms", 0.0 < mp50 <= mp95 <= mp99 and mp95 < 8.33, {
                    "p50": mp50, "p95": mp95, "p99": mp99, "budget": 8.33,
                })

            for sk in ("snapshotSmallP95Ms", "restoreSmallP95Ms", "snapshotMaxP95Ms", "restoreMaxP95Ms"):
                sv = req_num("PERF_P0", f"{sk}_positive", m, sk)
                if sv is not None:
                    add_check("PERF_P0", f"{sk}_positive", 0.0 < sv <= 20.0, {"measured_ms": sv})

            sbs = req_num("PERF_P0", "snapshotBytesSmall", m, "snapshotBytesSmall")
            sbm = req_num("PERF_P0", "snapshotBytesMax", m, "snapshotBytesMax")
            wmb = req_num("PERF_P0", "wasmMemoryBytes", m, "wasmMemoryBytes")
            if None not in (sbs, sbm, wmb):
                add_check("PERF_P0", "snapshot_and_wasm_memory_positive", sbs > 0 and sbm > sbs and wmb > 0, {
                    "snapshotBytesSmall": sbs, "snapshotBytesMax": sbm, "wasmMemoryBytes": wmb,
                })

            perf = data.get("performance")
            if isinstance(perf, Mapping):
                p_sm = perf.get("smallFixtureStepMs", {})
                p_mx = perf.get("maxFixtureStepMs", {})
                cross_ok = (
                    isinstance(p_sm, Mapping)
                    and isinstance(p_mx, Mapping)
                    and _get_num(p_sm, "p95Ms") == sp95
                    and _get_num(p_mx, "p95Ms") == mp95
                    and _get_num(perf, "wasmMemoryBytes") == wmb
                )
                add_check("PERF_P0", "performance_block_cross_consistency", cross_ok, {
                    "gateSmallP95": sp95,
                    "perfSmallP95": p_sm.get("p95Ms") if isinstance(p_sm, Mapping) else None,
                    "gateMaxP95": mp95,
                    "perfMaxP95": p_mx.get("p95Ms") if isinstance(p_mx, Mapping) else None,
                })
            else:
                add_check("PERF_P0", "performance_block_present", False, {
                    "error": "missing_or_invalid_performance_block",
                    "type": type(perf).__name__,
                })

    passed_all = len(errors) == 0 and len(checks) > 0
    return {
        "status": "PASS" if passed_all else "FAIL",
        "schema": "pr6_bench_8gate" if is_pr6_schema else "browser_p0_15gate",
        "report_path": source_label,
        "gates_found": sorted(gate_map.keys()),
        "check_count": len(checks),
        "failed_count": len(errors),
        "checks": checks,
        "errors": errors,
    }


def verify_report(report_path: Path, oracle_self_test: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    try:
        raw_text = report_path.read_text(encoding="utf-8")
        data = json.loads(raw_text)
    except Exception as exc:
        return {
            "status": "FAIL",
            "report_path": str(report_path),
            "check_count": 0,
            "failed_count": 1,
            "checks": [],
            "errors": [f"Failed to read/parse JSON report: {exc}"],
        }
    return verify_report_data(data, source_label=str(report_path), oracle_self_test=oracle_self_test)


def _validate_out_path(out_path: str) -> Path:
    resolved = Path(out_path).resolve()
    if str(resolved) == "/tmp" or str(resolved).startswith("/tmp/"):
        raise ValueError(f"Refusing to write to /tmp path: {resolved}")
    return resolved


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Unified FORGE ARENA P0 Analytical Physics Oracle & Anti-Fabrication Verifier"
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="Run all 7 analytical oracle sections and print JSON to stdout (zero file writes).",
    )
    parser.add_argument(
        "--verify",
        metavar="REPORT_JSON",
        help="Strictly verify a P0 report JSON against independent Python analytical physics & Spec v1.3 tolerances.",
    )
    parser.add_argument(
        "--out",
        metavar="OUT_JSON",
        help="Optional explicit output file path (never writes unless specified; rejects /tmp).",
    )
    args = parser.parse_args(argv)

    if not args.self_test and not args.verify:
        args.self_test = True

    result: Dict[str, Any] = {}
    ok = True
    st: Optional[Dict[str, Any]] = None

    if args.self_test:
        st = run_self_test()
        result["self_test"] = st
        if st["overall_status"] != "PASS":
            ok = False

    if args.verify:
        vr = verify_report(Path(args.verify), oracle_self_test=st)
        result["verify"] = vr
        if vr["status"] != "PASS":
            ok = False

    payload = result["self_test"] if (args.self_test and not args.verify) else (
        result["verify"] if (args.verify and not args.self_test) else result
    )

    json_str = json.dumps(payload, indent=2, allow_nan=False)
    if args.out:
        out_p = _validate_out_path(args.out)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(json_str + "\n", encoding="utf-8")

    print(json_str)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
