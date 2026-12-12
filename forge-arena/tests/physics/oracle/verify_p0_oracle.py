#!/usr/bin/env python3
"""
Unified Analytical Python Oracle for FORGE ARENA P0 Physics Verification
Compliant with Design Spec v1.3 Sections 2.1, 5, 6.2, 6.2.5, and 14.2.

Zero-side-effect CLI:
  --self-test           Run all 7 analytical oracle sections and print JSON to stdout (writes NO files).
  --verify <report.json> Strictly verify a P0 bench/test report JSON (supports both list-shaped
                        {"gates": [...]} and dict-shaped {"PH01": {...}} schemas). Fails if ANY
                        required gate is missing, NOT_RUN, FAIL, or contains non-finite metrics.
  --out <path>          Explicitly write output JSON to <path> (rejects /tmp paths).
"""

from __future__ import annotations

import argparse
import json
import math
import os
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

REQUIRED_GATES = ("PH01", "PH02", "PH04", "PH05", "PH06")


# =============================================================================
# Helper math utilities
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
# Section 1: PH01 — Freefall (K=1 & K=8 + g=9.5 negative control)
# =============================================================================
def compute_ph01() -> Dict[str, Any]:
    y0 = 10.0
    t_total = 1.0

    def semi_implicit_euler(g: float, dt: float, steps: int) -> Tuple[float, float]:
        # Exact closed-form for v_{k+1} = v_k - g*dt, y_{k+1} = y_k + v_{k+1}*dt
        v_n = -g * dt * steps
        y_n = y0 - g * (dt * dt) * (steps * (steps + 1) / 2.0)
        return y_n, v_n

    y_cont = y0 - 0.5 * G_STD * (t_total ** 2)
    v_cont = -G_STD * t_total

    # K=1: 120 steps at dt=1/120
    y_k1, v_k1 = semi_implicit_euler(G_STD, OUTER_DT, 120)
    # K=8 (240Hz substep, 240 steps)
    y_k8, v_k8 = semi_implicit_euler(G_STD, SUBSTEP_DT, 240)

    # Negative control: wrong gravity g=9.5 m/s^2 at 240Hz
    y_wrong, v_wrong = semi_implicit_euler(G_WRONG, SUBSTEP_DT, 240)
    wrong_err_vs_k8 = abs(y_wrong - y_k8)
    wrong_err_vs_cont = abs(y_wrong - y_cont)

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
        "negative_g9_5": {
            "y_1s": y_wrong,
            "v_1s": v_wrong,
            "err_vs_K8": wrong_err_vs_k8,
            "err_vs_cont": wrong_err_vs_cont,
            "rejected_at_1mm_tol": wrong_err_vs_k8 > 0.001,
        },
    }


# =============================================================================
# Section 2: PH02 — Mass, Inertia & Torque-Free Precession (Vector L)
# =============================================================================
def compute_ph02() -> Dict[str, Any]:
    # 1. Rotated 30 deg L-shape composite (two boxes)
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

    # 2. W140 & W210 cylinders + sphere
    I_w140 = _cylinder_x_inertia(0.85, 0.08, 0.14)
    I_w210 = _cylinder_x_inertia(1.80, 0.11, 0.21)
    I_sphere = _sphere_inertia(2.0, 0.25)

    # 3. Near-degenerate inertia tensor (eps = 1e-10)
    eps = 1e-10
    I_near_deg = R30 @ np.diag([0.05, 0.05 + eps, 0.08]) @ R30.T
    ev_nd, Q_nd = np.linalg.eigh(I_near_deg)
    rel_frob_nd = float(np.linalg.norm(Q_nd @ np.diag(ev_nd) @ Q_nd.T - I_near_deg, "fro") / np.linalg.norm(I_near_deg, "fro"))

    # 4. Torque-free Euler precession: SciPy RK45 (or RK4 fallback) tracking VECTOR L in world frame
    I_prec = np.array([0.04, 0.07, 0.11], dtype=np.float64)
    omega0 = np.array([3.0, 2.0, 1.5], dtype=np.float64)
    q0 = np.array([0.0, 0.0, 0.0, 1.0], dtype=np.float64)

    def rhs(_t: float, y: np.ndarray) -> np.ndarray:
        q = y[:4]
        w = y[4:7]
        q_norm = q / np.linalg.norm(q)
        # dq/dt = 0.5 * q * [wx, wy, wz, 0]
        dq = 0.5 * _quat_mul(q_norm, np.array([w[0], w[1], w[2], 0.0]))
        # I * dw/dt = -w x (I * w)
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
        # High-accuracy RK4 fallback (2000 steps)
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

    # W140 flat-wheel check: Ix > Iy = Iz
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
    max_mul_vs_avg_diff = 0.0
    max_mul_vs_min_diff = 0.0
    max_mul_vs_max_diff = 0.0

    for m_name, mu_m in FRICTION_MACHINE.items():
        for t_name, mu_t in FRICTION_TERRAIN.items():
            # Spec stores sqrt(mu) on each collider with Multiply combine rule -> mu_eff = sqrt(mu_m * mu_t)
            c_m = math.sqrt(mu_m)
            c_t = math.sqrt(mu_t)
            mu_mul = c_m * c_t
            mu_avg = 0.5 * (c_m + c_t)
            mu_min = min(c_m, c_t)
            mu_max = max(c_m, c_t)

            max_mul_vs_avg_diff = max(max_mul_vs_avg_diff, abs(mu_mul - mu_avg))
            max_mul_vs_min_diff = max(max_mul_vs_min_diff, abs(mu_mul - mu_min))
            max_mul_vs_max_diff = max(max_mul_vs_max_diff, abs(mu_mul - mu_max))

            pairs.append({
                "pair": f"{m_name}_on_{t_name}",
                "mu_machine": mu_m,
                "mu_terrain": mu_t,
                "stored_sqrt_m": c_m,
                "stored_sqrt_t": c_t,
                "mu_eff_multiply": mu_mul,
                "critical_angle_deg": math.degrees(math.atan(mu_mul)),
                "mu_if_average": mu_avg,
                "mu_if_min": mu_min,
                "mu_if_max": mu_max,
            })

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
    # 1. 1D central collision (m1=2.0, v1=4.0; m2=3.0, v2=-1.0)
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

    # 2. 3D oblique impact against static ground (normal = +Y)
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

    # 3. Static resting equilibrium
    m_static = 2.5
    normal_force_static = m_static * G_STD

    passed = ok_1d and cone_ok and abs(normal_force_static - 2.5 * G_STD) < 1e-12
    return {
        "status": "PASS" if passed else "FAIL",
        "collision_1d": cases_1d,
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

    # Voltage command clamped to [-V_LIM, V_LIM]
    v_cmd = max(-V_LIM, min(V_LIM, cmd * v_bus))
    emf = Ke * omega_m
    i_raw = (v_cmd - emf) / R
    i_max = tau_max / Kt
    i_clamped = max(-i_max, min(i_max, i_raw))
    v_eff = emf + i_clamped * R
    p_elec = v_eff * i_clamped

    # Per-motor power cap (motoring only; regen not limited upward)
    if p_elec > P_lim and v_eff != 0.0:
        # Solve (emf + i*R)*i = P_lim for i with same sign as i_clamped
        sign_i = 1.0 if i_clamped >= 0 else -1.0
        # R*i^2 + emf*i - P_lim = 0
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
    """Solve shared scale alpha in [0, 1] via bisection so sum(max(0, P_i(alpha))) + COMPUTER_POWER_W <= p_cap_total."""
    p_avail = max(0.0, p_cap_total - COMPUTER_POWER_W)

    def bus_load(alpha: float) -> float:
        total = 0.0
        for name, cmd, omega_m in motor_specs:
            ev = _motor_eval(name, alpha * cmd, omega_m)
            # No-regen-offset: negative electrical power clamped to 0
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
    # Single-motor sanity for M200 and M400
    m200_stall = _motor_eval("M200", 1.0, 0.0)
    m400_stall = _motor_eval("M400", 1.0, 0.0)

    # 4xM400 bus limiting at 2kW and 1kW
    # Operating point where each M400 draws ~380W -> 4x ~ 1520W (under 2kW, over 1kW)
    # and high-load point near 400W each -> compare 24-iter vs 80-iter bisection
    fleet_high = [("M400", 1.0, 260.0)] * 4
    res_2kw_24 = _solve_bus_scale(fleet_high, 2000.0, BISECTION_ITERS)
    res_1kw_24 = _solve_bus_scale(fleet_high, 1000.0, BISECTION_ITERS)
    res_1kw_80 = _solve_bus_scale(fleet_high, 1000.0, 80)
    bisection_diff = abs(res_1kw_24["alpha"] - res_1kw_80["alpha"])

    # No-regen-offset test: 2 motors motoring + 2 motors regenerating
    # Regenerating motor: cmd=0.0, omega_m=400 rad/s -> emf > 0, i < 0, p_elec < 0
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

    # Continuous 1W blend band check around P_avail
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
    # TGS-8 passive brake model:
    # Effective implicit damping: omega_{k+1} = omega_k / (1 + c_eff * dt / I) when unsaturated,
    # or capped by |tau_brake| <= tau_max.
    I_wheel = 0.00833  # W140
    tau_max = 4.0  # N*m
    c_damp = 2.0  # N*m*s/rad
    dt = SUBSTEP_DT

    # 1. Zero-crossing non-reversal check from small positive omega
    omega = 0.05
    reversed_sign = False
    for _ in range(120):
        # Implicit clamped passive brake impulse
        tau_req = c_damp * omega
        tau_applied = min(tau_max, abs(tau_req))
        delta_w_max = (tau_applied * dt) / I_wheel
        if abs(omega) <= delta_w_max:
            omega = 0.0
        else:
            omega -= math.copysign(delta_w_max, omega)
        if omega < -1e-15:
            reversed_sign = True

    # 2. Hill-hold vs slip threshold
    # Wheel radius r = 0.14m, m_share = 5.0 kg
    r = 0.14
    m_share = 5.0
    theta_hold_deg = 20.0
    theta_slip_deg = 45.0
    tau_grav_hold = m_share * G_STD * math.sin(math.radians(theta_hold_deg)) * r
    tau_grav_slip = m_share * G_STD * math.sin(math.radians(theta_slip_deg)) * r
    # Choose brake max torque between hold and slip
    tau_brake_cap = 3.5
    holds_at_20deg = tau_grav_hold < tau_brake_cap
    slips_at_45deg = tau_grav_slip > tau_brake_cap

    # 3. Negative control: un-clamped explicit Euler with oversized damping WOULD reverse sign
    omega_explicit_bad = 0.05
    tau_bad = c_damp * omega_explicit_bad
    # If someone applies full tau_max blindly in wrong/unclamped explicit step:
    omega_after_bad = omega_explicit_bad - (tau_max * dt) / I_wheel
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
    # Rapier's internal angular velocity clamp at dt=1/240 is 0.25 * pi / dt = 60 * pi rad/s
    w_clamp = 60.0 * math.pi  # 188.49555921538757 rad/s
    w_m_noload = V_NOM / MOTORS["M200"]["Ke"]  # 24.0 / 0.0382 = 628.2722513089005 rad/s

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
                # Mechanical power entering gear = tau_m * w_m_at_clamp; delivered to joint = eff * P_mech_m
                # Phantom energy sink at clamp = mechanical shaft power absorbed by artificial velocity clamp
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

    # Verify expected exact values for ratio 1 and 3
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
        "oracle_version": "1.0-unified",
        "overall_status": "PASS" if all_pass else "FAIL",
        "has_scipy": HAS_SCIPY,
        "non_finite_issues": non_finite,
        "sections": sections,
    }


# =============================================================================
# Strict Report Verifier (List-shaped & Dict-shaped schemas)
# =============================================================================
def _extract_gate_map(report: Mapping[str, Any]) -> Dict[str, Mapping[str, Any]]:
    """
    Normalize both supported report schemas into a dict mapping gate_id -> gate_record:
      1) List-shaped: {"gates": [{"id": "PH01", "status": "PASS", ...}, ...]}
      2) Dict-shaped: {"gates": {"PH01": {"status": "PASS", ...}}} OR {"PH01": {"status": "PASS", ...}}
    """
    gate_map: Dict[str, Mapping[str, Any]] = {}
    gates_field = report.get("gates")
    if isinstance(gates_field, list):
        for entry in gates_field:
            if isinstance(entry, Mapping):
                gid = entry.get("id") or entry.get("gateId") or entry.get("gate")
                if isinstance(gid, str):
                    gate_map[gid] = entry
    elif isinstance(gates_field, Mapping):
        for gid, entry in gates_field.items():
            if isinstance(entry, Mapping):
                gate_map[str(gid)] = entry
    else:
        for gid, entry in report.items():
            if isinstance(entry, Mapping) and ("status" in entry or "passed" in entry or "metrics" in entry):
                gate_map[str(gid)] = entry
    return gate_map


def verify_report(report_path: Path) -> Dict[str, Any]:
    errors: List[str] = []
    try:
        raw_text = report_path.read_text(encoding="utf-8")
        # Parse allowing NaN/Infinity so we can explicitly detect and reject them!
        data = json.loads(raw_text)
    except Exception as exc:
        return {
            "status": "FAIL",
            "report_path": str(report_path),
            "errors": [f"Failed to read/parse JSON report: {exc}"],
        }

    if not isinstance(data, Mapping):
        return {
            "status": "FAIL",
            "report_path": str(report_path),
            "errors": ["Report root must be a JSON object."],
        }

    # Check global non-finite values
    non_finite = _check_all_finite(data)
    for nf in non_finite:
        errors.append(f"Non-finite numeric value: {nf}")

    gate_map = _extract_gate_map(data)
    checked_gates: Dict[str, str] = {}

    for req_gate in REQUIRED_GATES:
        entry = gate_map.get(req_gate)
        if entry is None:
            checked_gates[req_gate] = "MISSING"
            errors.append(f"Required gate {req_gate} is missing.")
            continue

        status_raw = entry.get("status")
        if status_raw is None and isinstance(entry.get("passed"), bool):
            status_str = "PASS" if entry["passed"] else "FAIL"
        else:
            status_str = str(status_raw).upper() if status_raw is not None else "UNKNOWN"

        checked_gates[req_gate] = status_str
        if status_str != "PASS":
            errors.append(f"Required gate {req_gate} has status {status_str} (expected PASS).")

    # Also fail if ANY additional present gate is NOT_RUN or FAIL
    for gid, entry in gate_map.items():
        if gid in checked_gates:
            continue
        status_raw = entry.get("status")
        if status_raw is not None:
            status_str = str(status_raw).upper()
            checked_gates[gid] = status_str
            if status_str in ("FAIL", "NOT_RUN", "ERROR", "ABORTED"):
                errors.append(f"Gate {gid} has non-passing status {status_str}.")

    return {
        "status": "PASS" if len(errors) == 0 else "FAIL",
        "report_path": str(report_path),
        "checked_gates": checked_gates,
        "errors": errors,
    }


def _validate_out_path(out_path: str) -> Path:
    resolved = Path(out_path).resolve()
    if str(resolved) == "/tmp" or str(resolved).startswith("/tmp/"):
        raise ValueError(f"Refusing to write to /tmp path: {resolved}")
    return resolved


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Unified FORGE ARENA P0 Analytical Physics Oracle"
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="Run all 7 analytical oracle sections and print JSON to stdout (zero file writes).",
    )
    parser.add_argument(
        "--verify",
        metavar="REPORT_JSON",
        help="Strictly verify a P0 report JSON (supports list-shaped and dict-shaped gate schemas).",
    )
    parser.add_argument(
        "--out",
        metavar="OUT_JSON",
        help="Optional explicit output file path (never writes unless specified; rejects /tmp).",
    )
    args = parser.parse_args(argv)

    if not args.self_test and not args.verify:
        # Default to self-test if no mode specified
        args.self_test = True

    result: Dict[str, Any] = {}
    ok = True

    if args.self_test:
        st = run_self_test()
        result["self_test"] = st
        if st["overall_status"] != "PASS":
            ok = False

    if args.verify:
        vr = verify_report(Path(args.verify))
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
