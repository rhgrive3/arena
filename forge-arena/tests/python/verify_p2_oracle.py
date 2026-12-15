#!/usr/bin/env python3
"""
FORGE ARENA P2 — Independent Python Reference Oracle (NumPy + SciPy)

Derived strictly from FORGE_ARENA_design_v1.3.md (Sections 3.2, 4, 6.2, 6.3, 9.1)
and docs/p1/state-layout-p1.json with zero code copied from TypeScript.

Computes and self-verifies:
  1. Sec 6.2.1-6.2.3 Motor/Gear Electrical Model (M200/M400 x 5 gear ratios x 6 regimes,
     smooth gear blend Pblend=1W passivity & exact energy identity).
  2. Sec 6.2.2 Shared Battery Budget & 24-Iter Bisection (Reference Rover 4xM400 u=0.75
     at 2kW & 1kW, mixed motoring+regen proving zero regen offset, B30 & B50 depletion).
  3. Sec 6.2.4 Implicit Rotor ODE Reference (M400/ratio=20/W090, I=0.00162 kg*m^2,
     High-Res RK45 vs 240Hz Implicit Backward-Euler + 60/120/240/480Hz convergence).
  4. Angvel Clamp (ratio=1, 3) Analytical Reference (M200/M400 x W090/W140 at 1/240s vs
     1/960s: no-load speed, clamp speed, phantom sink power P_sink, |dtheta| per microstep).
  5. Sec 6.2.5 Passive Brake & Sec 6.3 Spring-Damper ODE Reference (hill-hold vs slip,
     zero-crossing non-reversal, damped harmonic oscillator k=1200, c=30, m=1.5).
  6. Sec 3.2 Sensor Kinematics & Quantization (local linear/angular velocity, bodyUpXYZ,
     bodyForwardXYZ, headingError +/-pi -> -3.141 clamp, horizNorm < 1e-4 singularity).
  7. Sec 9.1 FORGE-STATE-1 Binary Layout Reference (Header + Tags 1..7 + SHA-256 on
     canonical synthetic state vector for cross-checking TypeScript encodeForgeStateV1).

Usage:
  python3 tests/python/verify_p2_oracle.py --self-test
  python3 tests/python/verify_p2_oracle.py --emit-json docs/p2/python-p2-reference.json
  python3 tests/python/verify_p2_oracle.py --self-test --emit-json docs/p2/python-p2-reference.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import struct
import sys
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path
from typing import Any

import numpy as np
from scipy.integrate import solve_ivp

# ===========================================================================
# Specification Constants (FORGE_ARENA_design_v1.3.md Sections 3.2, 4, 6.2, 6.3)
# ===========================================================================
V_NOMINAL = 24.0
V_LIM_RESERVE = 0.002
V_LIM = V_NOMINAL - V_LIM_RESERVE  # 23.998 V
P_LIM_RESERVE = 0.02
P_BLEND_W = 1.0
COMPUTER_POWER_W = 2.0
P_GUARD_MAX_W = 0.1
P_GUARD_REL = 1e-4
BISECTION_ITERS = 24

OUTER_HZ = 120
OUTER_DT = 1.0 / OUTER_HZ
SUBSTEPS_PER_TICK = 2
SUBSTEP_DT = 1.0 / 240.0
MICRO_SUBSTEP_DT = 1.0 / 960.0

VM_SCALE = 1_000_000

MOTOR_CATALOG: dict[str, dict[str, float]] = {
    "M200": {
        "p_rated": 200.0,
        "p_lim": 200.0 - P_LIM_RESERVE,
        "v_nom": V_NOMINAL,
        "v_lim": V_LIM,
        "tau_max": 0.8,
        "R": 0.7,
        "Kt": 0.0382,
        "Ke": 0.0382,
    },
    "M400": {
        "p_rated": 400.0,
        "p_lim": 400.0 - P_LIM_RESERVE,
        "v_nom": V_NOMINAL,
        "v_lim": V_LIM,
        "tau_max": 1.6,
        "R": 0.35,
        "Kt": 0.0382,
        "Ke": 0.0382,
    },
}

GEAR_EFFICIENCY: dict[int, float] = {
    1: 0.95,
    3: 0.92,
    5: 0.90,
    10: 0.87,
    20: 0.82,
}

GEAR_RATIOS: tuple[int, ...] = (1, 3, 5, 10, 20)

WHEEL_CATALOG: dict[str, dict[str, float]] = {
    "W090": {"radius_m": 0.09, "width_m": 0.055, "mass_kg": 0.40},
    "W140": {"radius_m": 0.14, "width_m": 0.080, "mass_kg": 0.85},
    "W210": {"radius_m": 0.21, "width_m": 0.110, "mass_kg": 1.80},
}

BATTERY_CATALOG: dict[str, dict[str, float]] = {
    "B30": {"capacity_J": 108_000.0, "max_discharge_W": 1000.0},
    "B50": {"capacity_J": 180_000.0, "max_discharge_W": 2000.0},
    "B100": {"capacity_J": 360_000.0, "max_discharge_W": 1000.0},
    "B200": {"capacity_J": 720_000.0, "max_discharge_W": 2000.0},
}


def wheel_axial_inertia(wheel_sku: str) -> float:
    """Solid cylinder axial inertia I_x = 0.5 * m * r^2 (Sec 4 & 5)."""
    w = WHEEL_CATALOG[wheel_sku]
    return 0.5 * w["mass_kg"] * (w["radius_m"] ** 2)


# ===========================================================================
# 1. Sec 6.2.1 - 6.2.3: Pure Motor / Gear Electrical Model
# ===========================================================================
def compute_feasible_interval(
    sku: str,
    u: float,
    wm: float,
    v_lim: float | None = None,
    p_lim: float | None = None,
) -> dict[str, Any]:
    """
    Sec 6.2.1: Compute feasible current magnitude interval [lo, hi] for I = s * x (x >= 0)
    given command u in [-1, 1] and motor average speed wm (rad/s).
    """
    m = MOTOR_CATALOG[sku]
    R = m["R"]
    Kt = m["Kt"]
    Ke = m["Ke"]
    Vlim = m["v_lim"] if v_lim is None else v_lim
    Plim = m["p_lim"] if p_lim is None else p_lim
    i_max = m["tau_max"] / Kt
    i_req_mag = abs(u) * i_max

    if u == 0.0:
        return {
            "feasible": False,
            "sign": 0,
            "lo": 0.0,
            "hi": 0.0,
            "i_req_mag": 0.0,
            "i_max_winding": i_max,
        }

    s = 1 if u > 0.0 else -1
    lo = 0.0
    hi = min(i_req_mag, i_max)

    # Voltage constraint: |R * (s * x) + Ke * wm| <= Vlim
    # Since s in {-1, +1}: -Vlim <= s * R * x + Ke * wm <= Vlim
    # Multiplying by s: -Vlim <= R * x + s * Ke * wm <= Vlim
    v_lo = (-Vlim - s * Ke * wm) / R
    v_hi = (Vlim - s * Ke * wm) / R
    lo = max(lo, v_lo)
    hi = min(hi, v_hi)

    # Shaft rated power constraint: |Kt * I * wm| <= Plim
    if abs(wm) > 0.0:
        p_hi = Plim / (Kt * abs(wm))
        hi = min(hi, p_hi)

    if lo > hi + 1e-15:
        return {
            "feasible": False,
            "sign": s,
            "lo": 0.0,
            "hi": 0.0,
            "i_req_mag": i_req_mag,
            "i_max_winding": i_max,
        }

    lo = max(0.0, lo)
    hi = max(lo, hi)
    return {
        "feasible": True,
        "sign": s,
        "lo": lo,
        "hi": hi,
        "i_req_mag": i_req_mag,
        "i_max_winding": i_max,
    }


def gear_blend_factor(p0: float, eta: float, p_blend: float = P_BLEND_W) -> float:
    """Sec 6.2.3 smooth passivity-preserving gear efficiency factor f."""
    a = min(1.0, max(0.0, p0 / p_blend))
    b = min(1.0, max(0.0, -p0 / p_blend))
    return 1.0 - (1.0 - eta) * a + (1.0 / eta - 1.0) * b


def motor_step_accounting(
    sku: str,
    ratio: int,
    u: float,
    wm: float,
    current_a: float,
    delta: float = SUBSTEP_DT,
    p_blend: float = P_BLEND_W,
) -> dict[str, float]:
    """Sec 6.2.3 per-motor torque, voltage, power, and work/energy accounting."""
    m = MOTOR_CATALOG[sku]
    R = m["R"]
    Kt = m["Kt"]
    Ke = m["Ke"]
    eta = GEAR_EFFICIENCY[ratio]

    w_joint = wm / ratio
    dtheta = w_joint * delta
    tau_m = Kt * current_a
    p0 = tau_m * wm
    f = gear_blend_factor(p0, eta, p_blend)
    tau_j = ratio * tau_m * f
    v_term = R * current_a + Ke * wm
    wm_work = Kt * current_a * ratio * dtheta
    wj_work = tau_j * dtheta
    w_gear = wm_work - wj_work
    e_cu = R * (current_a ** 2) * delta
    e_elec = wm_work + e_cu
    e_bus = max(0.0, e_elec)
    e_dump = max(0.0, -e_elec)
    p_bus = max(0.0, R * (current_a ** 2) + Ke * wm * current_a)

    return {
        "u": u,
        "wm_rad_s": wm,
        "w_joint_rad_s": w_joint,
        "delta_theta_rad": dtheta,
        "current_A": current_a,
        "tau_m_Nm": tau_m,
        "tau_j_Nm": tau_j,
        "p0_W": p0,
        "f_blend": f,
        "v_term_V": v_term,
        "Wm_J": wm_work,
        "Wj_J": wj_work,
        "Wgear_J": w_gear,
        "E_cu_J": e_cu,
        "E_bus_J": e_bus,
        "E_dump_J": e_dump,
        "P_bus_W": p_bus,
        "identity_residual_J": (e_bus - e_dump) - (wj_work + w_gear + e_cu),
    }


def compute_sec6_2_electrical_model() -> dict[str, Any]:
    """Verify all 6 operating regimes across M200/M400 and all 5 gear ratios + Pblend sweep."""
    regimes: list[tuple[str, float, float]] = [
        ("zero_speed", 1.0, 0.0),
        ("rated_knee", 1.0, 300.0),
        ("near_no_load", 1.0, 600.0),
        ("external_overspeed_open_circuit", 1.0, 700.0),
        ("external_overspeed_reverse_braking", -1.0, 700.0),
        ("reversal_through_zero", 1.0, -100.0),
    ]

    matrix: dict[str, Any] = {}
    max_identity_err = 0.0
    min_wgear = float("inf")

    for sku in ("M200", "M400"):
        matrix[sku] = {}
        for regime_name, u, wm in regimes:
            iv = compute_feasible_interval(sku, u, wm)
            current_a = (iv["sign"] * iv["hi"]) if iv["feasible"] else 0.0

            # Regime-specific invariants
            if regime_name == "zero_speed":
                assert iv["feasible"] and iv["lo"] == 0.0
                assert abs(iv["hi"] - iv["i_max_winding"]) < 1e-12
            elif regime_name == "rated_knee":
                assert iv["feasible"] and iv["lo"] == 0.0
                expected_p_hi = MOTOR_CATALOG[sku]["p_lim"] / (MOTOR_CATALOG[sku]["Kt"] * wm)
                assert abs(iv["hi"] - expected_p_hi) < 1e-12
            elif regime_name == "near_no_load":
                assert iv["feasible"] and iv["lo"] == 0.0
                expected_v_hi = (V_LIM - MOTOR_CATALOG[sku]["Ke"] * wm) / MOTOR_CATALOG[sku]["R"]
                assert abs(iv["hi"] - expected_v_hi) < 1e-12
            elif regime_name == "external_overspeed_open_circuit":
                assert not iv["feasible"] and current_a == 0.0
            elif regime_name == "external_overspeed_reverse_braking":
                assert iv["feasible"] and iv["lo"] > 0.0 and iv["hi"] > iv["lo"]
                expected_lo = (MOTOR_CATALOG[sku]["Ke"] * wm - V_LIM) / MOTOR_CATALOG[sku]["R"]
                assert abs(iv["lo"] - expected_lo) < 1e-12
            elif regime_name == "reversal_through_zero":
                assert iv["feasible"] and iv["lo"] == 0.0
                assert abs(iv["hi"] - iv["i_max_winding"]) < 1e-12

            by_ratio: dict[str, Any] = {}
            for ratio in GEAR_RATIOS:
                acct = motor_step_accounting(sku, ratio, u, wm, current_a, SUBSTEP_DT)
                assert acct["Wgear_J"] >= -1e-15, f"Negative Wgear: {acct}"
                assert abs(acct["identity_residual_J"]) < 1e-14, f"Identity mismatch: {acct}"
                if iv["feasible"]:
                    assert abs(acct["v_term_V"]) <= V_NOMINAL + 1e-12
                    assert abs(acct["p0_W"]) <= MOTOR_CATALOG[sku]["p_rated"] + 1e-12
                max_identity_err = max(max_identity_err, abs(acct["identity_residual_J"]))
                min_wgear = min(min_wgear, acct["Wgear_J"])
                by_ratio[str(ratio)] = acct

            matrix[sku][regime_name] = {
                "u": u,
                "wm_rad_s": wm,
                "interval": iv,
                "by_ratio": by_ratio,
            }

    # Smooth gear blend passivity sweep around p0 = 0 (Pblend = 1 W)
    p0_sweep = [-5.0, -1.0, -0.5, -0.1, -1e-6, 0.0, 1e-6, 0.1, 0.5, 1.0, 5.0]
    blend_sweep: dict[str, list[dict[str, float]]] = {}
    for ratio in GEAR_RATIOS:
        eta = GEAR_EFFICIENCY[ratio]
        rows = []
        for p0 in p0_sweep:
            f = gear_blend_factor(p0, eta, P_BLEND_W)
            w_gear_rate = p0 * (1.0 - f)  # Wgear / delta
            if p0 > 0.0:
                assert eta - 1e-15 <= f <= 1.0 + 1e-15
            elif p0 < 0.0:
                assert 1.0 - 1e-15 <= f <= (1.0 / eta) + 1e-15
            else:
                assert f == 1.0
            assert w_gear_rate >= -1e-15
            rows.append({"p0_W": p0, "f": f, "gear_loss_rate_W": w_gear_rate})
        blend_sweep[str(ratio)] = rows

    return {
        "constants": {
            "V_nom_V": V_NOMINAL,
            "V_lim_V": V_LIM,
            "P_lim_reserve_W": P_LIM_RESERVE,
            "P_blend_W": P_BLEND_W,
            "substep_dt_s": SUBSTEP_DT,
        },
        "max_energy_identity_residual_J": max_identity_err,
        "min_wgear_J": min_wgear,
        "regimes_matrix": matrix,
        "gear_blend_sweep": blend_sweep,
    }


# ===========================================================================
# 2. Sec 6.2.2: Shared Battery Budget, 24-Iter Bisection & Depletion
# ===========================================================================
def allocate_battery_budget(
    motors: list[dict[str, Any]],
    p_battery_max_w: float,
    e_motor_remaining_j: float | None = None,
    delta: float = SUBSTEP_DT,
) -> dict[str, Any]:
    """
    Sec 6.2.2 exact 1D battery allocation with 24-iteration bisection.
    Each motor dict has: {"id": str, "sku": str, "ratio": int, "u": float, "wm": float}.
    """
    p_power_cap = max(0.0, p_battery_max_w - COMPUTER_POWER_W)
    if e_motor_remaining_j is not None:
        p_cap = min(p_power_cap, max(0.0, e_motor_remaining_j) / delta)
    else:
        p_cap = p_power_cap
    p_guard = min(P_GUARD_MAX_W, p_cap * P_GUARD_REL) if p_cap > 0.0 else 0.0
    p_alloc = max(0.0, p_cap - p_guard)

    intervals = [compute_feasible_interval(m["sku"], m["u"], m["wm"]) for m in motors]

    def eval_total_bus_power(lam: float) -> tuple[float, list[float], list[float]]:
        total = 0.0
        currents = []
        bus_powers = []
        for m, iv in zip(motors, intervals):
            if (not iv["feasible"]) or lam <= 0.0:
                currents.append(0.0)
                bus_powers.append(0.0)
                continue
            x = lam * iv["hi"]
            if x < iv["lo"]:
                currents.append(0.0)
                bus_powers.append(0.0)
                continue
            I = iv["sign"] * x
            mot = MOTOR_CATALOG[m["sku"]]
            p_i = max(0.0, mot["R"] * I * I + mot["Ke"] * m["wm"] * I)
            currents.append(I)
            bus_powers.append(p_i)
            total += p_i
        return total, currents, bus_powers

    p_at_1, _, _ = eval_total_bus_power(1.0)
    if p_at_1 <= p_alloc:
        lam = 1.0
        lam_exact = 1.0
        bisection_used = False
    else:
        bisection_used = True
        lo_l, hi_l = 0.0, 1.0
        for _ in range(BISECTION_ITERS):
            mid = 0.5 * (lo_l + hi_l)
            p_mid, _, _ = eval_total_bus_power(mid)
            if p_mid <= p_alloc:
                lo_l = mid
            else:
                hi_l = mid
        lam = lo_l

        # 80-iter reference for error bound check
        lo_e, hi_e = 0.0, 1.0
        for _ in range(80):
            mid = 0.5 * (lo_e + hi_e)
            p_mid, _, _ = eval_total_bus_power(mid)
            if p_mid <= p_alloc:
                lo_e = mid
            else:
                hi_e = mid
        lam_exact = lo_e

    total_bus_w, currents, bus_powers = eval_total_bus_power(lam)
    assert total_bus_w <= p_cap + 1e-12, f"Budget exceeded: {total_bus_w} > {p_cap}"

    accountings = []
    for m, I in zip(motors, currents):
        acct = motor_step_accounting(m["sku"], m["ratio"], m["u"], m["wm"], I, delta)
        acct["id"] = m["id"]
        accountings.append(acct)

    return {
        "lambda": lam,
        "lambda_exact_80iter": lam_exact,
        "lambda_bisect_abs_err": abs(lam_exact - lam),
        "p_cap_W": p_cap,
        "p_guard_W": p_guard,
        "p_alloc_W": p_alloc,
        "total_bus_power_W": total_bus_w,
        "bisection_used": bisection_used,
        "currents_A": currents,
        "bus_powers_W": bus_powers,
        "accountings": accountings,
    }


def simulate_battery_depletion(
    battery_sku: str,
    motors: list[dict[str, Any]],
) -> dict[str, Any]:
    """
    Simulate 120Hz outer ticks (2 x 240Hz internal substeps) until battery depletion
    per Sec 6.2.2 & 6.2.5.
    """
    bat = BATTERY_CATALOG[battery_sku]
    e_rem = bat["capacity_J"]
    p_max = bat["max_discharge_W"]
    e_comp_tick = COMPUTER_POWER_W * OUTER_DT

    tick = 0
    cum_comp_j = 0.0
    cum_motor_j = 0.0
    cum_cu_j = 0.0
    depletion_tick = -1
    first_partial_tick = -1

    while tick < 30_000:
        if e_rem < e_comp_tick:
            # Insufficient for computer reservation: consume remainder, power off
            cum_comp_j += e_rem
            e_rem = 0.0
            depletion_tick = tick
            break

        e_after_comp = e_rem - e_comp_tick
        e_motor_avail = e_after_comp
        tick_motor_bus = 0.0
        tick_cu = 0.0

        for _sub in range(SUBSTEPS_PER_TICK):
            alloc = allocate_battery_budget(motors, p_max, e_motor_avail, SUBSTEP_DT)
            sub_bus_j = sum(a["E_bus_J"] for a in alloc["accountings"])
            sub_cu_j = sum(a["E_cu_J"] for a in alloc["accountings"])
            if e_motor_avail < (p_max - COMPUTER_POWER_W) * SUBSTEP_DT and first_partial_tick < 0:
                first_partial_tick = tick
            e_motor_avail -= sub_bus_j
            if -1e-9 <= e_motor_avail < 0.0:
                e_motor_avail = 0.0
            assert e_motor_avail >= 0.0, f"Negative battery energy: {e_motor_avail}"
            tick_motor_bus += sub_bus_j
            tick_cu += sub_cu_j

        e_rem = e_motor_avail
        cum_comp_j += e_comp_tick
        cum_motor_j += tick_motor_bus
        cum_cu_j += tick_cu
        tick += 1

    assert depletion_tick > 0, f"Battery {battery_sku} did not deplete within limit"
    assert e_rem == 0.0
    assert abs((cum_comp_j + cum_motor_j) - bat["capacity_J"]) < 1e-6

    return {
        "battery_sku": battery_sku,
        "capacity_J": bat["capacity_J"],
        "max_discharge_W": p_max,
        "first_energy_limited_tick": first_partial_tick,
        "depletion_tick": depletion_tick,
        "depletion_time_s": depletion_tick * OUTER_DT,
        "final_remaining_J": e_rem,
        "cumulative_computer_J": cum_comp_j,
        "cumulative_motor_bus_J": cum_motor_j,
        "cumulative_copper_loss_J": cum_cu_j,
        "total_accounted_J": cum_comp_j + cum_motor_j,
    }


def compute_sec6_2_2_battery_budget() -> dict[str, Any]:
    rover_stall_u075 = [
        {"id": f"drive{i}", "sku": "M400", "ratio": 10, "u": 0.75, "wm": 0.0}
        for i in range(4)
    ]
    alloc_2kw = allocate_battery_budget(rover_stall_u075, 2000.0)
    alloc_1kw = allocate_battery_budget(rover_stall_u075, 1000.0)

    assert alloc_2kw["lambda"] == 1.0 and not alloc_2kw["bisection_used"]
    assert alloc_1kw["bisection_used"]
    assert 0.849 < alloc_1kw["lambda"] < 0.851
    assert alloc_1kw["lambda_bisect_abs_err"] <= 2.0 ** (-BISECTION_ITERS)

    # Analytical lambda check for 1kW pure stall
    i_req = 0.75 * (MOTOR_CATALOG["M400"]["tau_max"] / MOTOR_CATALOG["M400"]["Kt"])
    p_full_4 = 4.0 * MOTOR_CATALOG["M400"]["R"] * (i_req ** 2)
    lam_analytic_1kw = math.sqrt(alloc_1kw["p_alloc_W"] / p_full_4)
    assert abs(alloc_1kw["lambda"] - lam_analytic_1kw) <= 2.0 ** (-BISECTION_ITERS) + 1e-12

    # Mixed motoring + regenerating fleet: prove NO regen offset across motors
    # 2 motors motoring hard at wm=200 (each > 500W bus), 2 motors overspeed reverse-braking
    # at wm=700, u=-1.0 (each regenerating strongly into dump resistor, p_i = 0W).
    mixed_fleet = [
        {"id": "mot0", "sku": "M400", "ratio": 10, "u": 1.0, "wm": 200.0},
        {"id": "mot1", "sku": "M400", "ratio": 10, "u": 1.0, "wm": 200.0},
        {"id": "reg0", "sku": "M400", "ratio": 10, "u": -1.0, "wm": 700.0},
        {"id": "reg1", "sku": "M400", "ratio": 10, "u": -1.0, "wm": 700.0},
    ]
    motoring_only = mixed_fleet[:2]
    alloc_mixed = allocate_battery_budget(mixed_fleet, 1000.0)
    alloc_motoring_only = allocate_battery_budget(motoring_only, 1000.0)

    # Regen motors MUST have bus_power == 0 and E_dump > 0
    assert alloc_mixed["bus_powers_W"][2] == 0.0
    assert alloc_mixed["bus_powers_W"][3] == 0.0
    assert alloc_mixed["accountings"][2]["E_dump_J"] > 0.0
    assert alloc_mixed["accountings"][3]["E_dump_J"] > 0.0
    # Motoring motors MUST receive the exact same lambda and currents as if regen motors were absent!
    assert alloc_mixed["lambda"] == alloc_motoring_only["lambda"]
    assert abs(alloc_mixed["currents_A"][0] - alloc_motoring_only["currents_A"][0]) < 1e-15
    assert abs(alloc_mixed["currents_A"][1] - alloc_motoring_only["currents_A"][1]) < 1e-15
    assert abs(alloc_mixed["total_bus_power_W"] - alloc_motoring_only["total_bus_power_W"]) < 1e-12

    # Battery depletion trajectories for B30 & B50 under 4xM400 full stall (u=1.0)
    rover_stall_u1 = [
        {"id": f"drive{i}", "sku": "M400", "ratio": 10, "u": 1.0, "wm": 0.0}
        for i in range(4)
    ]
    depletion_b30 = simulate_battery_depletion("B30", rover_stall_u1)
    depletion_b50 = simulate_battery_depletion("B50", rover_stall_u1)

    return {
        "rover_4xM400_u075_stall_2kW": alloc_2kw,
        "rover_4xM400_u075_stall_1kW": {
            **alloc_1kw,
            "lambda_analytical": lam_analytic_1kw,
        },
        "mixed_motoring_and_regen_no_offset": {
            "mixed_1kW": alloc_mixed,
            "motoring_only_1kW": alloc_motoring_only,
            "lambda_diff": abs(alloc_mixed["lambda"] - alloc_motoring_only["lambda"]),
            "regen_dump_energy_per_substep_J": (
                alloc_mixed["accountings"][2]["E_dump_J"]
                + alloc_mixed["accountings"][3]["E_dump_J"]
            ),
            "no_regen_offset_verified": True,
        },
        "depletion_B30": depletion_b30,
        "depletion_B50": depletion_b50,
    }


# ===========================================================================
# 3. Sec 6.2.4: Implicit Rotor ODE Reference (RK45 vs Implicit Backward-Euler)
# ===========================================================================
def _single_motor_torque_and_powers(
    sku: str,
    ratio: int,
    u: float,
    w_joint: float,
    p_battery_max_w: float = 2000.0,
) -> tuple[float, float, float, float, float, float]:
    """
    Returns (tau_j, I, v_term, P_bus, P_cu, P_gear) at instantaneous/avg joint speed w_joint.
    """
    wm = ratio * w_joint
    alloc = allocate_battery_budget(
        [{"id": "m0", "sku": sku, "ratio": ratio, "u": u, "wm": wm}],
        p_battery_max_w,
        delta=SUBSTEP_DT,
    )
    a = alloc["accountings"][0]
    return (
        a["tau_j_Nm"],
        a["current_A"],
        a["v_term_V"],
        a["P_bus_W"],
        a["E_cu_J"] / SUBSTEP_DT,
        a["Wgear_J"] / SUBSTEP_DT,
    )


def solve_implicit_rotor_backward_euler(
    sku: str,
    ratio: int,
    wheel_sku: str,
    u: float,
    t_end: float,
    hz: int,
    p_battery_max_w: float = 2000.0,
) -> dict[str, Any]:
    """
    Sec 6.2.4 discrete Implicit Backward-Euler solver for isolated rotor:
      w_{k+1} = w_k + (tau_j(g * w_{k+1}) / I_wheel) * delta
      z = g * w_{k+1}, residual r(z) = g * (w_k + (tau_j(z)/I_wheel)*delta) - z = 0.
    """
    I_wheel = wheel_axial_inertia(wheel_sku)
    delta = 1.0 / hz
    n_steps = int(round(t_end * hz))
    w = 0.0
    theta = 0.0

    cum_e_bus = 0.0
    cum_e_cu = 0.0
    cum_w_gear = 0.0
    cum_w_j = 0.0
    cum_e_dump = 0.0
    max_res = 0.0
    last_i = 0.0
    last_v = 0.0
    checkpoints: list[dict[str, float]] = []

    for step in range(1, n_steps + 1):
        # Bracket and solve F(z) - z = 0 accurately (monotone decreasing in z for u > 0)
        z_lo = ratio * w
        # Upper bound: max possible acceleration at stall
        tau_max_j = ratio * MOTOR_CATALOG[sku]["tau_max"]
        z_hi = z_lo + ratio * (tau_max_j / I_wheel) * delta + 1.0

        def residual(z: float) -> float:
            tau_j, _, _, _, _, _ = _single_motor_torque_and_powers(
                sku, ratio, u, z / ratio, p_battery_max_w
            )
            w_next = w + (tau_j / I_wheel) * delta
            return ratio * w_next - z

        r_lo = residual(z_lo)
        r_hi = residual(z_hi)
        assert r_lo >= -1e-12 and r_hi <= 1e-12, f"Bracket failed: r_lo={r_lo}, r_hi={r_hi}"

        a_z, b_z = z_lo, z_hi
        for _ in range(80):
            mid = 0.5 * (a_z + b_z)
            if residual(mid) >= 0.0:
                a_z = mid
            else:
                b_z = mid
        z_sol = 0.5 * (a_z + b_z)
        res_final = abs(residual(z_sol))
        max_res = max(max_res, res_final)

        alloc = allocate_battery_budget(
            [{"id": "m0", "sku": sku, "ratio": ratio, "u": u, "wm": z_sol}],
            p_battery_max_w,
            delta=delta,
        )
        acct = alloc["accountings"][0]
        w_next = w + (acct["tau_j_Nm"] / I_wheel) * delta
        theta += w_next * delta
        w = w_next

        cum_e_bus += acct["E_bus_J"]
        cum_e_cu += acct["E_cu_J"]
        cum_w_gear += acct["Wgear_J"]
        cum_w_j += acct["Wj_J"]
        cum_e_dump += acct["E_dump_J"]
        last_i = acct["current_A"]
        last_v = acct["v_term_V"]

        # Record checkpoints at 0.05s intervals if aligned
        if hz == 240 and step % 12 == 0:
            checkpoints.append(
                {
                    "substep": step,
                    "t_s": step * delta,
                    "w_rad_s": w,
                    "theta_rad": theta,
                    "I_A": last_i,
                    "V_V": last_v,
                    "E_bus_J": cum_e_bus,
                    "E_cu_J": cum_e_cu,
                    "Wgear_J": cum_w_gear,
                    "KE_J": 0.5 * I_wheel * w * w,
                }
            )

    ke_final = 0.5 * I_wheel * w * w
    # Exact discrete electrical-mechanical identity: E_bus - E_dump == Wj + Wgear + E_cu
    elec_mech_residual = (cum_e_bus - cum_e_dump) - (cum_w_j + cum_w_gear + cum_e_cu)
    assert abs(elec_mech_residual) < 1e-12
    assert max_res < 1e-9

    return {
        "hz": hz,
        "n_steps": n_steps,
        "t_end_s": n_steps * delta,
        "I_wheel_kgm2": I_wheel,
        "w_final_rad_s": w,
        "theta_final_rad": theta,
        "I_final_A": last_i,
        "V_final_V": last_v,
        "E_bus_J": cum_e_bus,
        "E_cu_J": cum_e_cu,
        "Wgear_J": cum_w_gear,
        "Wj_J": cum_w_j,
        "E_dump_J": cum_e_dump,
        "KE_J": ke_final,
        "backward_euler_num_dissipation_J": cum_w_j - ke_final,
        "elec_mech_identity_residual_J": elec_mech_residual,
        "max_implicit_residual_rad_s": max_res,
        "checkpoints": checkpoints,
    }


def compute_sec6_2_4_implicit_rotor_ode() -> dict[str, Any]:
    sku = "M400"
    ratio = 20
    wheel_sku = "W090"
    u = 1.0
    t_end = 0.25
    I_wheel = wheel_axial_inertia(wheel_sku)
    assert abs(I_wheel - 0.00162) < 1e-15

    # High-res continuous RK45 reference
    def rhs(_t: float, y: np.ndarray) -> np.ndarray:
        w = float(y[0])
        tau_j, _, _, p_bus, p_cu, p_gear = _single_motor_torque_and_powers(
            sku, ratio, u, w, 2000.0
        )
        return np.array([tau_j / I_wheel, p_bus, p_cu, p_gear, w], dtype=np.float64)

    sol = solve_ivp(
        rhs,
        (0.0, t_end),
        np.array([0.0, 0.0, 0.0, 0.0, 0.0], dtype=np.float64),
        method="RK45",
        rtol=1e-11,
        atol=1e-13,
        max_step=0.001,
    )
    assert sol.success
    w_rk45 = float(sol.y[0, -1])
    e_bus_rk45 = float(sol.y[1, -1])
    e_cu_rk45 = float(sol.y[2, -1])
    w_gear_rk45 = float(sol.y[3, -1])
    theta_rk45 = float(sol.y[4, -1])
    ke_rk45 = 0.5 * I_wheel * w_rk45 * w_rk45
    _, i_rk45, v_rk45, _, _, _ = _single_motor_torque_and_powers(sku, ratio, u, w_rk45, 2000.0)
    rk45_energy_residual = e_bus_rk45 - (ke_rk45 + w_gear_rk45 + e_cu_rk45)
    assert abs(rk45_energy_residual) < 1e-6

    # Stiffness number at 240 Hz: delta * b_eff / I_wheel >> 2 (explicit Euler diverges!)
    mot = MOTOR_CATALOG[sku]
    b_eff = (ratio ** 2) * mot["Kt"] * mot["Ke"] * GEAR_EFFICIENCY[ratio] / mot["R"]
    stiffness_240 = SUBSTEP_DT * b_eff / I_wheel
    assert stiffness_240 > 2.0

    # Convergence sweep: 60 / 120 / 240 / 480 Hz (stiff regime) + 960 / 1920 / 3840 Hz (asymptotic O(dt))
    freqs = (60, 120, 240, 480, 960, 1920, 3840)
    convergence: dict[str, Any] = {}
    theta_errors: list[float] = []
    w_errors: list[float] = []
    for hz in freqs:
        res = solve_implicit_rotor_backward_euler(sku, ratio, wheel_sku, u, t_end, hz)
        w_err = abs(res["w_final_rad_s"] - w_rk45)
        th_err = abs(res["theta_final_rad"] - theta_rk45)
        ebus_err = abs(res["E_bus_J"] - e_bus_rk45)
        ke_err = abs(res["KE_J"] - ke_rk45)
        w_errors.append(w_err)
        theta_errors.append(th_err)
        convergence[f"{hz}Hz"] = {
            **res,
            "w_abs_err_vs_rk45_rad_s": w_err,
            "theta_abs_err_vs_rk45_rad": th_err,
            "E_bus_abs_err_vs_rk45_J": ebus_err,
            "ke_abs_err_vs_rk45_J": ke_err,
        }

    # Verify unconditional stability across 60/120/240/480 Hz (exact steady-state w(0.25))
    for w_err in w_errors:
        assert w_err < 1e-10, f"Steady-state w error too large: {w_err}"
    # Verify strictly monotonic decrease of cumulative angle error across all 7 frequencies
    for i in range(len(theta_errors) - 1):
        assert theta_errors[i] > theta_errors[i + 1], (
            f"Non-monotonic theta convergence at {freqs[i]}->{freqs[i+1]}Hz: {theta_errors}"
        )
    # Asymptotic O(dt) ratio in resolved regime (1920 -> 3840 Hz)
    asymptotic_ratio = theta_errors[-2] / theta_errors[-1]
    assert 1.5 < asymptotic_ratio < 2.2, f"Unexpected asymptotic ratio: {asymptotic_ratio}"

    return {
        "fixture": {
            "sku": sku,
            "ratio": ratio,
            "wheel_sku": wheel_sku,
            "I_wheel_kgm2": I_wheel,
            "u": u,
            "t_end_s": t_end,
            "explicit_euler_stiffness_240Hz": stiffness_240,
        },
        "rk45_continuous_reference": {
            "w_final_rad_s": w_rk45,
            "theta_final_rad": theta_rk45,
            "I_final_A": i_rk45,
            "V_final_V": v_rk45,
            "E_bus_J": e_bus_rk45,
            "E_cu_J": e_cu_rk45,
            "Wgear_J": w_gear_rk45,
            "KE_J": ke_rk45,
            "energy_balance_residual_J": rk45_energy_residual,
        },
        "implicit_240Hz_reference": convergence["240Hz"],
        "convergence_study": {
            "frequencies_Hz": list(freqs),
            "theta_abs_errors_rad": theta_errors,
            "w_abs_errors_rad_s": w_errors,
            "asymptotic_1920_to_3840_ratio": asymptotic_ratio,
            "by_frequency": {
                k: {kk: vv for kk, vv in v.items() if kk != "checkpoints"}
                for k, v in convergence.items()
            },
        },
    }


# ===========================================================================
# 4. Angvel Clamp (ratio = 1, 3) Analytical Reference
# ===========================================================================
def compute_angvel_clamp_reference() -> dict[str, Any]:
    w_clamp_240 = math.pi / (4.0 * SUBSTEP_DT)       # 188.49555921538757 rad/s
    w_clamp_960 = math.pi / (4.0 * MICRO_SUBSTEP_DT)  # 753.9822368615503 rad/s

    assert abs(w_clamp_240 - 188.49555921538757) < 1e-12
    assert abs(w_clamp_960 - 753.9822368615503) < 1e-12

    cases: dict[str, Any] = {}
    for sku in ("M200", "M400"):
        Ke = MOTOR_CATALOG[sku]["Ke"]
        for ratio in (1, 3):
            w_noload_nom = V_NOMINAL / (Ke * ratio)
            w_noload_lim = V_LIM / (Ke * ratio)
            dtheta_240_unclamped = w_noload_nom * SUBSTEP_DT
            dtheta_960_unclamped = w_noload_nom * MICRO_SUBSTEP_DT

            assert dtheta_960_unclamped < math.pi
            assert dtheta_240_unclamped < math.pi

            # At dt = 1/240s, w_noload > w_clamp_240 -> clamped! Compute exact P_sink
            clamped_240 = w_noload_lim > w_clamp_240
            assert clamped_240
            wm_clamped = ratio * w_clamp_240
            iv = compute_feasible_interval(sku, 1.0, wm_clamped)
            assert iv["feasible"]
            acct_240 = motor_step_accounting(sku, ratio, 1.0, wm_clamped, iv["hi"], SUBSTEP_DT)
            p_sink_240 = acct_240["tau_j_Nm"] * w_clamp_240

            # At dt = 1/960s, w_noload < w_clamp_960 -> unclamped -> P_sink == 0
            clamped_960 = w_noload_nom > w_clamp_960
            assert not clamped_960
            p_sink_960 = 0.0

            for wheel_sku in ("W090", "W140"):
                I_wheel = wheel_axial_inertia(wheel_sku)
                key = f"{sku}_r{ratio}_{wheel_sku}"
                cases[key] = {
                    "sku": sku,
                    "ratio": ratio,
                    "wheel_sku": wheel_sku,
                    "I_wheel_kgm2": I_wheel,
                    "w_noload_nom_rad_s": w_noload_nom,
                    "w_noload_lim_rad_s": w_noload_lim,
                    "dt_240": {
                        "dt_s": SUBSTEP_DT,
                        "w_clamp_rad_s": w_clamp_240,
                        "clamped": clamped_240,
                        "clamped_current_A": acct_240["current_A"],
                        "clamped_tau_j_Nm": acct_240["tau_j_Nm"],
                        "P_sink_W": p_sink_240,
                        "P_bus_W": acct_240["P_bus_W"],
                        "abs_delta_theta_unclamped_rad": dtheta_240_unclamped,
                    },
                    "dt_960": {
                        "dt_s": MICRO_SUBSTEP_DT,
                        "w_clamp_rad_s": w_clamp_960,
                        "clamped": clamped_960,
                        "P_sink_W": p_sink_960,
                        "abs_delta_theta_rad": dtheta_960_unclamped,
                        "safe_below_pi": dtheta_960_unclamped < math.pi,
                    },
                }

    # Check prompt-stated analytical targets
    assert abs(cases["M400_r1_W090"]["w_noload_nom_rad_s"] - 628.272251) < 1e-5
    assert abs(cases["M400_r3_W090"]["w_noload_nom_rad_s"] - 209.424084) < 1e-5
    assert abs(cases["M400_r1_W090"]["dt_960"]["abs_delta_theta_rad"] - 0.65445026) < 1e-5

    return {
        "w_clamp_240Hz_rad_s": w_clamp_240,
        "w_clamp_960Hz_rad_s": w_clamp_960,
        "cases": cases,
    }


# ===========================================================================
# 5. Sec 6.2.5 Passive Brake & Sec 6.3 Spring-Damper ODE Reference
# ===========================================================================
def compute_sec6_2_5_and_6_3_brake_spring() -> dict[str, Any]:
    # --- Passive Brake (Sec 6.2.5) ---
    # M400, ratio=10 (eta=0.87), b=0.5 -> tau_brake_max = 0.5 * 10 * 1.6 * 0.87 = 6.96 N*m
    sku = "M400"
    ratio = 10
    eta = GEAR_EFFICIENCY[ratio]
    b_cmd = 0.5
    tau_brake_max = b_cmd * ratio * MOTOR_CATALOG[sku]["tau_max"] * eta
    I_rotor = 0.05  # kg*m^2 test load

    # Hill-hold vs slip threshold
    tau_hold = 5.0   # < 6.96 -> holds at w=0
    tau_slip = 10.0  # > 6.96 -> slips with net torque 10 - 6.96 = 3.04 N*m
    alpha_hold = 0.0
    alpha_slip = (tau_slip - tau_brake_max) / I_rotor

    # Zero-crossing non-reversal test: w0 = 10 rad/s, tau_ext = 0
    w0 = 10.0
    t_stop_analytic = (I_rotor * w0) / tau_brake_max
    ke_initial = 0.5 * I_rotor * w0 * w0

    w = w0
    w_brake_diss = 0.0
    min_w = w
    stop_substep = -1
    for step in range(1, 61):  # 0.25 s at 240 Hz
        if w > 0.0:
            dw_max = (tau_brake_max / I_rotor) * SUBSTEP_DT
            if w <= dw_max:
                # Exact arrest without reversal
                w_brake_diss += 0.5 * I_rotor * w * w
                w = 0.0
                if stop_substep < 0:
                    stop_substep = step
            else:
                w_new = w - dw_max
                w_brake_diss += 0.5 * I_rotor * (w * w - w_new * w_new)
                w = w_new
        min_w = min(min_w, w)

    assert min_w >= 0.0, f"Brake reversed velocity: {min_w}"
    assert w == 0.0
    assert abs(w_brake_diss - ke_initial) < 1e-12

    # --- Spring-Damper Damped Harmonic Oscillator (Sec 6.3) ---
    k = 1200.0
    c = 30.0
    m = 1.5
    x0 = 0.05  # m (within S1 [-0.06, +0.06])
    v0 = 0.0
    t_end = 0.5

    omega_n = math.sqrt(k / m)
    zeta = c / (2.0 * math.sqrt(k * m))
    omega_d = omega_n * math.sqrt(1.0 - zeta * zeta)
    stiffness_stability = SUBSTEP_DT * omega_n
    damping_stability = (c * SUBSTEP_DT) / m
    assert stiffness_stability <= 0.25
    assert damping_stability <= 0.5
    assert 0.0 < zeta < 1.0

    def spring_analytic(t: float) -> tuple[float, float, float]:
        decay = math.exp(-zeta * omega_n * t)
        s_term = math.sin(omega_d * t)
        c_term = math.cos(omega_d * t)
        ratio_z = zeta / math.sqrt(1.0 - zeta * zeta)
        x = x0 * decay * (c_term + ratio_z * s_term)
        v = -x0 * (omega_n / math.sqrt(1.0 - zeta * zeta)) * decay * s_term
        e_mech = 0.5 * m * v * v + 0.5 * k * x * x
        return x, v, e_mech

    # Cross-check analytical against SciPy RK45
    def spring_rhs(_t: float, y: np.ndarray) -> np.ndarray:
        return np.array([y[1], (-k * y[0] - c * y[1]) / m], dtype=np.float64)

    sol_sp = solve_ivp(
        spring_rhs,
        (0.0, t_end),
        np.array([x0, v0], dtype=np.float64),
        method="RK45",
        rtol=1e-12,
        atol=1e-14,
    )
    x_an_end, v_an_end, e_an_end = spring_analytic(t_end)
    assert abs(float(sol_sp.y[0, -1]) - x_an_end) < 1e-10
    assert abs(float(sol_sp.y[1, -1]) - v_an_end) < 1e-9

    # Sample energy monotonicity across 240Hz grid & compare semi-implicit Euler
    e0 = 0.5 * k * x0 * x0
    prev_e = e0
    sample_times = [0.0, 0.05, 0.1, 0.2, 0.3, 0.5]
    samples = []
    for t_s in np.linspace(0.0, t_end, 121):
        x_t, v_t, e_t = spring_analytic(float(t_s))
        assert e_t <= prev_e + 1e-14
        assert e_t <= e0 + 1e-14
        prev_e = e_t
    for t_s in sample_times:
        x_t, v_t, e_t = spring_analytic(t_s)
        samples.append({"t_s": t_s, "x_m": x_t, "v_mps": v_t, "E_mech_J": e_t})

    # Semi-implicit Euler 240 Hz comparison
    xs, vs = x0, v0
    max_e_euler = e0
    for _ in range(int(round(t_end / SUBSTEP_DT))):
        f_sp = -k * xs - c * vs
        vs = vs + (f_sp / m) * SUBSTEP_DT
        xs = xs + vs * SUBSTEP_DT
        e_cur = 0.5 * m * vs * vs + 0.5 * k * xs * xs
        max_e_euler = max(max_e_euler, e_cur)
    e_euler_end = 0.5 * m * vs * vs + 0.5 * k * xs * xs
    assert max_e_euler <= e0 + 1e-12

    return {
        "passive_brake": {
            "sku": sku,
            "ratio": ratio,
            "eta": eta,
            "brake_cmd": b_cmd,
            "tau_brake_max_Nm": tau_brake_max,
            "I_rotor_kgm2": I_rotor,
            "hill_hold_test": {
                "tau_ext_Nm": tau_hold,
                "holds": tau_hold <= tau_brake_max,
                "alpha_rad_s2": alpha_hold,
            },
            "slip_test": {
                "tau_ext_Nm": tau_slip,
                "slips": tau_slip > tau_brake_max,
                "net_torque_Nm": tau_slip - tau_brake_max,
                "alpha_rad_s2": alpha_slip,
            },
            "zero_crossing_non_reversal": {
                "w0_rad_s": w0,
                "t_stop_analytic_s": t_stop_analytic,
                "stop_substep_240Hz": stop_substep,
                "min_w_rad_s": min_w,
                "final_w_rad_s": w,
                "ke_initial_J": ke_initial,
                "dissipated_J": w_brake_diss,
            },
        },
        "spring_damper": {
            "k_N_per_m": k,
            "c_Ns_per_m": c,
            "m_kg": m,
            "x0_m": x0,
            "v0_mps": v0,
            "omega_n_rad_s": omega_n,
            "zeta": zeta,
            "omega_d_rad_s": omega_d,
            "stability_dt_omega_n": stiffness_stability,
            "stability_c_dt_over_m": damping_stability,
            "E_mech_0_J": e0,
            "E_mech_end_analytic_J": e_an_end,
            "x_end_analytic_m": x_an_end,
            "v_end_analytic_mps": v_an_end,
            "x_end_rk45_m": float(sol_sp.y[0, -1]),
            "x_end_euler240_m": xs,
            "v_end_euler240_mps": vs,
            "E_mech_end_euler240_J": e_euler_end,
            "energy_monotonic_decay_verified": True,
            "samples": samples,
        },
    }


# ===========================================================================
# 6. Sec 3.2: Sensor Kinematics & Quantization
# ===========================================================================
def quat_to_rotmat(q: np.ndarray) -> np.ndarray:
    """Convert quaternion [x, y, z, w] to 3x3 rotation matrix."""
    qn = q / np.linalg.norm(q)
    x, y, z, w = float(qn[0]), float(qn[1]), float(qn[2]), float(qn[3])
    return np.array(
        [
            [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - w * z), 2.0 * (x * z + w * y)],
            [2.0 * (x * y + w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - w * x)],
            [2.0 * (x * z - w * y), 2.0 * (y * z + w * x), 1.0 - 2.0 * (x * x + y * y)],
        ],
        dtype=np.float64,
    )


def round_half_away_from_zero(val: float) -> int:
    if not math.isfinite(val):
        raise ValueError(f"Non-finite sensor value: {val}")
    d = Decimal(str(val))
    if d >= 0:
        return int(d.quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    return -int((-d).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def wrap_angle_neg_pi_to_pi(theta: float) -> float:
    """Wrap angle to [-pi, pi), canonicalizing +pi to -pi."""
    if not math.isfinite(theta):
        raise ValueError(f"Non-finite angle: {theta}")
    two_pi = 2.0 * math.pi
    w = (theta + math.pi) % two_pi - math.pi
    # Canonicalize +pi (or numerical boundary >= pi) to -pi
    if w >= math.pi - 1e-15 or abs(w - math.pi) <= 1e-15:
        w = -math.pi
    if abs(w + math.pi) <= 1e-15:
        w = -math.pi
    return 0.0 if w == 0.0 else w


def quantize_continuous_angle(theta: float) -> dict[str, Any]:
    """
    Sec 3.2: wrap to [-pi, pi), round to 0.001 rad half-away-from-zero,
    clamp integer mrad to [-3141, 3141] (never emits +/-3.142; +/-pi -> -3.141).
    """
    wrapped = wrap_angle_neg_pi_to_pi(theta)
    mrad = round_half_away_from_zero(wrapped * 1000.0)
    mrad = max(-3141, min(3141, mrad))
    return {
        "wrapped_rad": wrapped,
        "mrad": mrad,
        "quantized_rad": mrad / 1000.0,
        "vm_fixed": mrad * 1000,
    }


def quantize_step(val: float, step_inv: int) -> dict[str, Any]:
    """Quantize finite float to 1/step_inv half-away-from-zero and VM fixed-point (S=10^6)."""
    q_int = round_half_away_from_zero(val * step_inv)
    return {
        "quantized": q_int / step_inv,
        "vm_fixed": q_int * (VM_SCALE // step_inv),
    }


def evaluate_sensor_kinematics(
    c: np.ndarray,
    q_body: np.ndarray,
    v_c: np.ndarray,
    omega: np.ndarray,
    p_local: np.ndarray,
    q_local: np.ndarray,
    centerline_x: float = 0.0,
) -> dict[str, Any]:
    """Exact Sec 3.2 rigid-body part sensor kinematics and quantization."""
    R_body = quat_to_rotmat(q_body)
    R_local = quat_to_rotmat(q_local)
    R_part = R_body @ R_local

    p_world = c + R_body @ p_local
    v_world_part = v_c + np.cross(omega, p_world - c)
    v_local = R_part.T @ v_world_part
    w_local = R_part.T @ omega

    world_up = np.array([0.0, 1.0, 0.0], dtype=np.float64)
    body_up = R_part.T @ world_up
    body_up_dot = float(body_up[1])

    local_fwd = np.array([0.0, 0.0, -1.0], dtype=np.float64)
    body_fwd_world = R_part @ local_fwd

    horiz_norm = math.hypot(float(body_fwd_world[0]), float(body_fwd_world[2]))
    if horiz_norm < 1e-4:
        heading_valid = 0
        heading_err_raw = 0.0
    else:
        heading_valid = 1
        heading_err_raw = math.atan2(float(body_fwd_world[0]), -float(body_fwd_world[2]))

    heading_q = quantize_continuous_angle(heading_err_raw) if heading_valid else {
        "wrapped_rad": 0.0,
        "mrad": 0,
        "quantized_rad": 0.0,
        "vm_fixed": 0,
    }
    lat_err_raw = float(p_world[0]) - centerline_x

    return {
        "p_world": p_world.tolist(),
        "bodyLinearVelocity_raw": v_local.tolist(),
        "bodyLinearVelocity_vm": [quantize_step(float(x), 100)["vm_fixed"] for x in v_local],
        "bodyAngularVelocity_raw": w_local.tolist(),
        "bodyAngularVelocity_vm": [quantize_step(float(x), 100)["vm_fixed"] for x in w_local],
        "bodyUpXYZ_raw": body_up.tolist(),
        "bodyUpXYZ_vm": [quantize_step(float(x), 1000)["vm_fixed"] for x in body_up],
        "bodyUpDot_raw": body_up_dot,
        "bodyUpDot_vm": quantize_step(body_up_dot, 1000)["vm_fixed"],
        "bodyForwardXYZ_raw": body_fwd_world.tolist(),
        "bodyForwardXYZ_vm": [quantize_step(float(x), 1000)["vm_fixed"] for x in body_fwd_world],
        "horizNorm": horiz_norm,
        "headingValid": heading_valid,
        "headingError_raw": heading_err_raw,
        "headingError_quantized": heading_q,
        "lateralError_raw": lat_err_raw,
        "lateralError_vm": quantize_step(lat_err_raw, 1000)["vm_fixed"],
    }


def compute_sec3_2_sensors() -> dict[str, Any]:
    # Case 1: General 3D pose with lever arm and angular velocity
    # Yaw 30 deg around Y, pitch 15 deg around X
    def axis_angle_quat(axis: list[float], angle_rad: float) -> np.ndarray:
        a = np.array(axis, dtype=np.float64)
        a = a / np.linalg.norm(a)
        s = math.sin(0.5 * angle_rad)
        c_ = math.cos(0.5 * angle_rad)
        return np.array([a[0] * s, a[1] * s, a[2] * s, c_], dtype=np.float64)

    q_body_gen = axis_angle_quat([0.2, 0.9, -0.3], 0.7)
    q_local_gen = axis_angle_quat([0.0, 1.0, 0.0], 0.25)
    c_gen = np.array([1.2, 0.45, -3.5], dtype=np.float64)
    v_c_gen = np.array([0.8, -0.1, -2.4], dtype=np.float64)
    omega_gen = np.array([0.3, -1.2, 0.5], dtype=np.float64)
    p_local_gen = np.array([0.15, 0.08, -0.22], dtype=np.float64)
    case_general = evaluate_sensor_kinematics(
        c_gen, q_body_gen, v_c_gen, omega_gen, p_local_gen, q_local_gen, centerline_x=0.5
    )
    assert abs(case_general["bodyUpDot_raw"] - case_general["bodyUpXYZ_raw"][1]) < 1e-15
    assert case_general["headingValid"] == 1

    # Case 2: Exact +/-pi heading (rotated 180 deg around Y -> forwardWorld = (0, 0, +1))
    q_180_y = np.array([0.0, 1.0, 0.0, 0.0], dtype=np.float64)
    q_id = np.array([0.0, 0.0, 0.0, 1.0], dtype=np.float64)
    zero3 = np.zeros(3, dtype=np.float64)
    case_pi = evaluate_sensor_kinematics(zero3, q_180_y, zero3, zero3, zero3, q_id, 0.0)
    assert case_pi["headingValid"] == 1
    assert case_pi["headingError_quantized"]["mrad"] == -3141
    assert case_pi["headingError_quantized"]["quantized_rad"] == -3.141
    assert case_pi["headingError_quantized"]["vm_fixed"] == -3_141_000

    # Explicit +/-pi quantization edge checks
    q_pos_pi = quantize_continuous_angle(math.pi)
    q_neg_pi = quantize_continuous_angle(-math.pi)
    q_just_below_pi = quantize_continuous_angle(math.pi - 1e-4)  # 3.14149... -> 3141
    assert q_pos_pi["mrad"] == -3141 and q_neg_pi["mrad"] == -3141
    assert q_just_below_pi["mrad"] == 3141

    # Case 3: Singularity (pitched +90 deg around X -> local (0,0,-1) maps to (0, +1, 0), horizNorm=0)
    q_pitch_90 = axis_angle_quat([1.0, 0.0, 0.0], math.pi / 2.0)
    case_sing_exact = evaluate_sensor_kinematics(zero3, q_pitch_90, zero3, zero3, zero3, q_id, 0.0)
    assert case_sing_exact["horizNorm"] < 1e-4
    assert case_sing_exact["headingValid"] == 0
    assert case_sing_exact["headingError_raw"] == 0.0
    assert case_sing_exact["headingError_quantized"]["vm_fixed"] == 0

    # Case 4: Near singularity (horizNorm = 5e-5 < 1e-4 -> invalid) vs 2e-4 >= 1e-4 (valid)
    q_near_sing_in = axis_angle_quat([1.0, 0.0, 0.0], math.pi / 2.0 - 5e-5)
    case_sing_near_in = evaluate_sensor_kinematics(zero3, q_near_sing_in, zero3, zero3, zero3, q_id, 0.0)
    assert case_sing_near_in["horizNorm"] < 1e-4
    assert case_sing_near_in["headingValid"] == 0

    q_near_sing_out = axis_angle_quat([1.0, 0.0, 0.0], math.pi / 2.0 - 2e-4)
    case_sing_near_out = evaluate_sensor_kinematics(zero3, q_near_sing_out, zero3, zero3, zero3, q_id, 0.0)
    assert case_sing_near_out["horizNorm"] >= 1e-4
    assert case_sing_near_out["headingValid"] == 1

    return {
        "general_3d_pose": {
            "inputs": {
                "c": c_gen.tolist(),
                "q_body": q_body_gen.tolist(),
                "v_c": v_c_gen.tolist(),
                "omega": omega_gen.tolist(),
                "p_local": p_local_gen.tolist(),
                "q_local": q_local_gen.tolist(),
                "centerline_x": 0.5,
            },
            "outputs": case_general,
        },
        "heading_pi_clamp": {
            "pose_180deg_Y": case_pi,
            "quantize_pos_pi": q_pos_pi,
            "quantize_neg_pi": q_neg_pi,
            "quantize_pi_minus_1e4": q_just_below_pi,
        },
        "heading_singularity": {
            "exact_pitch_90deg": case_sing_exact,
            "horizNorm_5e5_invalid": case_sing_near_in,
            "horizNorm_2e4_valid": case_sing_near_out,
        },
    }


# ===========================================================================
# 7. Sec 9.1: FORGE-STATE-1 Binary Layout Reference Packer
# ===========================================================================
def _f64_bytes(v: float) -> bytes:
    if not math.isfinite(v):
        raise ValueError(f"Non-finite f64 in FORGE-STATE-1: {v}")
    nv = 0.0 if v == 0.0 else float(v)
    return struct.pack("<d", nv)


def _sign_canonicalize_quat_only(q: list[float]) -> list[float]:
    """
    Sec 9.1 / state-layout-p1.json: Sign-canonicalize ONLY (first non-zero in w,x,y,z order > 0),
    NO grid quantization, normalize -0.0 -> +0.0.
    """
    x, y, z, w = [0.0 if c == 0.0 else float(c) for c in q]
    for c in (x, y, z, w):
        if not math.isfinite(c):
            raise ValueError(f"Non-finite quat component: {c}")
    flip = False
    for c in (w, x, y, z):
        if c != 0.0:
            if c < 0.0:
                flip = True
            break
    if flip:
        x, y, z, w = -x, -y, -z, -w
    return [0.0 if c == 0.0 else c for c in (x, y, z, w)]


def pack_forge_state_v1(state: dict[str, Any]) -> dict[str, Any]:
    """
    Independent Python binary packer for FORGE-STATE-1 (Spec Sec 9.1 & state-layout-p1.json).
    Returns exact section byte lengths, total byte length, and SHA-256 hex digest.
    """
    buf = bytearray()

    # Header (211 bytes)
    magic = b"FORGE-STATE-1\x00"
    assert len(magic) == 14
    buf.extend(magic)
    for key in ("physicsHash", "rulesetHash", "catalogHash", "engineHash", "courseHash", "simCoreHash"):
        raw = bytes.fromhex(state["hashes"][key])
        assert len(raw) == 32, f"{key} must be 32 bytes"
        buf.extend(raw)
    phase_u8 = int(state["phase"])
    tick_u32 = int(state["tick"])
    buf.extend(struct.pack("<BI", phase_u8, tick_u32))
    assert len(buf) == 211

    section_lengths: dict[str, int] = {}

    def append_section(tag: int, payload: bytes) -> None:
        buf.extend(struct.pack("<HI", tag, len(payload)))
        buf.extend(payload)
        section_lengths[f"tag{tag}_payload_bytes"] = len(payload)

    # Tag 1: bodies (u32 count + count * 105 bytes)
    p1 = bytearray()
    bodies = state["bodies"]
    p1.extend(struct.pack("<I", len(bodies)))
    for b in bodies:
        for v in b["position"]:
            p1.extend(_f64_bytes(v))
        for v in _sign_canonicalize_quat_only(b["rotation"]):
            p1.extend(_f64_bytes(v))
        for v in b["linvel"]:
            p1.extend(_f64_bytes(v))
        for v in b["angvel"]:
            p1.extend(_f64_bytes(v))
        p1.extend(struct.pack("<B", 1 if b["isSleeping"] else 0))
    assert len(p1) == 4 + len(bodies) * 105
    append_section(1, bytes(p1))

    # Tag 2: joints (u32 count + count * 24 bytes)
    p2 = bytearray()
    joints = state["joints"]
    p2.extend(struct.pack("<I", len(joints)))
    for j in joints:
        p2.extend(_f64_bytes(j["positionOrAngle"]))
        p2.extend(_f64_bytes(j["velocity"]))
        p2.extend(_f64_bytes(j["unwrappedAngle"]))
    assert len(p2) == 4 + len(joints) * 24
    append_section(2, bytes(p2))

    # Tag 3: power_and_actuators (f64 rem, f64 cum, u32 count + count * 24 bytes)
    p3 = bytearray()
    pa = state["powerAndActuators"]
    p3.extend(_f64_bytes(pa["batteryRemainingJ"]))
    p3.extend(_f64_bytes(pa["cumulativeEnergyJ"]))
    acts = pa["actuators"]
    p3.extend(struct.pack("<I", len(acts)))
    for a in acts:
        p3.extend(_f64_bytes(a["command"]))
        p3.extend(_f64_bytes(a["actualCurrentA"]))
        p3.extend(_f64_bytes(a["passiveBrake"]))
    assert len(p3) == 20 + len(acts) * 24
    append_section(3, bytes(p3))

    # Tag 4: controller_vm (u32 regCount + i64[], u32 actCount + (i64,i64)[], u32 flags, u32x4 counts)
    p4 = bytearray()
    vm = state["controllerVm"]
    regs = vm["registers"]
    p4.extend(struct.pack("<I", len(regs)))
    for r in regs:
        p4.extend(struct.pack("<q", int(r)))
    outs = vm["actuatorOutputs"]
    p4.extend(struct.pack("<I", len(outs)))
    for o in outs:
        p4.extend(struct.pack("<qq", int(o["drive"]), int(o["brake"])))
    p4.extend(struct.pack("<I", int(vm["lastTickDiagFlags"])))
    dc = vm["cumulativeDiagCounts"]
    p4.extend(
        struct.pack(
            "<IIII",
            int(dc["divZero"]),
            int(dc["modDomain"]),
            int(dc["sqrtDomain"]),
            int(dc["saturated"]),
        )
    )
    assert len(p4) == 4 + len(regs) * 8 + 4 + len(outs) * 16 + 20
    append_section(4, bytes(p4))

    # Tag 5: contacts (u32 count + count * (u8, u8))
    p5 = bytearray()
    contacts = state["contacts"]
    p5.extend(struct.pack("<I", len(contacts)))
    for c_item in contacts:
        p5.extend(
            struct.pack(
                "<BB",
                1 if c_item["latchedContact"] else 0,
                1 if c_item["contactNow"] else 0,
            )
        )
    assert len(p5) == 4 + len(contacts) * 2
    append_section(5, bytes(p5))

    # Tag 6: course_progress_and_rules
    p6 = bytearray()
    rules = state["courseProgressAndRules"]
    p6.extend(_f64_bytes(rules["progressDistanceM"]))
    p6.extend(_f64_bytes(rules["originM"]))
    p6.extend(_f64_bytes(rules["maxProjectionM"]))
    p6.extend(struct.pack("<i", int(rules["confirmedGateIndex"])))
    p6.extend(struct.pack("<B", 1 if rules["pendingGate"] else 0))
    p6.extend(struct.pack("<I", int(rules["outOfBoundsTicks"])))
    p6.extend(struct.pack("<B", 1 if rules["envelopeViolated"] else 0))
    reason_utf8 = rules["terminationReason"].encode("utf-8")
    p6.extend(struct.pack("<I", len(reason_utf8)))
    p6.extend(reason_utf8)
    assert len(p6) == 38 + len(reason_utf8)
    append_section(6, bytes(p6))

    # Tag 7: extension_state (raw bytes)
    ext_bytes = bytes.fromhex(state["extensionStateHex"])
    append_section(7, ext_bytes)

    raw_bytes = bytes(buf)
    digest_hex = hashlib.sha256(raw_bytes).hexdigest()

    return {
        "header_bytes": 211,
        "section_payload_bytes": section_lengths,
        "total_byte_length": len(raw_bytes),
        "sha256_hex": digest_hex,
    }


def compute_sec9_1_forge_state_v1() -> dict[str, Any]:
    """Build canonical synthetic state vector and verify FORGE-STATE-1 binary packing & SHA-256."""
    synthetic_state: dict[str, Any] = {
        "hashes": {
            "physicsHash": "11" * 32,
            "rulesetHash": "22" * 32,
            "catalogHash": "33" * 32,
            "engineHash": "44" * 32,
            "courseHash": "55" * 32,
            "simCoreHash": "66" * 32,
        },
        "phase": 1,  # COMPETITION
        "tick": 120,
        "bodies": [
            {
                "position": [0.125, 0.5, -2.25],
                "rotation": [0.0, 0.0, 0.0, 1.0],
                "linvel": [0.0, -0.0, -1.5],
                "angvel": [0.0, 0.25, 0.0],
                "isSleeping": False,
            },
            {
                "position": [0.375, 0.09, -2.0],
                # Negative w -> must be sign-canonicalized to [0, 0, -0.5, sqrt(0.75)]
                "rotation": [0.0, -0.0, 0.5, -math.sqrt(0.75)],
                "linvel": [0.0, 0.0, -1.5],
                "angvel": [-16.666666666666668, 0.0, 0.0],
                "isSleeping": False,
            },
        ],
        "joints": [
            {
                "positionOrAngle": 1.25,
                "velocity": 16.666666666666668,
                "unwrappedAngle": 13.816370614359172,
            },
        ],
        "powerAndActuators": {
            "batteryRemainingJ": 179_450.25,
            "cumulativeEnergyJ": 549.75,
            "actuators": [
                {
                    "command": 0.75,
                    "actualCurrentA": 12.5,
                    "passiveBrake": 0.0,
                },
            ],
        },
        "controllerVm": {
            "registers": [1_000_000, -500_000, 0, 750_000],
            "actuatorOutputs": [
                {"drive": 750_000, "brake": 0},
            ],
            "lastTickDiagFlags": 8,  # DIAG_SATURATED
            "cumulativeDiagCounts": {
                "divZero": 0,
                "modDomain": 0,
                "sqrtDomain": 0,
                "saturated": 2,
            },
        },
        "contacts": [
            {"latchedContact": False, "contactNow": False},
            {"latchedContact": True, "contactNow": True},
        ],
        "courseProgressAndRules": {
            "progressDistanceM": 2.25,
            "originM": 0.0,
            "maxProjectionM": 2.25,
            "confirmedGateIndex": 1,
            "pendingGate": False,
            "outOfBoundsTicks": 0,
            "envelopeViolated": False,
            "terminationReason": "",
        },
        "extensionStateHex": "cafebabe",
    }

    packed = pack_forge_state_v1(synthetic_state)

    # Verify -0.0 normalization invariance & quaternion sign-flip invariance
    state_equiv = json.loads(json.dumps(synthetic_state))
    state_equiv["bodies"][0]["linvel"] = [0.0, 0.0, -1.5]
    state_equiv["bodies"][1]["rotation"] = [0.0, 0.0, -0.5, math.sqrt(0.75)]
    packed_equiv = pack_forge_state_v1(state_equiv)
    assert packed["sha256_hex"] == packed_equiv["sha256_hex"]
    assert packed["total_byte_length"] == packed_equiv["total_byte_length"]

    # Expected exact total byte length:
    # 211 header + 7*6 section headers (42)
    # + tag1 (4 + 2*105 = 214) + tag2 (4 + 24 = 28) + tag3 (20 + 24 = 44)
    # + tag4 (4 + 32 + 4 + 16 + 20 = 76) + tag5 (4 + 4 = 8)
    # + tag6 (38 + 0 = 38) + tag7 (4) = 665 bytes
    assert packed["total_byte_length"] == 665

    return {
        "layout_version": "FORGE-STATE-1",
        "layout_schema_ref": "docs/p1/state-layout-p1.json",
        "canonical_synthetic_state": synthetic_state,
        "packed": packed,
        "invariance_checks": {
            "neg_zero_and_quat_sign_canonical_identical": True,
        },
    }


# ===========================================================================
# Master Computation & CLI
# ===========================================================================
def build_all_references() -> dict[str, Any]:
    return {
        "oracle": "FORGE ARENA P2 Independent Python Oracle (NumPy + SciPy)",
        "spec_version": "FORGE_ARENA_design_v1.3.md",
        "numpy_version": np.__version__,
        "sec6_2_electrical_model": compute_sec6_2_electrical_model(),
        "sec6_2_2_battery_budget": compute_sec6_2_2_battery_budget(),
        "sec6_2_4_implicit_rotor_ode": compute_sec6_2_4_implicit_rotor_ode(),
        "angvel_clamp_reference": compute_angvel_clamp_reference(),
        "sec6_2_5_and_6_3_brake_spring": compute_sec6_2_5_and_6_3_brake_spring(),
        "sec3_2_sensor_kinematics": compute_sec3_2_sensors(),
        "sec9_1_forge_state_v1": compute_sec9_1_forge_state_v1(),
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="FORGE ARENA P2 Independent Python Reference Oracle"
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="Run all independent oracle computations and internal consistency assertions.",
    )
    parser.add_argument(
        "--emit-json",
        type=str,
        default=None,
        help="Write generated reference values JSON to the specified path.",
    )
    args = parser.parse_args()

    if not args.self_test and not args.emit_json:
        parser.print_help()
        return 1

    refs = build_all_references()

    if args.self_test:
        r_bat = refs["sec6_2_2_battery_budget"]
        r_ode = refs["sec6_2_4_implicit_rotor_ode"]
        r_cl = refs["angvel_clamp_reference"]
        r_bs = refs["sec6_2_5_and_6_3_brake_spring"]
        r_st = refs["sec9_1_forge_state_v1"]["packed"]

        print("[PASS] 1. Sec 6.2.1-6.2.3 Electrical Model: 2 SKUs x 6 regimes x 5 ratios + Pblend=1W passivity")
        print(
            f"[PASS] 2. Sec 6.2.2 Battery Budget: 2kW lam={r_bat['rover_4xM400_u075_stall_2kW']['lambda']:.6f}, "
            f"1kW lam={r_bat['rover_4xM400_u075_stall_1kW']['lambda']:.6f}, "
            f"no-regen-offset=OK, B30 depl={r_bat['depletion_B30']['depletion_tick']}t, "
            f"B50 depl={r_bat['depletion_B50']['depletion_tick']}t"
        )
        print(
            f"[PASS] 3. Sec 6.2.4 Implicit Rotor ODE: RK45 w={r_ode['rk45_continuous_reference']['w_final_rad_s']:.6f} rad/s, "
            f"240Hz w={r_ode['implicit_240Hz_reference']['w_final_rad_s']:.6f} rad/s "
            f"(stiffness@240Hz={r_ode['fixture']['explicit_euler_stiffness_240Hz']:.2f} > 2, "
            f"monotonic theta convergence 60..3840Hz OK)"
        )
        print(
            f"[PASS] 4. Angvel Clamp: w_clamp@240Hz={r_cl['w_clamp_240Hz_rad_s']:.6f} rad/s, "
            f"@960Hz={r_cl['w_clamp_960Hz_rad_s']:.6f} rad/s, "
            f"M400/r1 P_sink@240Hz={r_cl['cases']['M400_r1_W090']['dt_240']['P_sink_W']:.2f}W vs 0W@960Hz"
        )
        print(
            f"[PASS] 5. Sec 6.2.5 Brake & Sec 6.3 Spring: tau_max={r_bs['passive_brake']['tau_brake_max_Nm']:.2f}Nm, "
            f"zero-cross min_w={r_bs['passive_brake']['zero_crossing_non_reversal']['min_w_rad_s']:.1f}, "
            f"spring zeta={r_bs['spring_damper']['zeta']:.6f}, E_end={r_bs['spring_damper']['E_mech_end_analytic_J']:.6f}J"
        )
        print("[PASS] 6. Sec 3.2 Sensor Kinematics & Quantization: +/-pi -> -3.141, horizNorm < 1e-4 singularity=OK")
        print(
            f"[PASS] 7. Sec 9.1 FORGE-STATE-1 Binary Layout: {r_st['total_byte_length']} bytes, "
            f"SHA-256={r_st['sha256_hex']}"
        )

    if args.emit_json:
        out_path = Path(args.emit_json)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(refs, indent=2, sort_keys=False) + "\n", encoding="utf-8")
        print(f"[OK] Wrote P2 Python reference JSON to {out_path} ({out_path.stat().st_size} bytes)")

    return 0


if __name__ == "__main__":
    sys.exit(main())
