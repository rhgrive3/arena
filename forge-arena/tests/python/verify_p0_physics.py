#!/usr/bin/env python3
"""
FORGE ARENA P0 — Independent Physics & Numerical Reference Verifier

Derived strictly from FORGE_ARENA_design_v1.3.md (Sections 2.1, 4, 5, 6, 9, 13, 14)
without referencing or copying any TypeScript/WASM implementation code.

Capabilities:
  1. Independent numerical derivation using NumPy & SciPy for:
     - PH01: Free fall (continuous vs semi-implicit Euler, 60/120/240Hz 1st-order
             convergence, and g=9.5 negative-case deviation)
     - PH02: Composite rigid body mass, COM, parallel-axis inertia tensor,
             numpy.linalg.eigh eigendecomposition, Frobenius error, triangle
             inequality, and angular acceleration I^{-1} tau for:
             (a) non-diagonal L-shaped composite,
             (b) axisymmetric cylinder,
             (c) solid sphere,
             (d) near-degenerate eigenvalue composite
     - PH04: Friction ramp critical angle atan(sqrt(mu_a * mu_b)) and +/-2 deg
             static hold / sliding acceleration for all catalog material pairs,
             plus Average vs Multiply discrepancy
     - PH05: 1D isolated collision analytics for e=0.05, e=1.0, 3:1 mass ratio,
             and zero-momentum pairs (post-velocities, momentum error, KE loss)
     - Sec 6.2: Motor/gearbox/battery allocation (M400/ratio20/W090 across
                operating points & Reference Rover 4xM400 ratio10 u=0.75 stall
                under 2kW and 1kW battery limits, copper loss, gear blend f,
                non-negative gear dissipation)
  2. Writes canonical reference values to docs/p0/python-reference-values.json.
  3. Verification mode: pass a result JSON via `--verify <path>` (or positional arg)
     to cross-check external simulation outputs against independent references
     and return PASS/FAIL with exit code 0/1.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any

import numpy as np
from scipy.spatial.transform import Rotation

# ---------------------------------------------------------------------------
# Specification Constants (FORGE_ARENA_design_v1.3.md)
# ---------------------------------------------------------------------------
G_STD = 9.80665  # m/s^2 (Sec 3.1)
G_WRONG = 9.5    # m/s^2 (PH01 negative test, Sec 14.2)

# Material friction table (Sec 6.3)
FRICTION_TABLE: dict[str, float] = {
    "rubber": 0.95,
    "metal": 0.35,
    "polymer": 0.30,
    "asphalt": 0.85,
    "gravel": 0.55,
    "wet": 0.35,
    "rock": 0.75,
}
MACHINE_MATERIALS = ("rubber", "metal", "polymer")
TERRAIN_MATERIALS = ("asphalt", "gravel", "wet", "rock")

# Material densities kg/m^3 (Sec 4)
DENSITY_TABLE: dict[str, float] = {
    "AL6061": 2700.0,
    "STEEL": 7850.0,
    "HDPE": 950.0,
}

# Motor & Gear catalog (Sec 4 & 6.2)
M400 = {
    "sku": "M400",
    "V_nom": 24.0,
    "V_lim": 24.0 - 0.002,        # Sec 6.2.1
    "tau_max": 1.6,               # N*m
    "R": 0.35,                    # Ohm
    "Kt": 0.0382,                 # N*m/A
    "Ke": 0.0382,                 # V/(rad/s)
    "P_rated": 400.0,             # W
    "P_lim": 400.0 - 0.02,        # Sec 6.2.1
    "mass_motor_kg": 0.55,
}
GEAR_EFFICIENCY: dict[int, float] = {
    1: 0.95,
    3: 0.92,
    5: 0.90,
    10: 0.87,
    20: 0.82,
}
W090 = {
    "sku": "W090",
    "radius_m": 0.09,
    "width_m": 0.055,
    "mass_kg": 0.40,
}
W210 = {
    "sku": "W210",
    "radius_m": 0.21,
    "width_m": 0.11,
    "mass_kg": 1.80,
}
COMPUTER_POWER_W = 2.0
P_BLEND_W = 1.0  # Sec 6.2.3


# ===========================================================================
# PH01: Free Fall (Continuous vs Semi-Implicit Euler & Convergence)
# ===========================================================================
def compute_ph01() -> dict[str, Any]:
    y0 = 1.0
    v0 = 0.0
    t_eval = 0.3  # s (pre-impact: y_cont ~ 0.5587 m > 0)

    def continuous_solution(g: float, t: float) -> tuple[float, float]:
        v = v0 - g * t
        y = y0 + v0 * t - 0.5 * g * t * t
        return y, v

    def semi_implicit_euler(g: float, dt: float, t: float) -> tuple[float, float, int]:
        n_steps = int(round(t / dt))
        assert abs(n_steps * dt - t) < 1e-12, f"t={t} not integer multiple of dt={dt}"
        # Iterative integration (exact simulation of semi-implicit Euler)
        y = y0
        v = v0
        for _ in range(n_steps):
            v = v - g * dt
            y = y + v * dt
        # Closed-form discrete analytic check:
        # y_N = y0 - 0.5 * g * t^2 - 0.5 * g * t * dt
        y_closed = y0 - 0.5 * g * t * t - 0.5 * g * t * dt
        v_closed = -g * t
        assert abs(y - y_closed) < 1e-13, f"Closed form mismatch: {y} vs {y_closed}"
        assert abs(v - v_closed) < 1e-13, f"Closed form v mismatch: {v} vs {v_closed}"
        return y, v, n_steps

    y_cont, v_cont = continuous_solution(G_STD, t_eval)

    # Single-step frequencies (60, 120, 240, 480 Hz)
    # Note: outer tick 60/120/240Hz with 2 substeps corresponds to dt = 1/120, 1/240, 1/480.
    single_step_rates = [60, 120, 240, 480]
    by_step_hz: dict[str, Any] = {}
    for hz in single_step_rates:
        dt = 1.0 / hz
        y_d, v_d, n_steps = semi_implicit_euler(G_STD, dt, t_eval)
        pos_err_vs_cont = abs(y_cont - y_d)
        analytic_err = 0.5 * G_STD * t_eval * dt
        assert abs(pos_err_vs_cont - analytic_err) < 1e-13
        by_step_hz[f"{hz}Hz"] = {
            "step_hz": hz,
            "dt_s": dt,
            "steps": n_steps,
            "y_discrete_m": y_d,
            "v_discrete_mps": v_d,
            "pos_err_vs_continuous_m": pos_err_vs_cont,
            "pos_err_vs_continuous_cm": pos_err_vs_cont * 100.0,
            "v_err_vs_continuous_mps": abs(v_cont - v_d),
            "analytic_half_g_t_dt_m": analytic_err,
        }

    # First-order convergence ratios
    e60 = by_step_hz["60Hz"]["pos_err_vs_continuous_m"]
    e120 = by_step_hz["120Hz"]["pos_err_vs_continuous_m"]
    e240 = by_step_hz["240Hz"]["pos_err_vs_continuous_m"]
    e480 = by_step_hz["480Hz"]["pos_err_vs_continuous_m"]

    ratio_60_120 = e60 / e120
    ratio_120_240 = e120 / e240
    ratio_240_480 = e240 / e480
    order_60_120 = math.log2(ratio_60_120)
    order_120_240 = math.log2(ratio_120_240)
    order_240_480 = math.log2(ratio_240_480)

    # Verify spec numbers: 120Hz -> 1.226 cm, 240Hz -> 0.613 cm
    assert abs(e120 * 100.0 - 1.22583125) < 1e-7
    assert abs(e240 * 100.0 - 0.612915625) < 1e-7
    assert abs(ratio_60_120 - 2.0) < 1e-12
    assert abs(ratio_120_240 - 2.0) < 1e-12

    # Negative case: g = 9.5 m/s^2
    y_wrong_cont, v_wrong_cont = continuous_solution(G_WRONG, t_eval)
    y_wrong_120, v_wrong_120, _ = semi_implicit_euler(G_WRONG, 1.0 / 120.0, t_eval)
    y_wrong_240, v_wrong_240, _ = semi_implicit_euler(G_WRONG, 1.0 / 240.0, t_eval)

    g95_deviation = {
        "g_wrong_mps2": G_WRONG,
        "y_cont_wrong_m": y_wrong_cont,
        "v_cont_wrong_mps": v_wrong_cont,
        "pos_diff_cont_m": abs(y_wrong_cont - y_cont),
        "pos_diff_cont_mm": abs(y_wrong_cont - y_cont) * 1000.0,
        "v_diff_mps": abs(v_wrong_cont - v_cont),
        "y_discrete_120Hz_wrong_m": y_wrong_120,
        "pos_diff_discrete_120Hz_mm": abs(y_wrong_120 - by_step_hz["120Hz"]["y_discrete_m"]) * 1000.0,
        "y_discrete_240Hz_wrong_m": y_wrong_240,
        "pos_diff_discrete_240Hz_mm": abs(y_wrong_240 - by_step_hz["240Hz"]["y_discrete_m"]) * 1000.0,
        "exceeds_ph01_pos_tol_1mm": (
            abs(y_wrong_240 - by_step_hz["240Hz"]["y_discrete_m"]) > 0.001
            and abs(y_wrong_120 - by_step_hz["120Hz"]["y_discrete_m"]) > 0.001
        ),
        "exceeds_ph01_vel_tol_0p001mps": abs(v_wrong_cont - v_cont) > 0.001,
    }
    assert g95_deviation["exceeds_ph01_pos_tol_1mm"]
    assert g95_deviation["exceeds_ph01_vel_tol_0p001mps"]

    # Rapier 0.21.0 TGS soft solver integrates in numSolverIterations sub-increments:
    # y_N = y0 - 0.5*g*t^2 - 0.5*g*t*(dt / num_solver_iters)
    tgs_soft_solver: dict[str, Any] = {}
    for n_iter in (4, 8):
        per_hz = {}
        for hz in single_step_rates:
            dt = 1.0 / hz
            dt_eff = dt / n_iter
            y_tgs = y0 - 0.5 * G_STD * t_eval * t_eval - 0.5 * G_STD * t_eval * dt_eff
            err_tgs = abs(y_cont - y_tgs)
            per_hz[f"{hz}Hz"] = {
                "step_hz": hz,
                "dt_s": dt,
                "num_solver_iterations": n_iter,
                "dt_eff_s": dt_eff,
                "y_discrete_m": y_tgs,
                "v_discrete_mps": -G_STD * t_eval,
                "pos_err_vs_continuous_m": err_tgs,
                "pos_err_vs_continuous_cm": err_tgs * 100.0,
            }
        tgs_soft_solver[f"iters_{n_iter}"] = per_hz

    return {
        "parameters": {"g_std_mps2": G_STD, "y0_m": y0, "v0_mps": v0, "t_eval_s": t_eval},
        "tolerances": {"discrete_pos_m": 0.001, "continuous_vel_mps": 0.001},
        "continuous": {"y_m": y_cont, "v_mps": v_cont},
        "semi_implicit_euler": by_step_hz,
        "rapier_tgs_soft_solver": tgs_soft_solver,
        "convergence": {
            "ratio_60_to_120": ratio_60_120,
            "ratio_120_to_240": ratio_120_240,
            "ratio_240_to_480": ratio_240_480,
            "order_60_to_120": order_60_120,
            "order_120_to_240": order_120_240,
            "order_240_to_480": order_240_480,
        },
        "negative_g_9p5": g95_deviation,
    }


# ===========================================================================
# PH02: Composite Rigid Body Mass, COM, Parallel Axis & Eigendecomposition
# ===========================================================================
def box_inertia(mass: float, size: tuple[float, float, float]) -> np.ndarray:
    sx, sy, sz = size
    return np.diag([
        mass / 12.0 * (sy * sy + sz * sz),
        mass / 12.0 * (sx * sx + sz * sz),
        mass / 12.0 * (sx * sx + sy * sy),
    ])


def cylinder_x_inertia(mass: float, length: float, ro: float, ri: float = 0.0) -> np.ndarray:
    ix = 0.5 * mass * (ro * ro + ri * ri)
    iyz = (mass / 12.0) * (3.0 * (ro * ro + ri * ri) + length * length)
    return np.diag([ix, iyz, iyz])


def sphere_inertia(mass: float, radius: float) -> np.ndarray:
    val = 0.4 * mass * radius * radius
    return np.diag([val, val, val])


def canonicalize_eigensystem(I: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Independent eigendecomposition via numpy.linalg.eigh with Sec 5 & Sec 9 canonicalization:
      - Ascending eigenvalues
      - Right-handed orthogonal basis Q (det(Q) = +1)
      - Degenerate cluster (relative gap <= 1e-12) resolved by X,Y,Z Gram-Schmidt
      - Largest-magnitude eigenvector component (tie-break X,Y,Z) made positive
      - Quaternion [x, y, z, w] canonicalized (first nonzero of w,x,y,z positive)
    """
    I_sym = 0.5 * (I + I.T)
    eigvals, eigvecs = np.linalg.eigh(I_sym)

    # Sort ascending
    order = np.argsort(eigvals)
    eigvals = eigvals[order]
    Q = eigvecs[:, order].copy()

    # Check degenerate clusters (relative 1e-12 per Sec 5)
    scale = max(float(np.max(np.abs(eigvals))), 1e-30)
    d01 = abs(eigvals[1] - eigvals[0]) / scale <= 1e-12
    d12 = abs(eigvals[2] - eigvals[1]) / scale <= 1e-12

    if d01 and d12:
        # Fully isotropic (sphere): canonical identity basis
        Q = np.eye(3)
    elif d01 or d12:
        # 2D degenerate subspace: keep unique eigenvector canonicalized, Gram-Schmidt X,Y,Z on degenerate plane
        unique_idx = 2 if d01 else 0
        deg_indices = (0, 1) if d01 else (1, 2)
        u = Q[:, unique_idx].copy()
        u /= np.linalg.norm(u)
        # Canonical sign for u
        idx_max = int(np.argmax(np.abs(u)))
        if u[idx_max] < 0:
            u = -u
        basis_candidates = [np.array([1.0, 0.0, 0.0]), np.array([0.0, 1.0, 0.0]), np.array([0.0, 0.0, 1.0])]
        deg_vecs: list[np.ndarray] = []
        for e in basis_candidates:
            v = e - np.dot(e, u) * u
            for prev in deg_vecs:
                v = v - np.dot(v, prev) * prev
            nrm = np.linalg.norm(v)
            if nrm > 1e-9:
                v /= nrm
                deg_vecs.append(v)
            if len(deg_vecs) == 2:
                break
        Q_new = np.zeros((3, 3))
        Q_new[:, unique_idx] = u
        Q_new[:, deg_indices[0]] = deg_vecs[0]
        Q_new[:, deg_indices[1]] = deg_vecs[1]
        Q = Q_new

    # Canonicalize each eigenvector sign (largest-magnitude component positive, X,Y,Z tie-break)
    for col in range(3):
        v = Q[:, col]
        max_abs = np.max(np.abs(v))
        for row in range(3):
            if abs(abs(v[row]) - max_abs) <= 1e-15:
                if v[row] < 0:
                    Q[:, col] = -v
                break

    # Ensure right-handed det(Q) = +1
    if np.linalg.det(Q) < 0:
        Q[:, 2] = -Q[:, 2]

    # Convert Q to quaternion [x, y, z, w] using scipy Rotation
    quat = Rotation.from_matrix(Q).as_quat()  # [x, y, z, w]
    # Canonicalize quaternion per Sec 9: order w, x, y, z first nonzero positive
    q_snap = np.where(np.abs(quat) < 1e-12, 0.0, quat)
    for idx in (3, 0, 1, 2):
        if q_snap[idx] != 0.0:
            if q_snap[idx] < 0.0:
                quat = -quat
            break
    quat = np.where(quat == 0.0, 0.0, quat)  # eliminate -0.0
    return eigvals, Q, quat


def analyze_composite(name: str, parts: list[dict[str, Any]], test_torque: np.ndarray) -> dict[str, Any]:
    total_mass = sum(p["mass"] for p in parts)
    com = sum(p["mass"] * np.asarray(p["pos"], dtype=float) for p in parts) / total_mass

    I_total = np.zeros((3, 3), dtype=float)
    for p in parts:
        m = float(p["mass"])
        r = np.asarray(p["pos"], dtype=float)
        R = np.asarray(p["rot"], dtype=float)
        I_local = np.asarray(p["I_local"], dtype=float)
        d = r - com
        I_world = R @ I_local @ R.T
        I_parallel = m * (np.dot(d, d) * np.eye(3) - np.outer(d, d))
        I_total += I_world + I_parallel

    eigvals, Q, quat = canonicalize_eigensystem(I_total)

    # Independent verification checks
    I_reconstructed = Q @ np.diag(eigvals) @ Q.T
    frob_norm = float(np.linalg.norm(I_total, ord="fro"))
    frob_err = float(np.linalg.norm(I_reconstructed - I_total, ord="fro"))
    rel_frob_err = frob_err / frob_norm if frob_norm > 0 else 0.0
    ortho_err = float(np.linalg.norm(Q.T @ Q - np.eye(3), ord="fro"))
    det_Q = float(np.linalg.det(Q))
    sym_err = float(np.max(np.abs(I_total - I_total.T)))
    positive_definite = bool(np.all(eigvals > 0.0))
    triangle_ineq = bool(
        (eigvals[0] + eigvals[1] >= eigvals[2] - 1e-12 * scale_val(eigvals))
        and (eigvals[1] + eigvals[2] >= eigvals[0] - 1e-12 * scale_val(eigvals))
        and (eigvals[2] + eigvals[0] >= eigvals[1] - 1e-12 * scale_val(eigvals))
    )

    # Angular acceleration alpha = I^{-1} tau (body frame)
    alpha_direct = np.linalg.solve(I_total, test_torque)
    alpha_principal = Q @ (np.diag(1.0 / eigvals) @ (Q.T @ test_torque))
    alpha_diff = float(np.linalg.norm(alpha_direct - alpha_principal))

    assert rel_frob_err <= 1e-10, f"{name}: Frobenius error {rel_frob_err} > 1e-10"
    assert ortho_err <= 1e-12, f"{name}: Orthogonality error {ortho_err} > 1e-12"
    assert abs(det_Q - 1.0) <= 1e-12, f"{name}: det(Q)={det_Q} != +1"
    assert positive_definite, f"{name}: Not positive definite"
    assert triangle_ineq, f"{name}: Triangle inequality violated"
    assert alpha_diff <= 1e-10, f"{name}: Angular accel mismatch {alpha_diff}"

    return {
        "name": name,
        "total_mass_kg": float(total_mass),
        "com_m": com.tolist(),
        "inertia_tensor_kgm2": I_total.tolist(),
        "principal_inertia_kgm2": eigvals.tolist(),
        "principal_axes_Q": Q.tolist(),
        "principal_quat_xyzw": quat.tolist(),
        "trace_kgm2": float(np.trace(I_total)),
        "det_kgm2_cubed": float(np.linalg.det(I_total)),
        "rel_frobenius_error": rel_frob_err,
        "orthogonality_error": ortho_err,
        "det_Q": det_Q,
        "symmetry_error": sym_err,
        "positive_definite": positive_definite,
        "triangle_inequality_holds": triangle_ineq,
        "test_torque_nm": test_torque.tolist(),
        "angular_acceleration_radps2": alpha_direct.tolist(),
    }


def scale_val(v: np.ndarray) -> float:
    return max(float(np.max(np.abs(v))), 1.0)


def compute_ph02() -> dict[str, Any]:
    tau = np.array([1.0, -0.5, 0.75], dtype=float)

    # Case 1: Arbitrary non-diagonal L-shaped composite (2 boxes, 2nd rotated 30 deg about Z)
    R_z30 = Rotation.from_euler("z", 30.0, degrees=True).as_matrix()
    l_shape = analyze_composite(
        "l_shape_composite",
        [
            {
                "mass": 2.4,
                "pos": [0.0, 0.0, 0.0],
                "rot": np.eye(3),
                "I_local": box_inertia(2.4, (0.40, 0.08, 0.06)),
            },
            {
                "mass": 1.6,
                "pos": [0.22, 0.14, 0.05],
                "rot": R_z30,
                "I_local": box_inertia(1.6, (0.06, 0.28, 0.08)),
            },
        ],
        tau,
    )
    # Confirm genuinely non-diagonal
    I_l = np.array(l_shape["inertia_tensor_kgm2"])
    assert abs(I_l[0, 1]) > 1e-3 and abs(I_l[0, 2]) > 1e-4

    # Case 2: Axisymmetric cylinder (W140 wheel along +X)
    cyl = analyze_composite(
        "axisymmetric_cylinder_w140",
        [
            {
                "mass": 0.85,
                "pos": [0.0, 0.0, 0.0],
                "rot": np.eye(3),
                "I_local": cylinder_x_inertia(0.85, length=0.08, ro=0.14, ri=0.0),
            }
        ],
        tau,
    )

    # Case 3: Solid sphere (isotropic, 3-fold degenerate)
    sph = analyze_composite(
        "solid_sphere",
        [
            {
                "mass": 1.5,
                "pos": [0.0, 0.0, 0.0],
                "rot": np.eye(3),
                "I_local": sphere_inertia(1.5, radius=0.12),
            }
        ],
        tau,
    )

    # Case 4: Near-degenerate eigenvalues (distinct by ~1e-6 relative, rotated arbitrarily)
    R_arb = Rotation.from_euler("xyz", [25.0, -40.0, 15.0], degrees=True).as_matrix()
    near_deg = analyze_composite(
        "near_degenerate_box",
        [
            {
                "mass": 2.0,
                "pos": [0.05, -0.02, 0.03],
                "rot": R_arb,
                "I_local": box_inertia(2.0, (0.2000000, 0.2000002, 0.2000005)),
            }
        ],
        tau,
    )

    return {
        "tolerances": {
            "rel_mass_com_inertia": 1e-5,
            "abs_zero_near_si": 1e-8,
            "rel_frobenius_internal_f64": 1e-10,
        },
        "cases": {
            "l_shape_composite": l_shape,
            "axisymmetric_cylinder_w140": cyl,
            "solid_sphere": sph,
            "near_degenerate_box": near_deg,
        },
    }


# ===========================================================================
# PH04: Friction Ramp (Geometric Mean sqrt(mu_a * mu_b), +/- 2 deg)
# ===========================================================================
def compute_ph04() -> dict[str, Any]:
    delta_deg = 2.0
    pairs: dict[str, Any] = {}

    for m_mat in MACHINE_MATERIALS:
        mu_a = FRICTION_TABLE[m_mat]
        for t_mat in TERRAIN_MATERIALS:
            mu_b = FRICTION_TABLE[t_mat]
            mu_eff = math.sqrt(mu_a * mu_b)
            mu_avg_raw = 0.5 * (mu_a + mu_b)
            # If colliders store sqrt(mu) as specified in Sec 6.3, Average rule yields (sqrt(mu_a)+sqrt(mu_b))/2
            mu_avg_of_sqrts = 0.5 * (math.sqrt(mu_a) + math.sqrt(mu_b))

            theta_c_rad = math.atan(mu_eff)
            theta_c_deg = math.degrees(theta_c_rad)

            theta_hold_deg = theta_c_deg - delta_deg
            theta_slide_deg = theta_c_deg + delta_deg
            theta_hold_rad = math.radians(theta_hold_deg)
            theta_slide_rad = math.radians(theta_slide_deg)

            # Static check at theta_c - 2 deg
            tan_hold = math.tan(theta_hold_rad)
            assert tan_hold < mu_eff, f"Expected hold at {theta_hold_deg} deg"
            a_hold = 0.0

            # Sliding acceleration at theta_c + 2 deg: a = g (sin(theta) - mu_eff * cos(theta))
            a_slide = G_STD * (math.sin(theta_slide_rad) - mu_eff * math.cos(theta_slide_rad))
            assert a_slide > 0.0, f"Expected slide at {theta_slide_deg} deg"

            key = f"{m_mat}_on_{t_mat}"
            pairs[key] = {
                "machine_material": m_mat,
                "terrain_material": t_mat,
                "mu_a": mu_a,
                "mu_b": mu_b,
                "collider_friction_a": math.sqrt(mu_a),
                "collider_friction_b": math.sqrt(mu_b),
                "mu_effective_multiply": mu_eff,
                "mu_wrong_average_of_sqrts": mu_avg_of_sqrts,
                "mu_wrong_average_of_raw": mu_avg_raw,
                "critical_angle_rad": theta_c_rad,
                "critical_angle_deg": theta_c_deg,
                "hold_angle_deg": theta_hold_deg,
                "hold_accel_mps2": a_hold,
                "slide_angle_deg": theta_slide_deg,
                "slide_accel_mps2": a_slide,
                "slide_displacement_1s_m": 0.5 * a_slide,
                "slide_velocity_1s_mps": a_slide,
            }

    return {
        "combine_rule": "Multiply (collider friction = sqrt(mu))",
        "delta_deg": delta_deg,
        "friction_table": FRICTION_TABLE,
        "pairs": pairs,
    }


# ===========================================================================
# PH05: Isolated 1D Collision (e=0.05, e=1.0, 3:1 mass, zero-momentum)
# ===========================================================================
def solve_1d_collision(m1: float, v1: float, m2: float, v2: float, e: float) -> dict[str, Any]:
    p_before = m1 * v1 + m2 * v2
    ke_before = 0.5 * m1 * v1 * v1 + 0.5 * m2 * v2 * v2

    v1_after = (m1 * v1 + m2 * v2 - m2 * e * (v1 - v2)) / (m1 + m2)
    v2_after = (m1 * v1 + m2 * v2 + m1 * e * (v1 - v2)) / (m1 + m2)

    p_after = m1 * v1_after + m2 * v2_after
    ke_after = 0.5 * m1 * v1_after * v1_after + 0.5 * m2 * v2_after * v2_after
    ke_dissipated = ke_before - ke_after

    # Analytic KE loss check: 0.5 * mu_reduced * (1 - e^2) * (v1 - v2)^2
    mu_red = (m1 * m2) / (m1 + m2)
    ke_loss_analytic = 0.5 * mu_red * (1.0 - e * e) * (v1 - v2) ** 2
    assert abs(ke_dissipated - ke_loss_analytic) < 1e-12
    assert abs(p_after - p_before) < 1e-12
    assert ke_dissipated >= -1e-15

    # Spec PH05 momentum error denominator: max(sum(|m_i * v_i_before|), 1e-6)
    p_scale = max(abs(m1 * v1) + abs(m2 * v2), 1e-6)

    return {
        "m1_kg": m1,
        "v1_before_mps": v1,
        "m2_kg": m2,
        "v2_before_mps": v2,
        "restitution_e": e,
        "v1_after_mps": v1_after,
        "v2_after_mps": v2_after,
        "p_before_kgmps": p_before,
        "p_after_kgmps": p_after,
        "p_scale_kgmps": p_scale,
        "ke_before_J": ke_before,
        "ke_after_J": ke_after,
        "ke_dissipated_J": ke_dissipated,
    }


def compute_ph05() -> dict[str, Any]:
    scenarios = {
        "equal_mass_e0p05": solve_1d_collision(1.0, 2.0, 1.0, 0.0, 0.05),
        "equal_mass_e1p0": solve_1d_collision(1.0, 2.0, 1.0, 0.0, 1.0),
        "mass_ratio_3to1_e0p05": solve_1d_collision(3.0, 2.0, 1.0, 0.0, 0.05),
        "mass_ratio_3to1_e1p0": solve_1d_collision(3.0, 2.0, 1.0, 0.0, 1.0),
        "zero_momentum_equal_e0p05": solve_1d_collision(1.0, 2.0, 1.0, -2.0, 0.05),
        "zero_momentum_equal_e1p0": solve_1d_collision(1.0, 2.0, 1.0, -2.0, 1.0),
        "zero_momentum_3to1_e0p05": solve_1d_collision(3.0, 1.0, 1.0, -3.0, 0.05),
        "zero_momentum_3to1_e1p0": solve_1d_collision(3.0, 1.0, 1.0, -3.0, 1.0),
    }
    return {
        "tolerances": {
            "momentum_rel_error": 0.01,
            "momentum_static_abs_kgmps": 1e-8,
        },
        "scenarios": scenarios,
    }


# ===========================================================================
# Section 6.2: Motor / Gearbox / Battery Allocation & Energy Accounting
# ===========================================================================
def local_current_bounds(u: float, wm: float, motor: dict[str, Any] = M400) -> tuple[float, float] | None:
    """
    Sec 6.2.1: Compute legal magnitude interval [lo, hi] for requested sign s = sign(u).
    Returns None if open circuit (u == 0 or feasible set empty).
    """
    if u == 0.0:
        return None
    s = 1.0 if u > 0.0 else -1.0
    R = motor["R"]
    Kt = motor["Kt"]
    Ke = motor["Ke"]
    Vlim = motor["V_lim"]
    Plim = motor["P_lim"]
    I_max = motor["tau_max"] / Kt
    I_req_mag = abs(u) * I_max

    # Sign-aligned current I = s * x, x >= 0
    # 1. Request & winding bound: 0 <= x <= min(I_req_mag, I_max)
    lo = 0.0
    hi = min(I_req_mag, I_max)

    # 2. Voltage bound: |R * s * x + Ke * wm| <= Vlim
    #    => (-Vlim - Ke*wm) / (R*s) ... handle sign s cleanly:
    #    -Vlim <= R*s*x + Ke*wm <= Vlim
    a = R * s
    b = Ke * wm
    if a > 0:
        v_lo = (-Vlim - b) / a
        v_hi = (Vlim - b) / a
    else:
        v_lo = (Vlim - b) / a
        v_hi = (-Vlim - b) / a
    lo = max(lo, v_lo)
    hi = min(hi, v_hi)

    # 3. Shaft rated power bound: |Kt * I * wm| <= Plim
    if abs(wm) > 0.0:
        p_hi = Plim / (Kt * abs(wm))
        hi = min(hi, p_hi)

    if lo > hi + 1e-15:
        return None
    lo = max(0.0, lo)
    hi = max(lo, hi)
    return (lo, hi)


def gear_blend_factor(p0: float, eta: float, p_blend: float = P_BLEND_W) -> float:
    """Sec 6.2.3 smooth passivity-preserving gear factor f."""
    a = min(1.0, max(0.0, p0 / p_blend))
    b = min(1.0, max(0.0, -p0 / p_blend))
    return 1.0 - (1.0 - eta) * a + (1.0 / eta - 1.0) * b


def allocate_battery(
    motors_spec: list[dict[str, Any]],
    p_battery_max_w: float,
    dt_substep: float = 1.0 / 240.0,
) -> dict[str, Any]:
    """
    Sec 6.2.2 & 6.2.3: Exact 1D battery budget allocation via 24-iteration bisection
    plus per-motor electrical/mechanical/gear energy accounting.
    """
    p_cap = max(0.0, p_battery_max_w - COMPUTER_POWER_W)
    p_guard = min(0.1, p_cap * 1e-4) if p_cap > 0.0 else 0.0
    p_alloc = max(0.0, p_cap - p_guard)

    bounds = [local_current_bounds(m["u"], m["wm"], m.get("motor", M400)) for m in motors_spec]

    def total_bus_power(lam: float) -> float:
        total = 0.0
        for m, bnd in zip(motors_spec, bounds):
            if bnd is None or lam <= 0.0:
                continue
            lo, hi = bnd
            x = lam * hi
            if x < lo:
                continue  # open circuit
            s = 1.0 if m["u"] > 0.0 else -1.0
            I = s * x
            mot = m.get("motor", M400)
            p_i = max(0.0, mot["R"] * I * I + mot["Ke"] * m["wm"] * I)
            total += p_i
        return total

    p_at_1 = total_bus_power(1.0)
    if p_at_1 <= p_alloc:
        lam_bisect = 1.0
        lam_exact = 1.0
    else:
        lo_l, hi_l = 0.0, 1.0
        for _ in range(24):
            mid = 0.5 * (lo_l + hi_l)
            if total_bus_power(mid) <= p_alloc:
                lo_l = mid
            else:
                hi_l = mid
        lam_bisect = lo_l
        # High-precision reference (80 iterations) to check 24-iter accuracy
        lo_e, hi_e = 0.0, 1.0
        for _ in range(80):
            mid = 0.5 * (lo_e + hi_e)
            if total_bus_power(mid) <= p_alloc:
                lo_e = mid
            else:
                hi_e = mid
        lam_exact = lo_e

    motor_results = []
    sum_p_bus = 0.0
    sum_p_cu = 0.0
    sum_w_gear = 0.0
    for m, bnd in zip(motors_spec, bounds):
        mot = m.get("motor", M400)
        g = m["ratio"]
        eta = GEAR_EFFICIENCY[g]
        wm = m["wm"]
        w_joint = wm / g
        dtheta = w_joint * dt_substep

        if bnd is None or lam_bisect <= 0.0 or (lam_bisect * bnd[1] < bnd[0]):
            I = 0.0
            open_circuit = True
        else:
            s = 1.0 if m["u"] > 0.0 else -1.0
            I = s * lam_bisect * bnd[1]
            open_circuit = False

        tau_m = mot["Kt"] * I
        p0 = tau_m * wm
        f = gear_blend_factor(p0, eta)
        tau_j = g * tau_m * f

        wm_work = tau_m * g * dtheta
        wj_work = tau_j * dtheta
        w_gear = wm_work - wj_work
        e_cu = mot["R"] * I * I * dt_substep
        e_bus = max(0.0, wm_work + e_cu)
        e_dump = max(0.0, -(wm_work + e_cu))
        v_term = mot["R"] * I + mot["Ke"] * wm

        # Accounting identity: E_bus - E_dump == Wj + Wgear + E_cu
        acct_err = abs((e_bus - e_dump) - (wj_work + w_gear + e_cu))
        assert acct_err < 1e-13, f"Energy balance error {acct_err}"
        assert w_gear >= -1e-15, f"Negative gear dissipation {w_gear}"
        if not open_circuit:
            assert abs(v_term) <= mot["V_nom"] + 1e-9, f"Voltage exceeded 24V: {v_term}"

        sum_p_bus += max(0.0, mot["R"] * I * I + mot["Ke"] * wm * I)
        sum_p_cu += mot["R"] * I * I
        sum_w_gear += w_gear

        motor_results.append({
            "u": m["u"],
            "ratio": g,
            "eta": eta,
            "wm_radps": wm,
            "w_joint_radps": w_joint,
            "local_bounds_A": list(bnd) if bnd is not None else None,
            "open_circuit": open_circuit,
            "current_A": I,
            "terminal_voltage_V": v_term,
            "tau_motor_nm": tau_m,
            "p0_mech_W": p0,
            "gear_blend_f": f,
            "tau_joint_nm": tau_j,
            "p_cu_W": mot["R"] * I * I,
            "e_cu_J": e_cu,
            "w_motor_J": wm_work,
            "w_joint_J": wj_work,
            "w_gear_J": w_gear,
            "e_bus_J": e_bus,
            "e_dump_J": e_dump,
        })

    assert sum_p_bus <= p_cap + 1e-9, f"Bus power {sum_p_bus} exceeded Pcap {p_cap}"

    return {
        "p_battery_max_W": p_battery_max_w,
        "p_cap_W": p_cap,
        "p_guard_W": p_guard,
        "p_alloc_W": p_alloc,
        "lambda_bisect_24": lam_bisect,
        "lambda_exact": lam_exact,
        "lambda_bisect_err": abs(lam_exact - lam_bisect),
        "total_bus_power_W": sum_p_bus,
        "total_copper_loss_W": sum_p_cu,
        "total_gear_dissipation_J": sum_w_gear,
        "motors": motor_results,
    }


def compute_section_6_2() -> dict[str, Any]:
    # 1. M400 / ratio=20 / W090 operating points (PH25)
    I_w090 = 0.5 * W090["mass_kg"] * (W090["radius_m"] ** 2)  # 0.00162 kg*m^2
    w_noload = M400["V_nom"] / M400["Ke"]  # ~628.272 rad/s
    w_knee = M400["P_rated"] / M400["tau_max"]  # 250.0 rad/s

    m400_r20_points = {}
    test_cases = [
        ("stall_u1", 1.0, 0.0),
        ("near_zero_pos_blend", 1.0, 0.005),     # p0 ~ 0.008 W < 1 W blend zone
        ("near_zero_neg_blend", 1.0, -0.005),    # back-driven in blend zone
        ("rated_knee_u1", 1.0, w_knee),
        ("near_noload_u1", 1.0, 600.0),
        ("overspeed_fwd_u1", 1.0, 700.0),        # > no-load, same sign -> open circuit
        ("overspeed_rev_u_neg1", -1.0, 700.0),   # > no-load, reverse drive -> valid braking current
        ("reverse_stall_u_neg1", -1.0, 0.0),
    ]
    for label, u, wm in test_cases:
        res = allocate_battery([{"u": u, "ratio": 20, "wm": wm}], p_battery_max_w=2000.0)
        m400_r20_points[label] = res["motors"][0]

    # 2. Reference Rover: 4 x M400 (ratio=10, u=0.75, stall) under 2kW and 1kW battery
    rover_motors_stall = [{"u": 0.75, "ratio": 10, "wm": 0.0} for _ in range(4)]
    rover_2kw = allocate_battery(rover_motors_stall, p_battery_max_w=2000.0)
    rover_1kw = allocate_battery(rover_motors_stall, p_battery_max_w=1000.0)

    # Verify spec Section 13 & PH26 claims
    assert rover_2kw["lambda_bisect_24"] == 1.0
    assert abs(rover_2kw["total_copper_loss_W"] - 1381.54124064) < 0.01
    assert abs(rover_1kw["lambda_bisect_24"] - 0.8498888) < 1e-4

    # Reference Rover static tractive force check (Sec 13)
    m_rover = 19.226
    slope_rad = math.atan(2.0 / 6.0)  # 18.4349 deg (4-10m: height 0->2m)
    gravity_comp_N = m_rover * G_STD * math.sin(slope_rad)
    tau_j_f1 = rover_2kw["motors"][0]["tau_joint_nm"]
    tractive_f1_N = 4.0 * tau_j_f1 / W210["radius_m"]
    tractive_eta_N = tractive_f1_N * GEAR_EFFICIENCY[10]
    mu_rover_asphalt = math.sqrt(FRICTION_TABLE["rubber"] * FRICTION_TABLE["asphalt"])
    friction_limit_N = m_rover * G_STD * math.cos(slope_rad) * mu_rover_asphalt

    return {
        "m400_ratio20_w090": {
            "w090_spin_inertia_kgm2": I_w090,
            "m400_noload_radps": w_noload,
            "m400_rated_knee_radps": w_knee,
            "operating_points": m400_r20_points,
        },
        "reference_rover_4xM400_r10_u0p75_stall": {
            "battery_2kw": rover_2kw,
            "battery_1kw": rover_1kw,
            "static_check_sec13": {
                "mass_kg": m_rover,
                "slope_deg": math.degrees(slope_rad),
                "gravity_component_N": gravity_comp_N,
                "tractive_force_f1_N": tractive_f1_N,
                "tractive_force_eta0p87_N": tractive_eta_N,
                "friction_limit_asphalt_N": friction_limit_N,
            },
        },
    }


# ===========================================================================
# Verification Mode (Cross-check external result JSON against reference)
# ===========================================================================
def verify_external_json(result_path: Path, ref: dict[str, Any]) -> tuple[bool, list[str]]:
    with result_path.open("r", encoding="utf-8") as f:
        data = json.load(f)

    messages: list[str] = []
    all_pass = True
    checked_any = False

    def record(name: str, passed: bool, detail: str) -> None:
        nonlocal all_pass, checked_any
        checked_any = True
        status = "PASS" if passed else "FAIL"
        messages.append(f"[{status}] {name}: {detail}")
        if not passed:
            all_pass = False

    # Support either top-level or nested under "gates" / "results" (dict or list of gate objects)
    root = data.get("gates", data.get("results", data))
    if isinstance(root, list):
        root = {g["id"]: g for g in root if isinstance(g, dict) and "id" in g}

    # --- PH01 verification ---
    ph01_in = root.get("PH01") or root.get("ph01")
    if isinstance(ph01_in, dict):
        ref_ph01 = ref["PH01"]
        for hz_key in ("60Hz", "120Hz", "240Hz", "480Hz"):
            entry = ph01_in.get(hz_key) or ph01_in.get(hz_key.lower())
            if isinstance(entry, dict) and "y_m" in entry:
                ref_e = ref_ph01["semi_implicit_euler"][hz_key]
                dy = abs(float(entry["y_m"]) - ref_e["y_discrete_m"])
                record(
                    f"PH01.{hz_key}.pos",
                    dy <= 0.001,
                    f"|y - y_discrete| = {dy*1000:.4f} mm (limit <= 1.0 mm)",
                )
            if isinstance(entry, dict) and "v_mps" in entry:
                dv = abs(float(entry["v_mps"]) - ref_ph01["continuous"]["v_mps"])
                record(
                    f"PH01.{hz_key}.vel",
                    dv <= 0.001,
                    f"|v - v_cont| = {dv:.6f} m/s (limit <= 0.001 m/s)",
                )

    # --- PH02 verification ---
    ph02_in = root.get("PH02") or root.get("ph02")
    if isinstance(ph02_in, dict):
        for case_name, ref_case in ref["PH02"]["cases"].items():
            entry = ph02_in.get(case_name)
            if isinstance(entry, dict):
                if "total_mass_kg" in entry:
                    rel_m = abs(float(entry["total_mass_kg"]) - ref_case["total_mass_kg"]) / ref_case["total_mass_kg"]
                    record(f"PH02.{case_name}.mass", rel_m <= 1e-5, f"rel_err={rel_m:.3e} (limit <= 1e-5)")
                if "principal_inertia_kgm2" in entry:
                    got = np.sort(np.asarray(entry["principal_inertia_kgm2"], dtype=float))
                    exp = np.sort(np.asarray(ref_case["principal_inertia_kgm2"], dtype=float))
                    rel_i = float(np.linalg.norm(got - exp) / np.linalg.norm(exp))
                    record(f"PH02.{case_name}.principal_inertia", rel_i <= 1e-5, f"rel_err={rel_i:.3e} (limit <= 1e-5)")

    # --- PH04 verification ---
    ph04_in = root.get("PH04") or root.get("ph04")
    if isinstance(ph04_in, dict):
        for pair_key, ref_pair in ref["PH04"]["pairs"].items():
            entry = ph04_in.get(pair_key)
            if isinstance(entry, dict):
                if "hold_slid" in entry:
                    record(f"PH04.{pair_key}.hold", entry["hold_slid"] is False, f"hold_slid={entry['hold_slid']}")
                if "slide_slid" in entry:
                    record(f"PH04.{pair_key}.slide", entry["slide_slid"] is True, f"slide_slid={entry['slide_slid']}")

    # --- PH05 verification ---
    ph05_in = root.get("PH05") or root.get("ph05")
    if isinstance(ph05_in, dict):
        for sc_name, ref_sc in ref["PH05"]["scenarios"].items():
            entry = ph05_in.get(sc_name)
            if isinstance(entry, dict) and "p_after_kgmps" in entry:
                dp = abs(float(entry["p_after_kgmps"]) - ref_sc["p_before_kgmps"])
                rel_p = dp / ref_sc["p_scale_kgmps"]
                record(f"PH05.{sc_name}.momentum", rel_p <= 0.01, f"rel_p_err={rel_p:.4e} (limit <= 0.01)")

    # --- Section 6.2 verification ---
    s62_in = root.get("section_6_2") or root.get("motor62")
    if isinstance(s62_in, dict):
        for key in ("battery_2kw", "battery_1kw"):
            entry = s62_in.get(key)
            if isinstance(entry, dict) and "lambda" in entry:
                exp_lam = ref["section_6_2"]["reference_rover_4xM400_r10_u0p75_stall"][key]["lambda_bisect_24"]
                dlam = abs(float(entry["lambda"]) - exp_lam)
                record(f"Sec6.2.{key}.lambda", dlam <= 1e-4, f"|lam - ref| = {dlam:.3e} (limit <= 1e-4)")

    if not checked_any:
        messages.append("[FAIL] No recognized P0 gate keys (PH01, PH02, PH04, PH05, section_6_2) found in input JSON.")
        return False, messages

    return all_pass, messages


# ===========================================================================
# Main Entrypoint
# ===========================================================================
def main() -> int:
    parser = argparse.ArgumentParser(description="FORGE ARENA P0 Independent Physics Verifier")
    parser.add_argument(
        "--verify",
        type=Path,
        default=None,
        help="Path to external simulation result JSON to cross-check against independent Python references",
    )
    parser.add_argument(
        "positional_verify",
        nargs="?",
        type=Path,
        default=None,
        help="Optional positional path to external result JSON (alias for --verify)",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("docs/p0/python-reference-values.json"),
        help="Output path for reference JSON (default: docs/p0/python-reference-values.json)",
    )
    args = parser.parse_args()

    ref = {
        "spec_version": "FORGE_ARENA_design_v1.3",
        "numpy_version": np.__version__,
        "PH01": compute_ph01(),
        "PH02": compute_ph02(),
        "PH04": compute_ph04(),
        "PH05": compute_ph05(),
        "section_6_2": compute_section_6_2(),
    }

    # Write reference JSON
    out_path: Path = args.out
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8") as f:
        json.dump(ref, f, indent=2, sort_keys=False)
        f.write("\n")

    print("=== FORGE ARENA P0 Independent Python Reference Derivation ===")
    print(f"Reference JSON written to: {out_path}")
    ph01 = ref["PH01"]
    print(
        f"[PASS] PH01: y_cont(0.3s)={ph01['continuous']['y_m']:.6f}m, "
        f"v_cont={ph01['continuous']['v_mps']:.6f}m/s | "
        f"err(120Hz)={ph01['semi_implicit_euler']['120Hz']['pos_err_vs_continuous_cm']:.4f}cm, "
        f"err(240Hz)={ph01['semi_implicit_euler']['240Hz']['pos_err_vs_continuous_cm']:.4f}cm | "
        f"conv ratios={ph01['convergence']['ratio_60_to_120']:.4f}/{ph01['convergence']['ratio_120_to_240']:.4f} | "
        f"g=9.5 dev(240Hz)={ph01['negative_g_9p5']['pos_diff_discrete_240Hz_mm']:.3f}mm"
    )
    ph02 = ref["PH02"]
    print(
        f"[PASS] PH02: {len(ph02['cases'])} composite/degenerate cases verified "
        f"(max rel Frobenius err = {max(c['rel_frobenius_error'] for c in ph02['cases'].values()):.2e}, "
        f"all PD + det=+1 + triangle ineq + I^-1 tau exact)"
    )
    ph04 = ref["PH04"]
    r_asph = ph04["pairs"]["rubber_on_asphalt"]
    print(
        f"[PASS] PH04: {len(ph04['pairs'])} material pairs verified | "
        f"rubber/asphalt mu={r_asph['mu_effective_multiply']:.5f}, "
        f"theta_c={r_asph['critical_angle_deg']:.3f}deg, "
        f"a(+2deg)={r_asph['slide_accel_mps2']:.4f}m/s^2"
    )
    ph05 = ref["PH05"]
    print(
        f"[PASS] PH05: {len(ph05['scenarios'])} collision scenarios verified "
        f"(e=0.05, e=1.0, 3:1 mass, zero-momentum; exact p conservation & KE dissipation >= 0)"
    )
    s62 = ref["section_6_2"]["reference_rover_4xM400_r10_u0p75_stall"]
    print(
        f"[PASS] Sec6.2: Rover 4xM400(r=10,u=0.75,stall) | "
        f"2kW: lam={s62['battery_2kw']['lambda_bisect_24']:.6f}, P_cu={s62['battery_2kw']['total_copper_loss_W']:.2f}W | "
        f"1kW: lam={s62['battery_1kw']['lambda_bisect_24']:.6f}, P_cu={s62['battery_1kw']['total_copper_loss_W']:.2f}W | "
        f"M400/r20/W090 8 operating points all W_gear >= 0"
    )

    verify_target = args.verify or args.positional_verify
    if verify_target is not None:
        print(f"\n=== Verifying External Result JSON: {verify_target} ===")
        passed, msgs = verify_external_json(verify_target, ref)
        for m in msgs:
            print(m)
        print(f"OVERALL VERIFICATION: {'PASS' if passed else 'FAIL'}")
        return 0 if passed else 1

    return 0


if __name__ == "__main__":
    sys.exit(main())
