#!/usr/bin/env python3
"""
FORGE ARENA P0 — Independent QA Python Numerical Verification Oracle
====================================================================
Completely independent reference calculations built with NumPy & SciPy
against FORGE_ARENA_design_v1.3.md (Sections 2.1, 4, 5, 6, 9, 14).

Capabilities:
  1. PH01: Rapier 0.21.0 TGS semi-implicit Euler discrete analytical solution
           (h = dt / solver_iterations, default solver_iterations = 8) across
           60/120/240/480 Hz, continuous-vs-discrete error, O(dt) first-order
           convergence slope, and g=9.5 negative control check.
  2. PH02: Analytical mass, COM, inertia tensor, canonical eigendecomposition
           for 4 composite rigid body classes (non-diagonal L-shape, degenerate
           sphere, axisymmetric cylinder/tube, near-degenerate eigenvalues),
           plus SciPy solve_ivp(RK45) torque-free Euler rotational dynamics.
  3. PH04: Coulomb friction ramp critical angle atan(sqrt(mu_a * mu_b)) and
           +/-2 deg static/sliding acceleration oracle across all 5 required
           material pairs (including rubber-wet for combine-rule discrimination).
  4. PH05: 1D & 3D isolated collision analytical oracle (e=0.05 and e=1.0),
           momentum conservation, restitution coefficient, and static fixture.
  5. Sec 6.2.1-6.2.3: Independent Python oracle for local current interval
           [lo, hi], fixed 24-step bisection lambda, gear efficiency blend f(p0),
           and energy balance E_bus - E_dump = Wj + Wgear + E_cu.
  6. Bench JSON verification mode: pass an actual measured JSON (e.g.
           docs/p0/p0-bench-chromium.json) via CLI to cross-check measured
           adapter outputs against the independent analytical oracle and emit
           a structured PASS/FAIL JSON report.

Usage:
  python3 verify_p0_oracle.py
  python3 verify_p0_oracle.py --self-test
  python3 verify_p0_oracle.py docs/p0/p0-bench-chromium.json
  python3 verify_p0_oracle.py --verify docs/p0/p0-bench-chromium.json --out report.json
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
from scipy.integrate import solve_ivp

# =============================================================================
# Spec Constants (FORGE_ARENA_design_v1.3.md Sections 3.1, 4, 6.1, 6.2, 6.3)
# =============================================================================

G_STANDARD = 9.80665  # m/s^2
DEFAULT_TGS_SOLVER_ITERATIONS = 8  # Rapier 0.21.0 TGS internal substeps per world.step(dt)

MATERIAL_MU: Dict[str, float] = {
    "rubber": 0.95,
    "metal": 0.35,
    "polymer": 0.30,
    "asphalt": 0.85,
    "gravel": 0.55,
    "wet": 0.35,
    "rock": 0.75,
}

MOTOR_CATALOG: Dict[str, Dict[str, float]] = {
    "M200": {
        "R": 0.70,
        "Kt": 0.0382,
        "Ke": 0.0382,
        "tau_max": 0.8,
        "P_rated": 200.0,
    },
    "M400": {
        "R": 0.35,
        "Kt": 0.0382,
        "Ke": 0.0382,
        "tau_max": 1.6,
        "P_rated": 400.0,
    },
}

GEAR_EFFICIENCY: Dict[int, float] = {
    1: 0.95,
    3: 0.92,
    5: 0.90,
    10: 0.87,
    20: 0.82,
}

V_NOMINAL = 24.0
V_LIM_DEFAULT = 24.0 - 0.002
P_RATED_MARGIN = 0.02
COMPUTER_POWER_W = 2.0
P_BLEND_DEFAULT = 1.0
BISECTION_ITERS = 24


# =============================================================================
# 1. PH01 — Free Fall (Rapier TGS Semi-Implicit Euler Discrete & Continuous Oracle)
# =============================================================================


def ph01_oracle(
    y0: float = 1.0,
    v0: float = 0.0,
    t_eval: float = 0.3,
    g: float = G_STANDARD,
    step_frequencies_hz: Sequence[int] = (60, 120, 240, 480),
    solver_iterations: int = DEFAULT_TGS_SOLVER_ITERATIONS,
) -> Dict[str, Any]:
    """
    Analytical Rapier 0.21.0 TGS semi-implicit Euler solution for 1D vertical free fall.
    Each world.step(dt) subdivides into solver_iterations substeps of h = dt / solver_iterations:
      v_n = v_{n-1} - g * h = v0 - g * t
      y_disc(t) = y0 + v0 * t - 0.5 * g * t^2 - 0.5 * g * t * h
                = y_cont(t) - 0.5 * g * t * (dt / solver_iterations)
    """
    y_cont = y0 + v0 * t_eval - 0.5 * g * (t_eval**2)
    v_cont = v0 - g * t_eval

    cases: Dict[str, Dict[str, float]] = {}
    dts: List[float] = []
    pos_errs: List[float] = []

    for hz in step_frequencies_hz:
        dt = 1.0 / float(hz)
        h = dt / float(solver_iterations)
        k = int(round(t_eval * hz))
        t_exact = k * dt
        n_sub = k * solver_iterations
        v_disc = v0 - g * t_exact
        y_cont_k = y0 + v0 * t_exact - 0.5 * g * (t_exact**2)
        y_disc = y0 + v0 * t_exact - 0.5 * g * (h**2) * n_sub * (n_sub + 1)
        pos_err = abs(y_cont_k - y_disc)
        y_single_step_euler = y_cont_k - 0.5 * g * t_exact * dt

        cases[f"{hz}Hz"] = {
            "hz": float(hz),
            "dt": dt,
            "h_tgs": h,
            "solver_iterations": float(solver_iterations),
            "steps": float(k),
            "t_eval": t_exact,
            "y_disc": y_disc,
            "v_disc": v_disc,
            "y_cont": y_cont_k,
            "v_cont": v0 - g * t_exact,
            "pos_err_vs_cont_m": pos_err,
            "pos_err_vs_cont_cm": pos_err * 100.0,
            "analytical_err_formula_m": 0.5 * g * t_exact * h,
            "single_step_euler_y_ref": y_single_step_euler,
        }
        dts.append(dt)
        pos_errs.append(pos_err)

    # First-order convergence slope via log-log linear regression on 60/120/240 Hz
    slope_60_240 = float(
        np.polyfit(np.log(np.array(dts[:3])), np.log(np.array(pos_errs[:3])), 1)[0]
    )
    slope_all = float(
        np.polyfit(np.log(np.array(dts)), np.log(np.array(pos_errs)), 1)[0]
    )

    # Negative control: g = 9.5 m/s^2 misimplementation evaluated against TGS discrete solution
    g_bad = 9.5
    h_240 = (1.0 / 240.0) / float(solver_iterations)
    y_bad_240 = y0 + v0 * t_eval - 0.5 * g_bad * (t_eval**2) - 0.5 * g_bad * t_eval * h_240
    v_bad_240 = v0 - g_bad * t_eval
    y_good_240 = cases["240Hz"]["y_disc"]
    v_good_240 = cases["240Hz"]["v_disc"]
    neg_pos_diff_m = abs(y_bad_240 - y_good_240)
    neg_vel_diff_mps = abs(v_bad_240 - v_good_240)
    neg_fails_gate = (neg_pos_diff_m > 1e-3) and (neg_vel_diff_mps > 1e-3)

    expected_err_120_m = 0.5 * g * t_eval * ((1.0 / 120.0) / float(solver_iterations))
    expected_err_240_m = 0.5 * g * t_eval * ((1.0 / 240.0) / float(solver_iterations))

    return {
        "g": g,
        "solver_iterations": solver_iterations,
        "y0": y0,
        "v0": v0,
        "t_eval": t_eval,
        "y_cont": y_cont,
        "v_cont": v_cont,
        "cases": cases,
        "convergence_slope_60_120_240": slope_60_240,
        "convergence_slope_all": slope_all,
        "negative_g9_5": {
            "g_bad": g_bad,
            "pos_diff_at_240Hz_m": neg_pos_diff_m,
            "vel_diff_at_240Hz_mps": neg_vel_diff_mps,
            "exceeds_1mm_and_1mmps_thresholds": neg_fails_gate,
        },
        "self_check_pass": (
            abs(slope_60_240 - 1.0) < 1e-9
            and abs(cases["120Hz"]["pos_err_vs_cont_m"] - expected_err_120_m) < 1e-12
            and abs(cases["240Hz"]["pos_err_vs_cont_m"] - expected_err_240_m) < 1e-12
            and neg_fails_gate
        ),
    }


# =============================================================================
# 2. PH02 — Composite Rigid Bodies & Torque-Free Euler Dynamics (RK45 Oracle)
# =============================================================================


def box_inertia(m: float, sx: float, sy: float, sz: float) -> np.ndarray:
    return np.diag(
        [
            m / 12.0 * (sy**2 + sz**2),
            m / 12.0 * (sx**2 + sz**2),
            m / 12.0 * (sx**2 + sy**2),
        ]
    )


def cylinder_x_inertia(
    m: float, length: float, outer_r: float, inner_r: float = 0.0
) -> np.ndarray:
    r2_sum = outer_r**2 + inner_r**2
    ix = 0.5 * m * r2_sum
    iyz = (m / 12.0) * (3.0 * r2_sum + length**2)
    return np.diag([ix, iyz, iyz])


def sphere_inertia(m: float, radius: float) -> np.ndarray:
    i = 0.4 * m * (radius**2)
    return np.diag([i, i, i])


def rotation_matrix_to_canonical_quat(R: np.ndarray) -> np.ndarray:
    """
    Convert proper orthogonal 3x3 matrix R (det=+1) to quaternion [x, y, z, w]
    and apply Spec Section 9 canonicalization:
      - normalize
      - snap |c| < 1e-12 to 0
      - first non-zero component in (w, x, y, z) order made positive
    """
    trace = float(np.trace(R))
    if trace > 0.0:
        s = 2.0 * math.sqrt(trace + 1.0)
        w = 0.25 * s
        x = (R[2, 1] - R[1, 2]) / s
        y = (R[0, 2] - R[2, 0]) / s
        z = (R[1, 0] - R[0, 1]) / s
    elif R[0, 0] > R[1, 1] and R[0, 0] > R[2, 2]:
        s = 2.0 * math.sqrt(1.0 + R[0, 0] - R[1, 1] - R[2, 2])
        w = (R[2, 1] - R[1, 2]) / s
        x = 0.25 * s
        y = (R[0, 1] + R[1, 0]) / s
        z = (R[0, 2] + R[2, 0]) / s
    elif R[1, 1] > R[2, 2]:
        s = 2.0 * math.sqrt(1.0 + R[1, 1] - R[0, 0] - R[2, 2])
        w = (R[0, 2] - R[2, 0]) / s
        x = (R[0, 1] + R[1, 0]) / s
        y = 0.25 * s
        z = (R[1, 2] + R[2, 1]) / s
    else:
        s = 2.0 * math.sqrt(1.0 + R[2, 2] - R[0, 0] - R[1, 1])
        w = (R[1, 0] - R[0, 1]) / s
        x = (R[0, 2] + R[2, 0]) / s
        y = (R[1, 2] + R[2, 1]) / s
        z = 0.25 * s

    q = np.array([x, y, z, w], dtype=np.float64)
    q /= np.linalg.norm(q)
    q = np.where(np.abs(q) < 1e-12, 0.0, q)
    # Canonical sign order: w, x, y, z
    for idx in (3, 0, 1, 2):
        if q[idx] != 0.0:
            if q[idx] < 0.0:
                q = -q
            break
    q = np.where(q == 0.0, 0.0, q)
    return q


def canonical_eigendecomposition(I_mat: np.ndarray) -> Dict[str, Any]:
    """
    Spec Section 5 symmetric 3x3 inertia eigendecomposition with canonical
    ordering, sign convention, degenerate cluster Gram-Schmidt, and residual check.
    """
    I_sym = 0.5 * (I_mat + I_mat.T)
    eigvals, Q = np.linalg.eigh(I_sym)  # ascending eigenvalues

    # Detect degenerate clusters (relative tolerance 1e-12)
    scale = max(float(np.max(np.abs(eigvals))), 1e-30)
    clusters: List[List[int]] = []
    cur = [0]
    for i in range(1, 3):
        if abs(eigvals[i] - eigvals[cur[0]]) / scale <= 1e-12:
            cur.append(i)
        else:
            clusters.append(cur)
            cur = [i]
    clusters.append(cur)

    Q_canon = Q.copy()
    basis_axes = [
        np.array([1.0, 0.0, 0.0]),
        np.array([0.0, 1.0, 0.0]),
        np.array([0.0, 0.0, 1.0]),
    ]

    for cl in clusters:
        if len(cl) == 3:
            Q_canon = np.eye(3, dtype=np.float64)
        elif len(cl) == 2:
            V = Q[:, cl]
            P = V @ V.T
            chosen: List[np.ndarray] = []
            for ax in basis_axes:
                v = P @ ax
                for u in chosen:
                    v = v - np.dot(u, v) * u
                nrm = float(np.linalg.norm(v))
                if nrm > 1e-9:
                    chosen.append(v / nrm)
                if len(chosen) == 2:
                    break
            Q_canon[:, cl[0]] = chosen[0]
            Q_canon[:, cl[1]] = chosen[1]

    # Sign canonicalization: max-abs component (tie-break X, Y, Z) positive
    for k in range(3):
        col = Q_canon[:, k]
        abs_col = np.abs(col)
        max_val = float(np.max(abs_col))
        for axis_idx in range(3):
            if abs_col[axis_idx] >= max_val - 1e-15:
                if col[axis_idx] < 0.0:
                    Q_canon[:, k] = -col
                break

    if np.linalg.det(Q_canon) < 0.0:
        Q_canon[:, 2] = -Q_canon[:, 2]

    recon = Q_canon @ np.diag(eigvals) @ Q_canon.T
    frob_norm = max(float(np.linalg.norm(I_sym, "fro")), 1e-30)
    rel_frob_err = float(np.linalg.norm(recon - I_sym, "fro") / frob_norm)
    ortho_err = float(np.linalg.norm(Q_canon.T @ Q_canon - np.eye(3), "fro"))
    det_val = float(np.linalg.det(Q_canon))
    tri_ok = bool(
        (eigvals[0] > 0.0)
        and (eigvals[0] + eigvals[1] >= eigvals[2] - 1e-12 * scale)
    )
    quat = rotation_matrix_to_canonical_quat(Q_canon)

    return {
        "principal_inertia": eigvals.tolist(),
        "principal_axes": Q_canon.tolist(),
        "principal_frame_quat": quat.tolist(),
        "rel_frob_error": rel_frob_err,
        "ortho_error": ortho_err,
        "det": det_val,
        "triangle_inequality_ok": tri_ok,
    }


def composite_mass_properties(
    parts: Sequence[Tuple[float, np.ndarray, np.ndarray, np.ndarray]]
) -> Dict[str, Any]:
    M = float(sum(p[0] for p in parts))
    com = sum(p[0] * p[1] for p in parts) / M
    I_tot = np.zeros((3, 3), dtype=np.float64)
    for m, r, R, I_loc in parts:
        d = r - com
        I_tot += R @ I_loc @ R.T + m * (
            float(np.dot(d, d)) * np.eye(3) - np.outer(d, d)
        )
    eig = canonical_eigendecomposition(I_tot)
    return {
        "mass_kg": M,
        "com": com.tolist(),
        "inertia_tensor": I_tot.tolist(),
        "sym_mat3": [
            float(I_tot[0, 0]),
            float(I_tot[1, 1]),
            float(I_tot[2, 2]),
            float(I_tot[0, 1]),
            float(I_tot[0, 2]),
            float(I_tot[1, 2]),
        ],
        **eig,
    }


def euler_torque_free_rk45(
    principal_inertia: Sequence[float],
    omega0_principal: Sequence[float],
    t_end: float = 1.0,
) -> Dict[str, Any]:
    I1, I2, I3 = [float(x) for x in principal_inertia]
    I_vec = np.array([I1, I2, I3], dtype=np.float64)
    w0 = np.array(omega0_principal, dtype=np.float64)

    def rhs(_t: float, w: np.ndarray) -> np.ndarray:
        return np.array(
            [
                ((I2 - I3) / I1) * w[1] * w[2],
                ((I3 - I1) / I2) * w[2] * w[0],
                ((I1 - I2) / I3) * w[0] * w[1],
            ],
            dtype=np.float64,
        )

    sol = solve_ivp(rhs, (0.0, t_end), w0, method="RK45", rtol=1e-12, atol=1e-14)
    w_end = sol.y[:, -1]
    L0 = float(np.linalg.norm(I_vec * w0))
    L_end = float(np.linalg.norm(I_vec * w_end))
    T0 = float(0.5 * np.sum(I_vec * (w0**2)))
    T_end = float(0.5 * np.sum(I_vec * (w_end**2)))

    return {
        "t_end": t_end,
        "omega0_principal": w0.tolist(),
        "omega_end_principal": w_end.tolist(),
        "L0": L0,
        "L_end": L_end,
        "rel_L_error": abs(L_end - L0) / max(L0, 1e-30),
        "T0": T0,
        "T_end": T_end,
        "rel_T_error": abs(T_end - T0) / max(T0, 1e-30),
    }


def ph02_oracle() -> Dict[str, Any]:
    l_shape = composite_mass_properties(
        [
            (2.0, np.array([0.0, 0.0, 0.0]), np.eye(3), box_inertia(2.0, 1.0, 0.2, 0.2)),
            (1.6, np.array([0.4, 0.5, 0.0]), np.eye(3), box_inertia(1.6, 0.2, 0.8, 0.2)),
        ]
    )
    l_euler = euler_torque_free_rk45(l_shape["principal_inertia"], [1.0, 2.0, 0.5], t_end=1.0)
    l_dzhanibekov = euler_torque_free_rk45(
        l_shape["principal_inertia"], [0.05, 5.0, 0.05], t_end=2.0
    )

    sphere = composite_mass_properties(
        [(2.5, np.array([0.1, -0.2, 0.3]), np.eye(3), sphere_inertia(2.5, 0.15))]
    )

    axisym = composite_mass_properties(
        [
            (
                1.8,
                np.array([0.0, 0.0, 0.0]),
                np.eye(3),
                cylinder_x_inertia(1.8, 0.11, 0.21, 0.0),
            )
        ]
    )

    theta = 0.73
    phi = -0.41
    Rz = np.array(
        [
            [math.cos(theta), -math.sin(theta), 0.0],
            [math.sin(theta), math.cos(theta), 0.0],
            [0.0, 0.0, 1.0],
        ]
    )
    Rx = np.array(
        [
            [1.0, 0.0, 0.0],
            [0.0, math.cos(phi), -math.sin(phi)],
            [0.0, math.sin(phi), math.cos(phi)],
        ]
    )
    R_rot = Rz @ Rx
    near_deg_cases: Dict[str, Any] = {}
    for eps_label, eps in [("0", 0.0), ("1e-13", 1e-13), ("1e-11", 1e-11), ("1e-6", 1e-6)]:
        I_diag = np.diag([1.0, 1.0 + eps, 1.5])
        I_rot = R_rot @ I_diag @ R_rot.T
        near_deg_cases[eps_label] = canonical_eigendecomposition(I_rot)

    all_ok = (
        l_shape["rel_frob_error"] <= 1e-10
        and l_euler["rel_L_error"] <= 1e-10
        and l_euler["rel_T_error"] <= 1e-10
        and sphere["rel_frob_error"] <= 1e-10
        and axisym["rel_frob_error"] <= 1e-10
        and all(
            v["rel_frob_error"] <= 1e-10 and abs(v["det"] - 1.0) <= 1e-12
            for v in near_deg_cases.values()
        )
    )

    return {
        "l_shape": l_shape,
        "l_shape_euler_rk45": l_euler,
        "l_shape_dzhanibekov_rk45": l_dzhanibekov,
        "sphere_degenerate": sphere,
        "axisymmetric_wheel_w210": axisym,
        "near_degenerate": near_deg_cases,
        "self_check_pass": all_ok,
    }


# =============================================================================
# 3. PH04 — Coulomb Friction Ramp Oracle
# =============================================================================


def ph04_oracle(g: float = G_STANDARD, delta_deg: float = 2.0) -> Dict[str, Any]:
    pairs = [
        ("rubber", "wet"),
        ("polymer", "rock"),
        ("metal", "asphalt"),
        ("rubber", "gravel"),
        ("rubber", "asphalt"),
        ("polymer", "wet"),
    ]
    results: Dict[str, Any] = {}
    for mat_a, mat_b in pairs:
        mu_a = MATERIAL_MU[mat_a]
        mu_b = MATERIAL_MU[mat_b]
        mu_geom = math.sqrt(mu_a * mu_b)
        theta_c_deg = math.degrees(math.atan(mu_geom))
        theta_minus_deg = theta_c_deg - delta_deg
        theta_plus_deg = theta_c_deg + delta_deg
        th_plus_rad = math.radians(theta_plus_deg)
        a_slide = g * (math.sin(th_plus_rad) - mu_geom * math.cos(th_plus_rad))

        mu_avg_raw = 0.5 * (mu_a + mu_b)
        mu_avg_sqrt = 0.5 * (math.sqrt(mu_a) + math.sqrt(mu_b))
        mu_min_raw = min(mu_a, mu_b)
        mu_mul_raw = mu_a * mu_b

        results[f"{mat_a}-{mat_b}"] = {
            "mu_a": mu_a,
            "mu_b": mu_b,
            "mu_geom": mu_geom,
            "critical_angle_deg": theta_c_deg,
            "static_test_angle_deg": theta_minus_deg,
            "slide_test_angle_deg": theta_plus_deg,
            "slide_accel_mps2": a_slide,
            "slide_disp_2s_m": 0.5 * a_slide * (2.0**2),
            "wrong_rules_critical_deg": {
                "average_raw": math.degrees(math.atan(mu_avg_raw)),
                "average_sqrt": math.degrees(math.atan(mu_avg_sqrt)),
                "min_raw": math.degrees(math.atan(mu_min_raw)),
                "multiply_raw_no_sqrt": math.degrees(math.atan(mu_mul_raw)),
            },
        }

    rw = results["rubber-wet"]
    rw_c = rw["critical_angle_deg"]
    discriminates_all = all(
        abs(ang - rw_c) > delta_deg for ang in rw["wrong_rules_critical_deg"].values()
    )

    return {
        "delta_deg": delta_deg,
        "pairs": results,
        "rubber_wet_discriminates_all_wrong_rules": discriminates_all,
        "self_check_pass": discriminates_all
        and all(v["slide_accel_mps2"] > 0.0 for v in results.values()),
    }


# =============================================================================
# 4. PH05 — 1D & 3D Isolated Collision Oracle
# =============================================================================


def solve_collision_3d(
    m1: float,
    v1: Sequence[float],
    m2: float,
    v2: Sequence[float],
    normal_1_to_2: Sequence[float],
    e: float,
) -> Dict[str, Any]:
    v1_arr = np.array(v1, dtype=np.float64)
    v2_arr = np.array(v2, dtype=np.float64)
    n = np.array(normal_1_to_2, dtype=np.float64)
    n /= np.linalg.norm(n)

    v_rel_n = float(np.dot(v1_arr - v2_arr, n))
    if v_rel_n <= 0.0:
        v1_p = v1_arr.copy()
        v2_p = v2_arr.copy()
        j = 0.0
    else:
        j = -(1.0 + e) * v_rel_n / (1.0 / m1 + 1.0 / m2)
        v1_p = v1_arr + (j / m1) * n
        v2_p = v2_arr - (j / m2) * n

    p_before = m1 * v1_arr + m2 * v2_arr
    p_after = m1 * v1_p + m2 * v2_p
    p_err_abs = float(np.linalg.norm(p_after - p_before))
    denom = max(
        float(m1 * np.linalg.norm(v1_arr) + m2 * np.linalg.norm(v2_arr)),
        1e-6,
    )
    p_err_norm = p_err_abs / denom
    v_rel_n_after = float(np.dot(v1_p - v2_p, n))
    e_meas = (-v_rel_n_after / v_rel_n) if v_rel_n > 0.0 else None

    return {
        "m1": m1,
        "m2": m2,
        "e": e,
        "v1_before": v1_arr.tolist(),
        "v2_before": v2_arr.tolist(),
        "normal": n.tolist(),
        "impulse_scalar": j,
        "v1_after": v1_p.tolist(),
        "v2_after": v2_p.tolist(),
        "p_before": p_before.tolist(),
        "p_after": p_after.tolist(),
        "p_err_abs": p_err_abs,
        "p_err_norm": p_err_norm,
        "e_measured": e_meas,
    }


def ph05_oracle() -> Dict[str, Any]:
    n_oblique = [math.sqrt(3.0) / 2.0, 0.5, 0.0]

    cases = {
        "caseA_asym_m2_m1_e0_05": solve_collision_3d(
            2.0, [2.0, 0.0, 0.0], 1.0, [-1.0, 0.0, 0.0], [1.0, 0.0, 0.0], 0.05
        ),
        "1d_equal_mass_e0_05": solve_collision_3d(
            1.0, [2.0, 0.0, 0.0], 1.0, [0.0, 0.0, 0.0], [1.0, 0.0, 0.0], 0.05
        ),
        "1d_equal_mass_e1_00": solve_collision_3d(
            1.0, [2.0, 0.0, 0.0], 1.0, [0.0, 0.0, 0.0], [1.0, 0.0, 0.0], 1.0
        ),
        "1d_zero_momentum_asym_e0_05": solve_collision_3d(
            1.0, [3.0, 0.0, 0.0], 3.0, [-1.0, 0.0, 0.0], [1.0, 0.0, 0.0], 0.05
        ),
        "1d_zero_momentum_asym_e1_00": solve_collision_3d(
            1.0, [3.0, 0.0, 0.0], 3.0, [-1.0, 0.0, 0.0], [1.0, 0.0, 0.0], 1.0
        ),
        "static_zero_vel": solve_collision_3d(
            1.0, [0.0, 0.0, 0.0], 2.0, [0.0, 0.0, 0.0], [1.0, 0.0, 0.0], 0.05
        ),
        "3d_oblique_e0_05": solve_collision_3d(
            1.5, [2.0, 0.5, -0.3], 2.5, [-0.4, 0.2, 0.1], n_oblique, 0.05
        ),
        "3d_oblique_e1_00": solve_collision_3d(
            1.5, [2.0, 0.5, -0.3], 2.5, [-0.4, 0.2, 0.1], n_oblique, 1.0
        ),
    }

    ok = all(c["p_err_norm"] <= 1e-12 for c in cases.values()) and (
        cases["static_zero_vel"]["p_err_abs"] <= 1e-12
    )
    return {"cases": cases, "self_check_pass": ok}


# =============================================================================
# 5. Section 6.2.1–6.2.3 — Motor, Battery Allocation & Energy Oracle
# =============================================================================


@dataclass(frozen=True)
class MotorInput:
    sku: str
    ratio: int
    u: float
    wm: float  # motor-side average angular velocity g * w [rad/s]


def oracle_local_current_interval(
    m: MotorInput,
    v_lim: float = V_LIM_DEFAULT,
    p_rated_margin: float = P_RATED_MARGIN,
) -> Optional[Tuple[float, float, float]]:
    if m.u == 0.0 or not (math.isfinite(m.u) and math.isfinite(m.wm)):
        return None
    cat = MOTOR_CATALOG[m.sku]
    R = cat["R"]
    Kt = cat["Kt"]
    Ke = cat["Ke"]
    tau_max = cat["tau_max"]
    p_lim = cat["P_rated"] - p_rated_margin

    sgn = 1.0 if m.u > 0.0 else -1.0
    i_req = abs(m.u) * tau_max / Kt
    hi = min(i_req, tau_max / Kt)
    lo = 0.0

    v_lo = (-v_lim - sgn * Ke * m.wm) / R
    v_hi = (v_lim - sgn * Ke * m.wm) / R
    lo = max(lo, v_lo)
    hi = min(hi, v_hi)

    if abs(m.wm) > 0.0:
        hi = min(hi, p_lim / (Kt * abs(m.wm)))

    if lo > hi:
        return None
    return (sgn, lo, hi)


def oracle_evaluate_drive_step(
    motors: Sequence[MotorInput],
    p_battery_max_w: float,
    e_motor_remaining_j: float,
    delta_s: float = 1.0 / 240.0,
    p_blend_w: float = P_BLEND_DEFAULT,
    v_lim: float = V_LIM_DEFAULT,
) -> Dict[str, Any]:
    p_cap = max(
        0.0, min(p_battery_max_w - COMPUTER_POWER_W, e_motor_remaining_j / delta_s)
    )
    p_guard = min(0.1, p_cap * 1e-4) if p_cap > 0.0 else 0.0
    p_alloc = max(0.0, p_cap - p_guard)

    intervals = [oracle_local_current_interval(m, v_lim=v_lim) for m in motors]

    def total_bus_power(lam: float) -> float:
        tot = 0.0
        for m, iv in zip(motors, intervals):
            if iv is None or lam == 0.0:
                continue
            sgn, lo, hi = iv
            x = lam * hi
            if x < lo:
                continue
            I = sgn * x
            cat = MOTOR_CATALOG[m.sku]
            p_i = max(0.0, cat["R"] * (I**2) + cat["Ke"] * m.wm * I)
            tot += p_i
        return tot

    if total_bus_power(1.0) <= p_alloc:
        lam = 1.0
    else:
        lo_lam, hi_lam = 0.0, 1.0
        for _ in range(BISECTION_ITERS):
            mid = 0.5 * (lo_lam + hi_lam)
            if total_bus_power(mid) <= p_alloc:
                lo_lam = mid
            else:
                hi_lam = mid
        lam = lo_lam

    per_motor: List[Dict[str, Any]] = []
    sum_bus_j = 0.0
    sum_dump_j = 0.0
    sum_wj_j = 0.0
    sum_wgear_j = 0.0
    sum_ecu_j = 0.0
    max_balance_err = 0.0

    for m, iv in zip(motors, intervals):
        cat = MOTOR_CATALOG[m.sku]
        eta = GEAR_EFFICIENCY[m.ratio]
        if iv is None or lam == 0.0:
            I = 0.0
        else:
            sgn, lo, hi = iv
            x = lam * hi
            I = 0.0 if x < lo else sgn * x

        tau_m = cat["Kt"] * I
        w_joint = m.wm / float(m.ratio)
        dtheta = w_joint * delta_s
        p0 = tau_m * m.wm
        a_b = min(max(p0 / p_blend_w, 0.0), 1.0)
        b_b = min(max(-p0 / p_blend_w, 0.0), 1.0)
        f = 1.0 - (1.0 - eta) * a_b + (1.0 / eta - 1.0) * b_b
        tau_j = float(m.ratio) * tau_m * f

        w_m = cat["Kt"] * I * float(m.ratio) * dtheta
        w_j = tau_j * dtheta
        w_gear = w_m - w_j
        e_cu = cat["R"] * (I**2) * delta_s
        e_bus = max(0.0, w_m + e_cu)
        e_dump = max(0.0, -(w_m + e_cu))
        bal_err = abs((e_bus - e_dump) - (w_j + w_gear + e_cu))
        max_balance_err = max(max_balance_err, bal_err)

        sum_bus_j += e_bus
        sum_dump_j += e_dump
        sum_wj_j += w_j
        sum_wgear_j += w_gear
        sum_ecu_j += e_cu

        per_motor.append(
            {
                "interval": None
                if iv is None
                else {"sign": iv[0], "lo": iv[1], "hi": iv[2]},
                "I": I,
                "V_term": cat["R"] * I + cat["Ke"] * m.wm,
                "tau_m": tau_m,
                "p0": p0,
                "f": f,
                "tau_j": tau_j,
                "Wm_J": w_m,
                "Wj_J": w_j,
                "Wgear_J": w_gear,
                "E_cu_J": e_cu,
                "E_bus_J": e_bus,
                "E_dump_J": e_dump,
                "balance_err_J": bal_err,
            }
        )

    p_used_w = total_bus_power(lam)
    return {
        "P_cap_W": p_cap,
        "P_guard_W": p_guard,
        "P_alloc_W": p_alloc,
        "lambda": lam,
        "P_used_W": p_used_w,
        "budget_ok": p_used_w <= p_cap + 1e-12,
        "total_E_bus_J": sum_bus_j,
        "total_E_dump_J": sum_dump_j,
        "total_Wj_J": sum_wj_j,
        "total_Wgear_J": sum_wgear_j,
        "total_E_cu_J": sum_ecu_j,
        "max_balance_err_J": max_balance_err,
        "motors": per_motor,
    }


def sec62_oracle() -> Dict[str, Any]:
    rover_stall_4 = [MotorInput("M400", 10, 0.75, 0.0)] * 4
    case_2kw = oracle_evaluate_drive_step(rover_stall_4, 2000.0, 180000.0)
    case_1kw = oracle_evaluate_drive_step(rover_stall_4, 1000.0, 360000.0)

    case_overspeed_lo = oracle_evaluate_drive_step(
        [MotorInput("M400", 10, -0.35, 680.0)], 2000.0, 180000.0
    )
    case_overspeed_empty = oracle_evaluate_drive_step(
        [MotorInput("M400", 10, -0.50, 800.0)], 2000.0, 180000.0
    )
    case_no_regen_offset = oracle_evaluate_drive_step(
        [
            MotorInput("M400", 10, -0.35, 680.0),
            MotorInput("M400", 10, 0.75, 0.0),
            MotorInput("M400", 10, 0.75, 0.0),
            MotorInput("M400", 10, 0.75, 0.0),
            MotorInput("M400", 10, 0.75, 0.0),
        ],
        1000.0,
        360000.0,
    )
    case_blend_pos = oracle_evaluate_drive_step(
        [MotorInput("M200", 5, 0.1, 0.2)], 2000.0, 180000.0
    )
    case_blend_neg = oracle_evaluate_drive_step(
        [MotorInput("M200", 5, -0.1, 0.2)], 2000.0, 180000.0
    )

    ok = (
        case_2kw["lambda"] == 1.0
        and abs(case_1kw["lambda"] - 0.84988791) < 1e-6
        and case_overspeed_lo["motors"][0]["interval"]["lo"] > 5.0
        and case_overspeed_lo["motors"][0]["E_dump_J"] > 0.0
        and case_overspeed_lo["motors"][0]["Wgear_J"] > 0.0
        and case_overspeed_empty["motors"][0]["I"] == 0.0
        and abs(case_no_regen_offset["lambda"] - case_1kw["lambda"]) < 1e-9
        and all(
            c["budget_ok"] and c["max_balance_err_J"] <= 1e-12
            for c in (
                case_2kw,
                case_1kw,
                case_overspeed_lo,
                case_overspeed_empty,
                case_no_regen_offset,
                case_blend_pos,
                case_blend_neg,
            )
        )
    )

    return {
        "rover_4x_m400_stall_2kw": case_2kw,
        "rover_4x_m400_stall_1kw": case_1kw,
        "overspeed_lo_gt_0": case_overspeed_lo,
        "overspeed_empty_interval": case_overspeed_empty,
        "mixed_no_regen_offset": case_no_regen_offset,
        "blend_pos": case_blend_pos,
        "blend_neg": case_blend_neg,
        "self_check_pass": ok,
    }


# =============================================================================
# 6. Measured Bench JSON Cross-Check (External Adapter Output vs Python Oracle)
# =============================================================================


def _extract_gates(bench_data: Any) -> Dict[str, Dict[str, Any]]:
    gates_list: List[Dict[str, Any]] = []
    if isinstance(bench_data, list):
        gates_list = [g for g in bench_data if isinstance(g, dict)]
    elif isinstance(bench_data, dict):
        for key in ("gates", "outcomes", "results"):
            val = bench_data.get(key)
            if isinstance(val, list):
                gates_list = [g for g in val if isinstance(g, dict)]
                break
        if not gates_list:
            for k, v in bench_data.items():
                if isinstance(v, dict) and ("status" in v or "metrics" in v):
                    item = dict(v)
                    item.setdefault("id", k)
                    gates_list.append(item)

    indexed: Dict[str, Dict[str, Any]] = {}
    for g in gates_list:
        gid = str(g.get("id", "")).strip()
        if gid:
            indexed[gid] = g
    return indexed


def _get_num(metrics: Dict[str, Any], *candidate_keys: str) -> Optional[float]:
    for k in candidate_keys:
        if k in metrics and metrics[k] is not None and isinstance(metrics[k], (int, float)) and not isinstance(metrics[k], bool):
            val = float(metrics[k])
            if math.isfinite(val):
                return val
    return None


def _get_bool(metrics: Dict[str, Any], *candidate_keys: str) -> Optional[bool]:
    for k in candidate_keys:
        if k in metrics and isinstance(metrics[k], bool):
            return metrics[k]
    return None


def _get_str(metrics: Dict[str, Any], *candidate_keys: str) -> Optional[str]:
    for k in candidate_keys:
        if k in metrics and isinstance(metrics[k], str) and len(metrics[k].strip()) > 0:
            return metrics[k].strip()
    return None


def _is_sha256_hex(val: Optional[str]) -> bool:
    if val is None or len(val) != 64:
        return False
    return all(ch in "0123456789abcdefABCDEF" for ch in val)


def verify_bench_json(bench_path: Path, oracle_bundle: Dict[str, Any]) -> Dict[str, Any]:
    raw = json.loads(bench_path.read_text(encoding="utf-8"))
    gates = _extract_gates(raw)
    checks: List[Dict[str, Any]] = []

    def add_check(gate_id: str, check_name: str, passed: bool, detail: Dict[str, Any]) -> None:
        checks.append(
            {
                "gateId": gate_id,
                "check": check_name,
                "status": "PASS" if passed else "FAIL",
                "detail": detail,
            }
        )

    def require_gate(gate_id: str) -> Optional[Dict[str, Any]]:
        g_obj = gates.get(gate_id)
        if g_obj is None:
            add_check(
                gate_id,
                "required_gate_present",
                False,
                {"error": "missing_required_gate", "gateId": gate_id},
            )
            return None
        add_check(
            gate_id,
            "reported_gate_status",
            g_obj.get("status") == "PASS",
            {"status": g_obj.get("status")},
        )
        return g_obj

    def require_nums(
        gate_id: str,
        check_name: str,
        metrics: Dict[str, Any],
        keys: Sequence[str],
    ) -> Optional[Dict[str, float]]:
        values: Dict[str, float] = {}
        missing: List[str] = []
        for k in keys:
            v = _get_num(metrics, k)
            if v is None:
                missing.append(k)
            else:
                values[k] = v
        if missing:
            add_check(
                gate_id,
                check_name,
                False,
                {"error": "missing_required_metrics", "missingKeys": missing},
            )
            return None
        return values

    # --- PH01 ---
    ph01_gate = require_gate("PH01")
    if ph01_gate is not None:
        m = ph01_gate.get("metrics", {})
        ph01_ref = oracle_bundle["PH01"]

        pos_keys = ("posErr60HzM", "posErr120HzM", "posErr240HzM", "posErr480HzM")
        pos_vals = require_nums("PH01", "discrete_pos_err_60_120_240_480Hz", m, pos_keys)
        if pos_vals is not None:
            max_pos = max(pos_vals.values())
            add_check(
                "PH01",
                "discrete_pos_err_60_120_240_480Hz",
                max_pos <= 1e-3,
                {"measured": pos_vals, "max_m": max_pos, "limit_m": 1e-3},
            )

        vel_keys = ("velErr60HzMs", "velErr120HzMs", "velErr240HzMs")
        vel_vals = require_nums("PH01", "vel_err_60_120_240Hz", m, vel_keys)
        if vel_vals is not None:
            max_vel = max(vel_vals.values())
            add_check(
                "PH01",
                "vel_err_60_120_240Hz",
                max_vel <= 1e-3,
                {"measured": vel_vals, "max_mps": max_vel, "limit_mps": 1e-3},
            )

        for hz_key, metric_key in (
            ("60Hz", "lag60HzCm"),
            ("120Hz", "lag120HzCm"),
            ("240Hz", "lag240HzCm"),
            ("480Hz", "lag480HzCm"),
        ):
            vals = require_nums("PH01", f"tgs_lag_{hz_key}_vs_oracle", m, (metric_key,))
            if vals is not None:
                expected_cm = ph01_ref["cases"][hz_key]["pos_err_vs_cont_cm"]
                err_cm = abs(vals[metric_key] - expected_cm)
                add_check(
                    "PH01",
                    f"tgs_lag_{hz_key}_vs_oracle",
                    err_cm <= 0.01,
                    {
                        "measured_cm": vals[metric_key],
                        "expected_cm": expected_cm,
                        "abs_err_cm": err_cm,
                        "tol_cm": 0.01,
                    },
                )

        for slope_key in ("slope60To120", "slope120To240"):
            vals = require_nums("PH01", f"convergence_{slope_key}", m, (slope_key,))
            if vals is not None:
                sval = vals[slope_key]
                add_check(
                    "PH01",
                    f"convergence_{slope_key}",
                    0.95 <= sval <= 1.05,
                    {
                        "measured": sval,
                        "expected": ph01_ref["convergence_slope_60_120_240"],
                        "tol": [0.95, 1.05],
                    },
                )

        neg_vals = require_nums("PH01", "negative_g95_pos_err_vs_oracle", m, ("negG95PosErrMm",))
        if neg_vals is not None:
            expected_mm = ph01_ref["negative_g9_5"]["pos_diff_at_240Hz_m"] * 1000.0
            meas_mm = neg_vals["negG95PosErrMm"]
            diff_mm = abs(meas_mm - expected_mm)
            add_check(
                "PH01",
                "negative_g95_pos_err_vs_oracle",
                meas_mm > 1.0 and diff_mm <= 0.5,
                {
                    "measured_mm": meas_mm,
                    "expected_mm": expected_mm,
                    "abs_err_mm": diff_mm,
                },
            )

    # --- PH02 ---
    ph02_gate = require_gate("PH02")
    if ph02_gate is not None:
        m = ph02_gate.get("metrics", {})

        mass_vals = require_nums("PH02", "l_shape_mass_rel_err", m, ("lShapeMassRelErr",))
        if mass_vals is not None:
            v = mass_vals["lShapeMassRelErr"]
            add_check("PH02", "l_shape_mass_rel_err", v <= 1e-5, {"measured": v, "limit": 1e-5})

        com_vals = require_nums("PH02", "l_shape_com_err", m, ("lShapeComErrM",))
        if com_vals is not None:
            v = com_vals["lShapeComErrM"]
            add_check("PH02", "l_shape_com_err", v <= 1e-5, {"measured_m": v, "limit_m": 1e-5})

        frob_keys = (
            "lShapeRelFrobErr",
            "lShapeRotatedRelFrobErr",
            "sphereRelFrobErr",
            "cylinderRelFrobErr",
            "nearDegenerateRelFrobErr",
        )
        frob_vals = require_nums("PH02", "inertia_rel_frob_all_shapes", m, frob_keys)
        if frob_vals is not None:
            max_frob = max(frob_vals.values())
            add_check(
                "PH02",
                "inertia_rel_frob_all_shapes",
                max_frob <= 1e-5,
                {"measured": frob_vals, "max": max_frob, "limit": 1e-5},
            )

        ti_vals = require_nums("PH02", "torque_impulse_rel_err", m, ("torqueImpulseRelErr",))
        if ti_vals is not None:
            v = ti_vals["torqueImpulseRelErr"]
            add_check("PH02", "torque_impulse_rel_err", v <= 1e-5, {"measured": v, "limit": 1e-5})

        prec_vals = require_nums(
            "PH02",
            "precession_conservation_drift",
            m,
            ("precessionLDriftRel", "precessionTDriftRel"),
        )
        if prec_vals is not None:
            max_drift = max(prec_vals.values())
            add_check(
                "PH02",
                "precession_conservation_drift",
                max_drift <= 1e-2,
                {"measured": prec_vals, "max": max_drift, "limit": 1e-2},
            )

    # --- PH04 ---
    ph04_gate = require_gate("PH04")
    if ph04_gate is not None:
        m = ph04_gate.get("metrics", {})
        pairs_ref = oracle_bundle["PH04"]["pairs"]

        for prefix, oracle_key in (
            ("rubber_wet", "rubber-wet"),
            ("rubber_asphalt", "rubber-asphalt"),
            ("polymer_wet", "polymer-wet"),
        ):
            ref = pairs_ref[oracle_key]
            ang_key = f"{prefix}_theta_crit_deg"
            vals = require_nums("PH04", f"{prefix}_critical_angle_vs_oracle", m, (ang_key,))
            if vals is not None:
                diff = abs(vals[ang_key] - ref["critical_angle_deg"])
                add_check(
                    "PH04",
                    f"{prefix}_critical_angle_vs_oracle",
                    diff <= 0.05,
                    {
                        "measured_deg": vals[ang_key],
                        "expected_deg": ref["critical_angle_deg"],
                        "abs_err_deg": diff,
                        "tol_deg": 0.05,
                    },
                )

        rw_ref = pairs_ref["rubber-wet"]
        mf_vals = require_nums(
            "PH04",
            "rubber_wet_manifold_friction_vs_oracle",
            m,
            ("rubber_wet_manifold_friction",),
        )
        if mf_vals is not None:
            diff = abs(mf_vals["rubber_wet_manifold_friction"] - rw_ref["mu_geom"])
            add_check(
                "PH04",
                "rubber_wet_manifold_friction_vs_oracle",
                diff <= 1e-4,
                {
                    "measured": mf_vals["rubber_wet_manifold_friction"],
                    "expected": rw_ref["mu_geom"],
                    "abs_err": diff,
                },
            )

        acc_vals = require_nums(
            "PH04",
            "rubber_wet_slide_accel_vs_oracle",
            m,
            ("rubber_wet_slide_accel_ms2",),
        )
        if acc_vals is not None:
            diff = abs(acc_vals["rubber_wet_slide_accel_ms2"] - rw_ref["slide_accel_mps2"])
            add_check(
                "PH04",
                "rubber_wet_slide_accel_vs_oracle",
                diff <= 0.02,
                {
                    "measured_mps2": acc_vals["rubber_wet_slide_accel_ms2"],
                    "expected_mps2": rw_ref["slide_accel_mps2"],
                    "abs_err_mps2": diff,
                },
            )

        neg_det = _get_bool(m, "neg_avg_drift_detected")
        add_check(
            "PH04",
            "negative_average_rule_drift_detected",
            neg_det is True,
            {"measured": neg_det},
        )

    # --- PH05 ---
    ph05_gate = require_gate("PH05")
    if ph05_gate is not None:
        m = ph05_gate.get("metrics", {})
        case_a_ref = oracle_bundle["PH05"]["cases"]["caseA_asym_m2_m1_e0_05"]

        mom_keys = (
            "caseA_momentum_norm_err",
            "caseB_momentum_norm_err",
            "caseC_momentum_norm_err",
            "caseE_momentum_norm_err",
        )
        mom_vals = require_nums("PH05", "momentum_norm_err_cases_A_B_C_E", m, mom_keys)
        if mom_vals is not None:
            max_mom = max(mom_vals.values())
            add_check(
                "PH05",
                "momentum_norm_err_cases_A_B_C_E",
                max_mom <= 0.01,
                {"measured": mom_vals, "max": max_mom, "limit": 0.01},
            )

        d_vals = require_nums("PH05", "caseD_resting_momentum_abs_err", m, ("caseD_momentum_abs_err",))
        if d_vals is not None:
            v = d_vals["caseD_momentum_abs_err"]
            add_check(
                "PH05",
                "caseD_resting_momentum_abs_err",
                v <= 1e-8,
                {"measured": v, "limit": 1e-8},
            )

        ea_vals = require_nums("PH05", "caseA_restitution_vs_oracle", m, ("caseA_e_measured",))
        if ea_vals is not None:
            diff = abs(ea_vals["caseA_e_measured"] - 0.05)
            add_check(
                "PH05",
                "caseA_restitution_vs_oracle",
                diff <= 0.01,
                {"measured": ea_vals["caseA_e_measured"], "expected": 0.05, "abs_err": diff},
            )

        ec_vals = require_nums("PH05", "caseC_restitution_vs_oracle", m, ("caseC_e_measured",))
        if ec_vals is not None:
            diff = abs(ec_vals["caseC_e_measured"] - 1.0)
            add_check(
                "PH05",
                "caseC_restitution_vs_oracle",
                diff <= 0.01,
                {"measured": ec_vals["caseC_e_measured"], "expected": 1.0, "abs_err": diff},
            )

        va_vals = require_nums(
            "PH05",
            "caseA_post_velocities_vs_oracle",
            m,
            ("caseA_v1_after_x", "caseA_v2_after_x"),
        )
        if va_vals is not None:
            exp_v1 = case_a_ref["v1_after"][0]
            exp_v2 = case_a_ref["v2_after"][0]
            err_v1 = abs(va_vals["caseA_v1_after_x"] - exp_v1)
            err_v2 = abs(va_vals["caseA_v2_after_x"] - exp_v2)
            add_check(
                "PH05",
                "caseA_post_velocities_vs_oracle",
                max(err_v1, err_v2) <= 0.01,
                {
                    "measured": va_vals,
                    "expected": {"v1_x": exp_v1, "v2_x": exp_v2},
                    "max_err_mps": max(err_v1, err_v2),
                },
            )

    # --- PH06 ---
    ph06_gate = require_gate("PH06")
    if ph06_gate is not None:
        m = ph06_gate.get("metrics", {})
        j_vals = require_nums(
            "PH06",
            "hinge_slider_anchor_and_axis_bounds",
            m,
            (
                "hingeMaxAnchorErrM",
                "hingeMaxAxisErrRad",
                "sliderMaxLateralErrM",
                "sliderMaxAxisErrRad",
            ),
        )
        if j_vals is not None:
            ok = (
                j_vals["hingeMaxAnchorErrM"] <= 0.002
                and j_vals["hingeMaxAxisErrRad"] <= 0.02
                and j_vals["sliderMaxLateralErrM"] <= 0.002
                and j_vals["sliderMaxAxisErrRad"] <= 0.02
            )
            add_check(
                "PH06",
                "hinge_slider_anchor_and_axis_bounds",
                ok,
                {"measured": j_vals, "limits": {"anchor_m": 0.002, "axis_rad": 0.02}},
            )

        c20_vals = require_nums("PH06", "chain20_iter8_stability", m, ("chain20Iter8MaxAnchorErrM",))
        c20_stable = _get_bool(m, "chain20Iter8Stable")
        if c20_vals is not None:
            add_check(
                "PH06",
                "chain20_iter8_stability",
                c20_stable is True and c20_vals["chain20Iter8MaxAnchorErrM"] <= 0.01,
                {
                    "maxAnchorErrM": c20_vals["chain20Iter8MaxAnchorErrM"],
                    "stable": c20_stable,
                    "limit_m": 0.01,
                },
            )

    # --- PH14_MAX_SCALE_48_160 ---
    ph14_gate = require_gate("PH14_MAX_SCALE_48_160")
    if ph14_gate is not None:
        m = ph14_gate.get("metrics", {})
        cnt_vals = require_nums(
            "PH14_MAX_SCALE_48_160",
            "exact_scale_counts",
            m,
            ("dynamicBodyCount", "machineColliderCount", "movableJointCount"),
        )
        if cnt_vals is not None:
            ok = (
                int(cnt_vals["dynamicBodyCount"]) == 48
                and int(cnt_vals["machineColliderCount"]) == 160
                and int(cnt_vals["movableJointCount"]) == 47
            )
            add_check(
                "PH14_MAX_SCALE_48_160",
                "exact_scale_counts",
                ok,
                {"measured": cnt_vals, "expected": {"bodies": 48, "colliders": 160, "joints": 47}},
            )

        anc_vals = require_nums("PH14_MAX_SCALE_48_160", "max_joint_anchor_error", m, ("maxJointAnchorErrorM",))
        if anc_vals is not None:
            v = anc_vals["maxJointAnchorErrorM"]
            add_check(
                "PH14_MAX_SCALE_48_160",
                "max_joint_anchor_error",
                v <= 0.02,
                {"measured_m": v, "limit_m": 0.02},
            )

        lim_vals = require_nums("PH14_MAX_SCALE_48_160", "max_joint_limit_violation", m, ("maxLimitViolation",))
        if lim_vals is not None:
            v = lim_vals["maxLimitViolation"]
            add_check(
                "PH14_MAX_SCALE_48_160",
                "max_joint_limit_violation",
                v <= 0.05,
                {"measured": v, "limit": 0.05},
            )

    # --- CF01_DETERMINISM_10X ---
    cf01_gate = require_gate("CF01_DETERMINISM_10X")
    if cf01_gate is not None:
        m = cf01_gate.get("metrics", {})
        all_id = _get_bool(m, "allIdentical")
        rep = _get_num(m, "repeatCount")
        st_dig = _get_str(m, "stateDigest")
        cp_dig = _get_str(m, "checkpointDigest")
        ok = (
            all_id is True
            and rep is not None
            and rep >= 10
            and _is_sha256_hex(st_dig)
            and _is_sha256_hex(cp_dig)
        )
        add_check(
            "CF01_DETERMINISM_10X",
            "determinism_10x_digests",
            ok,
            {
                "allIdentical": all_id,
                "repeatCount": rep,
                "stateDigestValid": _is_sha256_hex(st_dig),
                "checkpointDigestValid": _is_sha256_hex(cp_dig),
            },
        )

    # --- P0-IMPLICIT-DRIVE-POC (Spec 6.2) ---
    drv_gate = require_gate("P0-IMPLICIT-DRIVE-POC")
    if drv_gate is not None:
        m = drv_gate.get("metrics", {})
        all_conv_bool = _get_bool(m, "all_converged")
        conv_vals = require_nums(
            "P0-IMPLICIT-DRIVE-POC",
            "implicit_drive_convergence_and_residual",
            m,
            ("convergence_rate", "max_residual_rads"),
        )
        if conv_vals is not None:
            conv_ok = (
                (all_conv_bool is True if all_conv_bool is not None else True)
                and conv_vals["convergence_rate"] == 1.0
                and conv_vals["max_residual_rads"] <= 0.001
            )
            add_check(
                "P0-IMPLICIT-DRIVE-POC",
                "implicit_drive_convergence_and_residual",
                conv_ok,
                {
                    "all_converged": all_conv_bool,
                    "convergence_rate": conv_vals["convergence_rate"],
                    "max_residual_rads": conv_vals["max_residual_rads"],
                    "residual_limit_rads": 0.001,
                },
            )

        eng_vals = require_nums(
            "P0-IMPLICIT-DRIVE-POC",
            "energy_accounting_and_passivity",
            m,
            ("max_accounting_err_j", "min_wgear_j"),
        )
        if eng_vals is not None:
            ok = eng_vals["max_accounting_err_j"] <= 1e-4 and eng_vals["min_wgear_j"] >= -1e-8  # physical dTheta work vs electrical balance (<= 1e-4 J)
            add_check(
                "P0-IMPLICIT-DRIVE-POC",
                "energy_accounting_and_passivity",
                ok,
                {
                    "max_accounting_err_j": eng_vals["max_accounting_err_j"],
                    "min_wgear_j": eng_vals["min_wgear_j"],
                },
            )

        cs04_vals = require_nums(
            "P0-IMPLICIT-DRIVE-POC",
            "cs04_bus_power_cap_and_lambda",
            m,
            ("cs04_1kw_maxBusPowerW", "cs04_1kw_firstStepLambda", "cs04_2kw_firstStepLambda"),
        )
        if cs04_vals is not None:
            ok = (
                cs04_vals["cs04_1kw_maxBusPowerW"] <= 1000.0
                and 0.80 <= cs04_vals["cs04_1kw_firstStepLambda"] <= 0.90
                and abs(cs04_vals["cs04_2kw_firstStepLambda"] - 1.0) <= 1e-9
            )
            add_check(
                "P0-IMPLICIT-DRIVE-POC",
                "cs04_bus_power_cap_and_lambda",
                ok,
                {"measured": cs04_vals},
            )

    overall_pass = len(checks) > 0 and all(c["status"] == "PASS" for c in checks)
    return {
        "benchFile": str(bench_path),
        "gatesFound": sorted(gates.keys()),
        "overallStatus": "PASS" if overall_pass else "FAIL",
        "checkCount": len(checks),
        "failedCount": sum(1 for c in checks if c["status"] != "PASS"),
        "checks": checks,
    }


# =============================================================================
# CLI Entrypoint
# =============================================================================


def build_oracle_bundle() -> Dict[str, Any]:
    ph01 = ph01_oracle()
    ph02 = ph02_oracle()
    ph04 = ph04_oracle()
    ph05 = ph05_oracle()
    sec62 = sec62_oracle()
    all_ok = all(x["self_check_pass"] for x in (ph01, ph02, ph04, ph05, sec62))
    return {
        "oracleVersion": "p0-qa-v1.3-tgs",
        "overallSelfCheck": "PASS" if all_ok else "FAIL",
        "PH01": ph01,
        "PH02": ph02,
        "PH04": ph04,
        "PH05": ph05,
        "SEC6_2": sec62,
    }


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="FORGE ARENA P0 Independent Python Numerical Oracle"
    )
    parser.add_argument(
        "bench_json",
        nargs="?",
        help="Optional measured bench JSON file (e.g. docs/p0/p0-bench-chromium.json) to cross-check.",
    )
    parser.add_argument(
        "--verify",
        dest="verify_path",
        help="Path to measured bench JSON file to cross-check against Python oracle.",
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="Run oracle internal self-checks and emit reference JSON.",
    )
    parser.add_argument(
        "--out",
        dest="out_path",
        help="Optional output file path for the JSON report (must not be under /tmp).",
    )
    args = parser.parse_args(argv)

    bundle = build_oracle_bundle()
    verify_target = args.verify_path or args.bench_json

    if verify_target:
        bench_path = Path(verify_target)
        if not bench_path.is_file():
            err_payload = {
                "overallStatus": "FAIL",
                "error": f"Bench JSON not found: {bench_path}",
            }
            print(json.dumps(err_payload, indent=2))
            return 2
        verification = verify_bench_json(bench_path, bundle)
        output: Dict[str, Any] = {
            "mode": "verify_bench",
            "oracleSelfCheck": bundle["overallSelfCheck"],
            "verification": verification,
        }
        exit_code = (
            0
            if (
                bundle["overallSelfCheck"] == "PASS"
                and verification["overallStatus"] == "PASS"
            )
            else 1
        )
    else:
        output = {
            "mode": "self_test",
            **bundle,
        }
        exit_code = 0 if bundle["overallSelfCheck"] == "PASS" else 1

    rendered = json.dumps(output, indent=2)
    if args.out_path:
        out_p = Path(args.out_path).resolve()
        if str(out_p).startswith("/tmp/") or str(out_p) == "/tmp":
            raise ValueError("Writing to /tmp is strictly prohibited.")
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(rendered + "\n", encoding="utf-8")
    else:
        print(rendered)

    return exit_code


if __name__ == "__main__":
    sys.exit(main())
