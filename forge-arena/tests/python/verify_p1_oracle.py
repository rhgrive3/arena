#!/usr/bin/env python3
"""
FORGE ARENA P1 — Independent QA Python Oracle

Derived strictly from FORGE_ARENA_design_v1.3.md (Sections 3, 4, 5, 7, 8.1, 9, 13, 14)
using only Python standard library (`decimal`, `fractions`, `math`, `hashlib`,
`json`, `unicodedata`, `struct`) with zero code copied from TypeScript.

Usage:
  python3 tests/python/verify_p1_oracle.py --self-test
  python3 tests/python/verify_p1_oracle.py --dump-json docs/p1/python-p1-reference.json
  python3 tests/python/verify_p1_oracle.py --self-test --dump-json docs/p1/python-p1-reference.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import struct
import sys
import unicodedata
from decimal import Decimal, ROUND_HALF_UP, getcontext, localcontext
from fractions import Fraction
from pathlib import Path
from typing import Any

# Set high precision for Decimal trig/pi calculations
getcontext().prec = 60

# ===========================================================================
# Specification Constants (FORGE_ARENA_design_v1.3.md Sections 3, 4, 5, 7, 8.1)
# ===========================================================================
VM_SCALE = 1_000_000
VM_MAX = 1_000_000_000_000  # 10^12
VM_MIN = -1_000_000_000_000  # -10^12
TRIG_TABLE_SIZE = 4096
TRIG_PERIOD = 6_283_185
TRIG_HALF_PERIOD = 3_141_593

DIAG_DIV_ZERO = 1 << 0
DIAG_MOD_DOMAIN = 1 << 1
DIAG_SQRT_DOMAIN = 1 << 2
DIAG_SATURATED = 1 << 3

MATERIALS: dict[str, dict[str, Any]] = {
    "AL6061": {
        "density": Decimal("2700"),
        "pricePerKg": Decimal("8"),
        "contactClass": "metal",
    },
    "STEEL": {
        "density": Decimal("7850"),
        "pricePerKg": Decimal("2"),
        "contactClass": "metal",
    },
    "HDPE": {
        "density": Decimal("950"),
        "pricePerKg": Decimal("30"),
        "contactClass": "polymer",
    },
}

WHEEL_SKUS: dict[str, dict[str, Any]] = {
    "W090": {
        "radius": Decimal("0.09"),
        "width": Decimal("0.055"),
        "mass": Decimal("0.40"),
        "cost": 19,
        "contactClass": "rubber",
    },
    "W140": {
        "radius": Decimal("0.14"),
        "width": Decimal("0.08"),
        "mass": Decimal("0.85"),
        "cost": 32,
        "contactClass": "rubber",
    },
    "W210": {
        "radius": Decimal("0.21"),
        "width": Decimal("0.11"),
        "mass": Decimal("1.80"),
        "cost": 60,
        "contactClass": "rubber",
    },
}

BATTERY_SKUS: dict[str, dict[str, Any]] = {
    "B30": {
        "size": [Decimal("0.10"), Decimal("0.06"), Decimal("0.12")],
        "mass": Decimal("0.45"),
        "cost": 40,
        "energyWh": 30,
        "energyJ": 108_000,
        "voltageV": 24,
        "maxDischargeW": 1000,
    },
    "B50": {
        "size": [Decimal("0.12"), Decimal("0.08"), Decimal("0.16")],
        "mass": Decimal("0.85"),
        "cost": 72,
        "energyWh": 50,
        "energyJ": 180_000,
        "voltageV": 24,
        "maxDischargeW": 2000,
    },
    "B100": {
        "size": [Decimal("0.12"), Decimal("0.08"), Decimal("0.16")],
        "mass": Decimal("0.85"),
        "cost": 60,
        "energyWh": 100,
        "energyJ": 360_000,
        "voltageV": 24,
        "maxDischargeW": 1000,
    },
    "B200": {
        "size": [Decimal("0.16"), Decimal("0.10"), Decimal("0.20")],
        "mass": Decimal("1.60"),
        "cost": 95,
        "energyWh": 200,
        "energyJ": 720_000,
        "voltageV": 24,
        "maxDischargeW": 2000,
    },
}

COMPUTER_SKUS: dict[str, dict[str, Any]] = {
    "C1": {
        "size": [Decimal("0.08"), Decimal("0.03"), Decimal("0.06")],
        "mass": Decimal("0.12"),
        "cost": 15,
        "powerW": 2,
    },
}

MOTOR_SKUS: dict[str, dict[str, Any]] = {
    "M200": {
        "baseSize": [Decimal("0.05"), Decimal("0.05"), Decimal("0.06")],
        "baseMass": Decimal("0.30"),
        "baseCost": 40,
        "ratedPowerW": 200,
        "voltageV": 24,
        "maxTorqueNm": Decimal("0.8"),
        "resistanceOhm": Decimal("0.7"),
        "kt": Decimal("0.0382"),
    },
    "M400": {
        "baseSize": [Decimal("0.07"), Decimal("0.06"), Decimal("0.08")],
        "baseMass": Decimal("0.55"),
        "baseCost": 75,
        "ratedPowerW": 400,
        "voltageV": 24,
        "maxTorqueNm": Decimal("1.6"),
        "resistanceOhm": Decimal("0.35"),
        "kt": Decimal("0.0382"),
    },
}

GEAR_UNITS: dict[int, dict[str, Any]] = {
    1: {"mass": Decimal("0.05"), "cost": 5, "efficiency": Decimal("0.95")},
    3: {"mass": Decimal("0.08"), "cost": 8, "efficiency": Decimal("0.92")},
    5: {"mass": Decimal("0.12"), "cost": 12, "efficiency": Decimal("0.90")},
    10: {"mass": Decimal("0.18"), "cost": 18, "efficiency": Decimal("0.87")},
    20: {"mass": Decimal("0.30"), "cost": 30, "efficiency": Decimal("0.82")},
}

JOINT_FIXED_COST = 2
JOINT_FIXED_MASS = Decimal("0.02")
JOINT_HINGE_COST = 5
JOINT_HINGE_MASS = Decimal("0.06")
JOINT_SLIDER_S1_COST = 20
SENSOR_COST = 2
FIXTURE_SPHERE_RADIUS = Decimal("0.01")

S1_SPEC = {
    "initialSeparation": Decimal("0.30"),
    "strokeMin": Decimal("-0.06"),
    "strokeMax": Decimal("0.06"),
    "barrelLength": Decimal("0.20"),
    "barrelOuterRadius": Decimal("0.025"),
    "barrelInnerRadius": Decimal("0.014"),
    "barrelMass": Decimal("0.24"),
    "rodLength": Decimal("0.19"),
    "rodOuterRadius": Decimal("0.012"),
    "rodInnerRadius": Decimal("0"),
    "rodMass": Decimal("0.24"),
}


# ===========================================================================
# High-Precision Decimal Pi & Sin/Cos (50+ digit accuracy, zero stdlib float)
# ===========================================================================
def compute_pi_decimal(digits: int = 55) -> Decimal:
    """Compute pi via Machin's formula: pi/4 = 4*atan(1/5) - atan(1/239)."""
    old_prec = getcontext().prec
    getcontext().prec = digits + 10

    def arctan_inv(inv_x: int) -> Decimal:
        x2 = inv_x * inv_x
        term = Decimal(1) / Decimal(inv_x)
        total = term
        k = 1
        while True:
            term = -term / Decimal(x2)
            addend = term / Decimal(2 * k + 1)
            if addend == 0:
                break
            total += addend
            k += 1
        return total

    pi_val = Decimal(4) * (Decimal(4) * arctan_inv(5) - arctan_inv(239))
    getcontext().prec = old_prec
    return +pi_val


def decimal_sin(x: Decimal, digits: int = 55) -> Decimal:
    """Taylor series for sin(x) at 50+ decimal digits."""
    old_prec = getcontext().prec
    getcontext().prec = digits + 10
    term = x
    total = x
    x2 = x * x
    k = 1
    while True:
        term = -term * x2 / Decimal((2 * k) * (2 * k + 1))
        if abs(term) < Decimal(10) ** (-(digits + 5)):
            break
        total += term
        k += 1
    getcontext().prec = old_prec
    return +total


def round_half_away_from_zero_decimal(val: Decimal) -> int:
    """Half-away-from-zero rounding from Decimal to integer."""
    if val >= 0:
        return int(val.quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    return -int((-val).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def generate_sin_table() -> list[int]:
    """Generate 4096-point fixed-point sin table at 50-digit Decimal precision."""
    pi_50 = compute_pi_decimal(55)
    two_pi = Decimal(2) * pi_50
    table: list[int] = []
    scale = Decimal(VM_SCALE)
    n = Decimal(TRIG_TABLE_SIZE)
    for i in range(TRIG_TABLE_SIZE):
        # Reduce angle to [-pi/2, pi/2] using exact quadrant symmetry for fast Taylor convergence
        q = i % TRIG_TABLE_SIZE
        if q == 0 or q == 2048:
            table.append(0)
            continue
        if q == 1024:
            table.append(VM_SCALE)
            continue
        if q == 3072:
            table.append(-VM_SCALE)
            continue
        if q < 1024:
            angle = two_pi * Decimal(q) / n
            s = decimal_sin(angle, 55)
        elif q < 2048:
            angle = two_pi * Decimal(2048 - q) / n
            s = decimal_sin(angle, 55)
        elif q < 3072:
            angle = two_pi * Decimal(q - 2048) / n
            s = -decimal_sin(angle, 55)
        else:
            angle = two_pi * Decimal(4096 - q) / n
            s = -decimal_sin(angle, 55)
        table.append(round_half_away_from_zero_decimal(s * scale))
    return table


SIN_TABLE: list[int] = generate_sin_table()
SIN_TABLE_LE_BYTES_SHA256 = hashlib.sha256(
    b"".join(struct.pack("<i", v) for v in SIN_TABLE)
).hexdigest()
SIN_TABLE_JSON_SHA256 = hashlib.sha256(
    json.dumps(SIN_TABLE, separators=(",", ":")).encode("utf-8")
).hexdigest()


# ===========================================================================
# Fixed-Point VM (Section 7) — Pure Exact Integer Arithmetic
# ===========================================================================
def vm_round_div(n: int, d: int) -> int:
    """Section 7: roundDiv(n, d) normalized to d > 0, half-away-from-zero."""
    if d == 0:
        raise ZeroDivisionError("round_div called with d=0")
    if d < 0:
        n = -n
        d = -d
    if n >= 0:
        return (2 * n + d) // (2 * d)
    return -((2 * (-n) + d) // (2 * d))


def vm_saturate(v: int) -> tuple[int, bool]:
    if v > VM_MAX:
        return VM_MAX, True
    if v < VM_MIN:
        return VM_MIN, True
    return v, False


def vm_parse_decimal_token(token: str) -> tuple[int, bool]:
    """
    Parse a JSON decimal literal strictly into fixed-point (S=10^6) with
    half-away-from-zero rounding and saturation.
    Enforces max 64 chars and |exp| <= 100.
    """
    if len(token) > 64:
        raise ValueError(f"Numeric token exceeds 64 chars: {len(token)}")
    m = re.fullmatch(r"(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?", token.strip())
    if not m:
        raise ValueError(f"Invalid numeric token: {token!r}")
    sign_str, int_part, frac_part, exp_str = m.groups()
    exp = int(exp_str) if exp_str is not None else 0
    if abs(exp) > 100:
        raise ValueError(f"Exponent out of range (|exp| > 100): {exp}")
    frac_part = frac_part or ""
    digits = int(int_part + frac_part)
    if sign_str == "-":
        digits = -digits
    net_exp = exp - len(frac_part) + 6  # multiply by 10^6
    if net_exp >= 0:
        val = digits * (10 ** net_exp)
    else:
        val = vm_round_div(digits, 10 ** (-net_exp))
    return vm_saturate(val)


def vm_exact_isqrt_nearest(a: int) -> int:
    """
    Exact nearest integer to sqrt(a * S) for a >= 0, ties rounded UP.
    For N = a * S, r = isqrt(N). sqrt(N) >= r + 1/2 iff 4*N >= (2*r + 1)^2,
    equivalently N - r*r > r.
    """
    if a < 0:
        raise ValueError("negative input to sqrt")
    n = a * VM_SCALE
    r = math.isqrt(n)
    if n - r * r > r:
        return r + 1
    return r


def vm_sin(x: int) -> int:
    """Fixed-point sin using 4096-point table, period 6,283,185, linear interpolation."""
    u = x % TRIG_PERIOD  # Python % with positive modulus is Euclid remainder in [0, PERIOD-1]
    idx_num = u * TRIG_TABLE_SIZE
    k = idx_num // TRIG_PERIOD
    rem = idx_num % TRIG_PERIOD
    v0 = SIN_TABLE[k]
    v1 = SIN_TABLE[(k + 1) % TRIG_TABLE_SIZE]
    return v0 + vm_round_div((v1 - v0) * rem, TRIG_PERIOD)


def vm_cos(x: int) -> int:
    """Fixed-point cos: same 4096-point table shifted by 1/4 period (1024 table entries)."""
    u = x % TRIG_PERIOD
    idx_num = u * TRIG_TABLE_SIZE
    k = idx_num // TRIG_PERIOD
    rem = idx_num % TRIG_PERIOD
    k_cos = (k + TRIG_TABLE_SIZE // 4) % TRIG_TABLE_SIZE
    v0 = SIN_TABLE[k_cos]
    v1 = SIN_TABLE[(k_cos + 1) % TRIG_TABLE_SIZE]
    return v0 + vm_round_div((v1 - v0) * rem, TRIG_PERIOD)


class FixedPointVM:
    """Independent reference implementation of the FORGE ARENA Section 7 VM."""

    def __init__(self, num_registers: int, program: list[dict[str, Any]]) -> None:
        if not (1 <= num_registers <= 128):
            raise ValueError(f"registers out of range: {num_registers}")
        if not (1 <= len(program) <= 1024):
            raise ValueError(f"program length out of range: {len(program)}")
        self.num_registers = num_registers
        self.program = program
        self.registers: list[int] = [0] * num_registers
        self.outputs: dict[str, int] = {}
        self.brakes: dict[str, int] = {}
        self.diag_flags: int = 0
        self.diag_counts: dict[str, int] = {
            "DIV_ZERO": 0,
            "MOD_DOMAIN": 0,
            "SQRT_DOMAIN": 0,
            "SATURATED": 0,
        }

    def _set_reg(self, d: int, val: int) -> None:
        v, sat = vm_saturate(val)
        if sat:
            self.diag_flags |= DIAG_SATURATED
            self.diag_counts["SATURATED"] += 1
        self.registers[d] = v

    def step(
        self,
        tick: int,
        sensors: dict[str, int],
        powered: bool = True,
    ) -> dict[str, Any]:
        """Execute one control tick."""
        self.outputs = {}
        self.brakes = {}
        self.diag_flags = 0

        if not powered:
            return {
                "outputs": dict(self.outputs),
                "brakes": dict(self.brakes),
                "registers": list(self.registers),
                "diagFlags": self.diag_flags,
            }

        for instr in self.program:
            op = instr["op"]
            if op == "const":
                raw_val = instr["value"]
                token = str(raw_val) if not isinstance(raw_val, str) else raw_val
                v, sat = vm_parse_decimal_token(token)
                if sat:
                    self.diag_flags |= DIAG_SATURATED
                    self.diag_counts["SATURATED"] += 1
                self.registers[instr["d"]] = v
            elif op == "sensor":
                self._set_reg(instr["d"], sensors.get(instr["id"], 0))
            elif op == "time":
                self._set_reg(instr["d"], tick * VM_SCALE)
            elif op == "copy":
                self.registers[instr["d"]] = self.registers[instr["a"]]
            elif op == "add":
                self._set_reg(instr["d"], self.registers[instr["a"]] + self.registers[instr["b"]])
            elif op == "sub":
                self._set_reg(instr["d"], self.registers[instr["a"]] - self.registers[instr["b"]])
            elif op == "mul":
                prod = self.registers[instr["a"]] * self.registers[instr["b"]]
                self._set_reg(instr["d"], vm_round_div(prod, VM_SCALE))
            elif op == "div":
                b = self.registers[instr["b"]]
                if b == 0:
                    self.diag_flags |= DIAG_DIV_ZERO
                    self.diag_counts["DIV_ZERO"] += 1
                    self.registers[instr["d"]] = 0
                else:
                    self._set_reg(instr["d"], vm_round_div(self.registers[instr["a"]] * VM_SCALE, b))
            elif op == "min":
                self.registers[instr["d"]] = min(self.registers[instr["a"]], self.registers[instr["b"]])
            elif op == "max":
                self.registers[instr["d"]] = max(self.registers[instr["a"]], self.registers[instr["b"]])
            elif op == "lt":
                self.registers[instr["d"]] = VM_SCALE if self.registers[instr["a"]] < self.registers[instr["b"]] else 0
            elif op == "gt":
                self.registers[instr["d"]] = VM_SCALE if self.registers[instr["a"]] > self.registers[instr["b"]] else 0
            elif op == "abs":
                self._set_reg(instr["d"], abs(self.registers[instr["a"]]))
            elif op == "neg":
                self._set_reg(instr["d"], -self.registers[instr["a"]])
            elif op == "sin":
                self.registers[instr["d"]] = vm_sin(self.registers[instr["a"]])
            elif op == "cos":
                self.registers[instr["d"]] = vm_cos(self.registers[instr["a"]])
            elif op == "sqrt":
                a = self.registers[instr["a"]]
                if a < 0:
                    self.diag_flags |= DIAG_SQRT_DOMAIN
                    self.diag_counts["SQRT_DOMAIN"] += 1
                    self.registers[instr["d"]] = 0
                else:
                    self._set_reg(instr["d"], vm_exact_isqrt_nearest(a))
            elif op == "mod":
                a = self.registers[instr["a"]]
                b = self.registers[instr["b"]]
                if b <= 0:
                    self.diag_flags |= DIAG_MOD_DOMAIN
                    self.diag_counts["MOD_DOMAIN"] += 1
                    self.registers[instr["d"]] = 0
                else:
                    self._set_reg(instr["d"], a % b)
            elif op == "select":
                cond = self.registers[instr["c"]]
                self.registers[instr["d"]] = (
                    self.registers[instr["a"]] if cond != 0 else self.registers[instr["b"]]
                )
            elif op == "output":
                raw = self.registers[instr["a"]]
                clamped = max(-VM_SCALE, min(VM_SCALE, raw))
                self.outputs[instr["id"]] = clamped
            elif op == "brake":
                raw = self.registers[instr["a"]]
                clamped = max(0, min(VM_SCALE, raw))
                self.brakes[instr["id"]] = clamped
            else:
                raise ValueError(f"Unknown opcode: {op}")

        return {
            "outputs": dict(self.outputs),
            "brakes": dict(self.brakes),
            "registers": list(self.registers),
            "diagFlags": self.diag_flags,
        }


# ===========================================================================
# 3D Math, Quaternion Canonicalization, Jacobi Eigendecomposition (Sec 5 & 9)
# ===========================================================================
def clean_zero(x: float) -> float:
    return 0.0 if x == 0.0 else x


def canonicalize_quat(q: list[float]) -> list[float]:
    """
    Section 9 quaternion canonicalization:
    1. Finite check & norm check |norm - 1| <= 1e-5
    2. Normalize
    3. Snap |c| < 1e-12 to 0
    4. Quantize to 1e-12 grid (half-away-from-zero)
    5. Sign canonicalization: first non-zero in (w, x, y, z) order > 0
    6. Normalize -0 -> 0
    """
    x, y, z, w = q
    if not all(math.isfinite(c) for c in (x, y, z, w)):
        raise ValueError("Non-finite quaternion component")
    norm = math.sqrt(x * x + y * y + z * z + w * w)
    if abs(norm - 1.0) > 1e-5:
        raise ValueError(f"Quaternion norm out of tolerance: {norm}")
    nx, ny, nz, nw = x / norm, y / norm, z / norm, w / norm

    def quantize_1e12(v: float) -> float:
        if abs(v) < 1e-12:
            return 0.0
        scaled = Decimal(str(v)) * Decimal("1000000000000")
        q_int = round_half_away_from_zero_decimal(scaled)
        return clean_zero(float(Decimal(q_int) / Decimal("1000000000000")))

    qx = quantize_1e12(nx)
    qy = quantize_1e12(ny)
    qz = quantize_1e12(nz)
    qw = quantize_1e12(nw)

    # First non-zero in (w, x, y, z) order must be positive
    flip = False
    for c in (qw, qx, qy, qz):
        if c != 0.0:
            if c < 0.0:
                flip = True
            break
    if flip:
        qx, qy, qz, qw = -qx, -qy, -qz, -qw

    return [clean_zero(qx), clean_zero(qy), clean_zero(qz), clean_zero(qw)]


def quat_normalize(q: list[float]) -> list[float]:
    x, y, z, w = q
    n = math.sqrt(x * x + y * y + z * z + w * w)
    return [x / n, y / n, z / n, w / n]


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


def mat3_to_quat(m: list[list[float]]) -> list[float]:
    """Shepperd's method for converting a proper rotation matrix to [x, y, z, w]."""
    m00, m01, m02 = m[0]
    m10, m11, m12 = m[1]
    m20, m21, m22 = m[2]
    tr = m00 + m11 + m22
    if tr > 0.0:
        s = math.sqrt(tr + 1.0) * 2.0
        w = 0.25 * s
        x = (m21 - m12) / s
        y = (m02 - m20) / s
        z = (m10 - m01) / s
    elif m00 > m11 and m00 > m22:
        s = math.sqrt(1.0 + m00 - m11 - m22) * 2.0
        w = (m21 - m12) / s
        x = 0.25 * s
        y = (m01 + m10) / s
        z = (m02 + m20) / s
    elif m11 > m22:
        s = math.sqrt(1.0 + m11 - m00 - m22) * 2.0
        w = (m02 - m20) / s
        x = (m01 + m10) / s
        y = 0.25 * s
        z = (m12 + m21) / s
    else:
        s = math.sqrt(1.0 + m22 - m00 - m11) * 2.0
        w = (m10 - m01) / s
        x = (m02 + m20) / s
        y = (m12 + m21) / s
        z = 0.25 * s
    return canonicalize_quat([x, y, z, w])


def mat3_mul(a: list[list[float]], b: list[list[float]]) -> list[list[float]]:
    return [
        [sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3)]
        for i in range(3)
    ]


def mat3_transpose(a: list[list[float]]) -> list[list[float]]:
    return [[a[j][i] for j in range(3)] for i in range(3)]


def mat3_mul_vec3(m: list[list[float]], v: list[float]) -> list[float]:
    return [sum(m[i][j] * v[j] for j in range(3)) for i in range(3)]


def mat3_det(m: list[list[float]]) -> float:
    return (
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
        - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
    )


def mat3_frob_norm(m: list[list[float]]) -> float:
    return math.sqrt(sum(m[i][j] * m[i][j] for i in range(3) for j in range(3)))


def mat3_frob_diff(a: list[list[float]], b: list[list[float]]) -> float:
    return math.sqrt(sum((a[i][j] - b[i][j]) ** 2 for i in range(3) for j in range(3)))


def vec3_dot(a: list[float], b: list[float]) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def vec3_cross(a: list[float], b: list[float]) -> list[float]:
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]


def vec3_norm(v: list[float]) -> float:
    return math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])


def jacobi_eigendecompose_3x3(tensor: list[list[float]]) -> dict[str, Any]:
    """
    Section 5 symmetric 3x3 Jacobi eigendecomposition:
    - Fixed sweep order (0,1), (0,2), (1,2), max 32 sweeps
    - Ascending eigenvalues
    - Max-abs component positive (tie-break X, Y, Z)
    - Degenerate cluster (rel diff <= 1e-12): Gram-Schmidt projection of X, Y, Z
    - det(Q) = +1
    - Verify relFrob <= 1e-10, positive definite, triangle inequality
    """
    a = [[0.5 * (tensor[i][j] + tensor[j][i]) for j in range(3)] for i in range(3)]
    v = [[1.0 if i == j else 0.0 for j in range(3)] for i in range(3)]
    pairs = ((0, 1), (0, 2), (1, 2))
    sweeps = 0

    for sweep in range(1, 33):
        off = math.sqrt(a[0][1] ** 2 + a[0][2] ** 2 + a[1][2] ** 2)
        scale = mat3_frob_norm(a)
        if off <= 1e-15 * max(scale, 1.0):
            break
        sweeps = sweep
        for p, q in pairs:
            apq = a[p][q]
            if abs(apq) <= 1e-16 * max(scale, 1.0):
                continue
            app = a[p][p]
            aqq = a[q][q]
            tau = (aqq - app) / (2.0 * apq)
            t = (1.0 / (tau + math.sqrt(1.0 + tau * tau))) if tau >= 0 else (-1.0 / (-tau + math.sqrt(1.0 + tau * tau)))
            c = 1.0 / math.sqrt(1.0 + t * t)
            s = t * c
            a[p][p] = app - t * apq
            a[q][q] = aqq + t * apq
            a[p][q] = 0.0
            a[q][p] = 0.0
            r = 3 - p - q
            arp = a[r][p]
            arq = a[r][q]
            a[r][p] = a[p][r] = c * arp - s * arq
            a[r][q] = a[q][r] = s * arp + c * arq
            for i in range(3):
                vip = v[i][p]
                viq = v[i][q]
                v[i][p] = c * vip - s * viq
                v[i][q] = s * vip + c * viq

    eigs = [a[0][0], a[1][1], a[2][2]]
    cols = [[v[i][j] for i in range(3)] for j in range(3)]
    order = sorted(range(3), key=lambda idx: eigs[idx])
    eigs = [eigs[idx] for idx in order]
    cols = [cols[idx] for idx in order]

    # Check positive-definiteness & triangle inequality
    if any(lam <= 0.0 or not math.isfinite(lam) for lam in eigs):
        raise ValueError(f"Inertia tensor not positive definite: {eigs}")
    if eigs[0] + eigs[1] < eigs[2] * (1.0 - 1e-9):
        raise ValueError(f"Inertia tensor violates triangle inequality: {eigs}")

    def canonicalize_col_sign(col: list[float]) -> list[float]:
        max_abs = max(abs(col[0]), abs(col[1]), abs(col[2]))
        for c in col:
            if abs(abs(c) - max_abs) <= 1e-15 * max_abs:
                if c < 0.0:
                    return [-col[0], -col[1], -col[2]]
                return list(col)
        return list(col)

    def build_basis(use_cluster_gs: bool) -> list[list[float]]:
        new_cols = [list(c) for c in cols]
        if use_cluster_gs:
            # Group degenerate clusters (rel diff <= 1e-12)
            clusters: list[list[int]] = [[0]]
            for idx in (1, 2):
                prev = clusters[-1][0]
                if abs(eigs[idx] - eigs[prev]) <= 1e-12 * max(abs(eigs[idx]), abs(eigs[prev]), 1e-30):
                    clusters[-1].append(idx)
                else:
                    clusters.append([idx])

            std_axes = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
            for cl in clusters:
                if len(cl) == 3:
                    new_cols[0], new_cols[1], new_cols[2] = std_axes[0], std_axes[1], std_axes[2]
                elif len(cl) == 2:
                    u0, u1 = cols[cl[0]], cols[cl[1]]
                    picked: list[list[float]] = []
                    for axis in std_axes:
                        # Project axis onto span(u0, u1)
                        c0 = vec3_dot(axis, u0)
                        c1 = vec3_dot(axis, u1)
                        proj = [c0 * u0[k] + c1 * u1[k] for k in range(3)]
                        for pvec in picked:
                            d = vec3_dot(proj, pvec)
                            proj = [proj[k] - d * pvec[k] for k in range(3)]
                        n = vec3_norm(proj)
                        if n > 1e-9:
                            picked.append([proj[k] / n for k in range(3)])
                            if len(picked) == 2:
                                break
                    if len(picked) == 2:
                        new_cols[cl[0]] = picked[0]
                        new_cols[cl[1]] = picked[1]

        new_cols = [canonicalize_col_sign(c) for c in new_cols]
        q_mat = [[new_cols[j][i] for j in range(3)] for i in range(3)]
        if mat3_det(q_mat) < 0.0:
            new_cols[2] = [-new_cols[2][k] for k in range(3)]
            q_mat = [[new_cols[j][i] for j in range(3)] for i in range(3)]
        return q_mat

    def evaluate_q(q_mat: list[list[float]]) -> float:
        diag = [[eigs[i] if i == j else 0.0 for j in range(3)] for i in range(3)]
        recon = mat3_mul(mat3_mul(q_mat, diag), mat3_transpose(q_mat))
        return mat3_frob_diff(recon, tensor) / mat3_frob_norm(tensor)

    q_mat = build_basis(True)
    rel_frob = evaluate_q(q_mat)
    if rel_frob > 1e-10:
        q_mat = build_basis(False)
        rel_frob = evaluate_q(q_mat)
        if rel_frob > 1e-10:
            raise ValueError(f"Jacobi reconstruction error too large: {rel_frob}")

    q_quat = mat3_to_quat(q_mat)
    return {
        "principalInertia": eigs,
        "principalAxesQuat": q_quat,
        "frobeniusRelError": rel_frob,
        "sweeps": sweeps,
    }


# ===========================================================================
# Local Inertia Formulas (Section 5 #5)
# ===========================================================================
def box_inertia(mass: float, sx: float, sy: float, sz: float) -> list[list[float]]:
    return [
        [mass / 12.0 * (sy * sy + sz * sz), 0.0, 0.0],
        [0.0, mass / 12.0 * (sx * sx + sz * sz), 0.0],
        [0.0, 0.0, mass / 12.0 * (sx * sx + sy * sy)],
    ]


def cylinder_x_inertia(mass: float, length: float, ro: float, ri: float = 0.0) -> list[list[float]]:
    ix = 0.5 * mass * (ro * ro + ri * ri)
    iyz = (mass / 12.0) * (3.0 * (ro * ro + ri * ri) + length * length)
    return [
        [ix, 0.0, 0.0],
        [0.0, iyz, 0.0],
        [0.0, 0.0, iyz],
    ]


def sphere_inertia(mass: float, r: float) -> list[list[float]]:
    ival = 0.4 * mass * r * r
    return [
        [ival, 0.0, 0.0],
        [0.0, ival, 0.0],
        [0.0, 0.0, ival],
    ]


# ===========================================================================
# RFC 8785 JCS + Domain Normalization + SHA-256 (Section 9)
# ===========================================================================
def jcs_format_number(val: int | float) -> str:
    """RFC 8785 §3.2.2.3 / ES2015 Number serialization."""
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, int):
        return str(val)
    if not math.isfinite(val):
        raise ValueError(f"Non-finite number in JCS: {val}")
    if val == 0.0:
        return "0"
    if val < 0:
        return "-" + jcs_format_number(-val)

    # Check if exact integer representable without exponent in ES2015 (abs < 1e21)
    if val == math.trunc(val) and val < 1e21:
        return str(int(val))

    # Shortest round-trip decimal representation via Python's repr(float)
    s = repr(val)
    if "e" in s or "E" in s:
        mant_str, exp_str = s.lower().split("e")
        exp = int(exp_str)
    else:
        mant_str = s
        exp = 0

    if "." in mant_str:
        ip, fp = mant_str.split(".")
        digits = (ip + fp).lstrip("0")
        # value = int(digits) * 10^(exp - len(fp))
        n_exp = exp - len(fp) + len(digits) - 1
    else:
        digits = mant_str.lstrip("0")
        n_exp = exp + len(digits) - 1

    digits = digits.rstrip("0")
    k = len(digits)
    n = n_exp + 1  # ES2015 notation: value = 0.<digits> * 10^n

    if k <= n <= 21:
        return digits + "0" * (n - k)
    if 0 < n <= 21:
        return digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return "0." + "0" * (-n) + digits
    if k == 1:
        sign = "+" if (n - 1) >= 0 else "-"
        return f"{digits}e{sign}{abs(n - 1)}"
    sign = "+" if (n - 1) >= 0 else "-"
    return f"{digits[0]}.{digits[1:]}e{sign}{abs(n - 1)}"


def jcs_escape_string(s: str) -> str:
    """RFC 8785 §3.2.2.2 string escaping."""
    out = ['"']
    for ch in s:
        cp = ord(ch)
        if ch == '"':
            out.append('\\"')
        elif ch == "\\":
            out.append("\\\\")
        elif ch == "\b":
            out.append("\\b")
        elif ch == "\f":
            out.append("\\f")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif cp < 0x20:
            out.append(f"\\u{cp:04x}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def jcs_canonicalize(obj: Any) -> str:
    """RFC 8785 JSON Canonicalization Scheme serializer."""
    if obj is None:
        return "null"
    if isinstance(obj, bool):
        return "true" if obj else "false"
    if isinstance(obj, (int, float)):
        return jcs_format_number(obj)
    if isinstance(obj, str):
        return jcs_escape_string(obj)
    if isinstance(obj, list):
        return "[" + ",".join(jcs_canonicalize(item) for item in obj) + "]"
    if isinstance(obj, dict):
        # RFC 8785 §3.2.3: sort property names by UTF-16 code units
        sorted_keys = sorted(obj.keys(), key=lambda k: k.encode("utf-16-be"))
        parts = [f"{jcs_escape_string(k)}:{jcs_canonicalize(obj[k])}" for k in sorted_keys]
        return "{" + ",".join(parts) + "}"
    raise TypeError(f"Unsupported type for JCS: {type(obj)}")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def normalize_float_list(vals: list[float]) -> list[float]:
    return [clean_zero(float(v)) for v in vals]


def domain_normalize_machine(machine: dict[str, Any], include_name: bool = True) -> dict[str, Any]:
    """Domain normalization per Section 3.1 & Section 9 prior to JCS."""
    parts = []
    for p in sorted(machine["parts"], key=lambda x: x["id"]):
        np = dict(p)
        np["pose"] = {
            "p": normalize_float_list(p["pose"]["p"]),
            "q": canonicalize_quat(p["pose"]["q"]),
        }
        if "size" in np:
            np["size"] = normalize_float_list(np["size"])
        if "length" in np:
            np["length"] = clean_zero(float(np["length"]))
        if "outerRadius" in np:
            np["outerRadius"] = clean_zero(float(np["outerRadius"]))
        if "wall" in np:
            np["wall"] = clean_zero(float(np["wall"]))
        parts.append(np)

    joints = []
    for j in sorted(machine["joints"], key=lambda x: x["id"]):
        nj = dict(j)
        nj["anchorA"] = normalize_float_list(j["anchorA"])
        nj["anchorB"] = normalize_float_list(j["anchorB"])
        if "axisA" in nj:
            nj["axisA"] = normalize_float_list(j["axisA"])
        if "axisB" in nj:
            nj["axisB"] = normalize_float_list(j["axisB"])
        if "limit" in nj and nj["limit"] is not None:
            nj["limit"] = normalize_float_list(nj["limit"])
        if "spring" in nj and nj["spring"] is not None:
            nj["spring"] = {
                "k": clean_zero(float(nj["spring"]["k"])),
                "c": clean_zero(float(nj["spring"]["c"])),
                "rest": clean_zero(float(nj["spring"]["rest"])),
            }
        joints.append(nj)

    actuators = [dict(a) for a in sorted(machine["actuators"], key=lambda x: x["id"])]
    sensors = [dict(s) for s in sorted(machine["sensors"], key=lambda x: x["id"])]

    program = []
    for instr in machine["controller"]["program"]:
        ni = dict(instr)
        if ni["op"] == "const":
            with localcontext() as ctx:
                ctx.prec = 180
                q = int((Decimal(str(ni["value"])) * Decimal(VM_SCALE)).to_integral_value(rounding=ROUND_HALF_UP))
            ni["value"] = (1000001 if q > VM_MAX else -1000001 if q < VM_MIN else q / VM_SCALE)
        program.append(ni)

    out: dict[str, Any] = {
        "schemaVersion": machine["schemaVersion"],
        "catalogVersion": machine["catalogVersion"],
        "root": machine["root"],
        "parts": parts,
        "joints": joints,
        "actuators": actuators,
        "sensors": sensors,
        "controller": {
            "registers": int(machine["controller"]["registers"]),
            "program": program,
        },
    }
    if include_name:
        out["name"] = unicodedata.normalize("NFC", machine["name"])
    return out


# ===========================================================================
# Machine Part Geometry, Mass, Cost, Fixed-Merge Assembly Oracle (Sec 4 & 5)
# ===========================================================================
def evaluate_part(part: dict[str, Any]) -> dict[str, Any]:
    """Compute exact volume, mass, cost, dimensions, and local inertia for a part."""
    kind = part["kind"]
    if kind == "box":
        sx, sy, sz = (Decimal(str(v)) for v in part["size"])
        mat = MATERIALS[part["material"]]
        vol = sx * sy * sz
        mass = vol * mat["density"]
        cost = math.ceil(mass * mat["pricePerKg"])
        inertia = box_inertia(float(mass), float(sx), float(sy), float(sz))
        return {
            "id": part["id"],
            "kind": kind,
            "volumeM3": float(vol),
            "massKg": float(mass),
            "costCr": int(cost),
            "shape": {"kind": "box", "size": [float(sx), float(sy), float(sz)]},
            "localInertia": inertia,
        }
    if kind == "ballast":
        sx, sy, sz = (Decimal(str(v)) for v in part["size"])
        mat = MATERIALS["STEEL"]
        vol = sx * sy * sz
        mass = vol * mat["density"]
        cost = math.ceil(mass * mat["pricePerKg"])
        inertia = box_inertia(float(mass), float(sx), float(sy), float(sz))
        return {
            "id": part["id"],
            "kind": kind,
            "volumeM3": float(vol),
            "massKg": float(mass),
            "costCr": int(cost),
            "shape": {"kind": "box", "size": [float(sx), float(sy), float(sz)]},
            "localInertia": inertia,
        }
    if kind == "tube":
        length = Decimal(str(part["length"]))
        ro = Decimal(str(part["outerRadius"]))
        wall = Decimal(str(part["wall"]))
        ri = ro - wall
        mat = MATERIALS[part["material"]]
        pi_d = compute_pi_decimal(30)
        vol = pi_d * (ro * ro - ri * ri) * length
        mass = vol * mat["density"]
        cost = math.ceil(mass * mat["pricePerKg"])
        inertia = cylinder_x_inertia(float(mass), float(length), float(ro), float(ri))
        return {
            "id": part["id"],
            "kind": kind,
            "volumeM3": float(vol),
            "massKg": float(mass),
            "costCr": int(cost),
            "shape": {"kind": "cylinderX", "length": float(length), "radius": float(ro)},
            "localInertia": inertia,
        }
    if kind == "wheel":
        sku = WHEEL_SKUS[part["sku"]]
        r = sku["radius"]
        w = sku["width"]
        mass = sku["mass"]
        pi_d = compute_pi_decimal(30)
        vol = pi_d * r * r * w
        inertia = cylinder_x_inertia(float(mass), float(w), float(r), 0.0)
        return {
            "id": part["id"],
            "kind": kind,
            "sku": part["sku"],
            "volumeM3": float(vol),
            "massKg": float(mass),
            "costCr": int(sku["cost"]),
            "shape": {"kind": "cylinderX", "length": float(w), "radius": float(r)},
            "localInertia": inertia,
        }
    if kind == "battery":
        sku = BATTERY_SKUS[part["sku"]]
        sx, sy, sz = sku["size"]
        vol = sx * sy * sz
        mass = sku["mass"]
        inertia = box_inertia(float(mass), float(sx), float(sy), float(sz))
        return {
            "id": part["id"],
            "kind": kind,
            "sku": part["sku"],
            "volumeM3": float(vol),
            "massKg": float(mass),
            "costCr": int(sku["cost"]),
            "shape": {"kind": "box", "size": [float(sx), float(sy), float(sz)]},
            "localInertia": inertia,
        }
    if kind == "computer":
        sku = COMPUTER_SKUS[part["sku"]]
        sx, sy, sz = sku["size"]
        vol = sx * sy * sz
        mass = sku["mass"]
        inertia = box_inertia(float(mass), float(sx), float(sy), float(sz))
        return {
            "id": part["id"],
            "kind": kind,
            "sku": part["sku"],
            "volumeM3": float(vol),
            "massKg": float(mass),
            "costCr": int(sku["cost"]),
            "shape": {"kind": "box", "size": [float(sx), float(sy), float(sz)]},
            "localInertia": inertia,
        }
    if kind == "motor":
        sku = MOTOR_SKUS[part["sku"]]
        ratio = int(part["ratio"])
        gear = GEAR_UNITS[ratio]
        bx, by, bz = sku["baseSize"]
        sx = bx + Decimal("0.02") + Decimal("0.001") * Decimal(ratio)
        sy = by
        sz = bz
        vol = sx * sy * sz
        mass = sku["baseMass"] + gear["mass"]
        cost = int(sku["baseCost"]) + int(gear["cost"])
        inertia = box_inertia(float(mass), float(sx), float(sy), float(sz))
        return {
            "id": part["id"],
            "kind": kind,
            "sku": part["sku"],
            "ratio": ratio,
            "volumeM3": float(vol),
            "massKg": float(mass),
            "costCr": cost,
            "shape": {"kind": "box", "size": [float(sx), float(sy), float(sz)]},
            "localInertia": inertia,
        }
    raise ValueError(f"Unknown part kind: {kind}")


def compute_shape_aabb_world(
    shape: dict[str, Any], pos: list[float], quat: list[float]
) -> tuple[list[float], list[float]]:
    """Compute exact world-space AABB for an oriented box or cylinderX."""
    r_mat = quat_to_mat3(quat)
    if shape["kind"] == "box":
        hx, hy, hz = [s / 2.0 for s in shape["size"]]
        ext = [
            abs(r_mat[i][0]) * hx + abs(r_mat[i][1]) * hy + abs(r_mat[i][2]) * hz
            for i in range(3)
        ]
    elif shape["kind"] == "cylinderX":
        hl = shape["length"] / 2.0
        rad = shape["radius"]
        # Cylinder axis is local +X -> world direction u = col 0 of R
        u = [r_mat[0][0], r_mat[1][0], r_mat[2][0]]
        ext = [
            abs(u[i]) * hl + rad * math.sqrt(max(0.0, 1.0 - u[i] * u[i]))
            for i in range(3)
        ]
    else:
        raise ValueError(f"Unknown shape: {shape}")
    return [pos[i] - ext[i] for i in range(3)], [pos[i] + ext[i] for i in range(3)]


def analyze_machine(machine: dict[str, Any], raw_bytes: bytes | None = None) -> dict[str, Any]:
    """Full independent static + fixed-merge + hash analysis of a machine.json."""
    part_map: dict[str, dict[str, Any]] = {p["id"]: p for p in machine["parts"]}
    part_evals: dict[str, dict[str, Any]] = {p["id"]: evaluate_part(p) for p in machine["parts"]}

    # Union-Find for fixed joints
    parent: dict[str, str] = {pid: pid for pid in part_map}

    def find(x: str) -> str:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a: str, b: str) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            # Deterministic root: keep machine root if present, else lexicographically smaller ID
            if rb == machine["root"] or (ra != machine["root"] and rb < ra):
                ra, rb = rb, ra
            parent[rb] = ra

    for j in machine["joints"]:
        if j["kind"] == "fixed":
            union(j["a"], j["b"])

    # Group parts into merged bodies
    groups: dict[str, list[str]] = {}
    for pid in sorted(part_map.keys()):
        r = find(pid)
        groups.setdefault(r, []).append(pid)

    # Track mass items per merged body in world coordinates: (mass, pos_world, rot_world_mat3, local_inertia)
    body_mass_items: dict[str, list[tuple[float, list[float], list[list[float]], list[list[float]]]]] = {
        r: [] for r in groups
    }

    aabb_min = [math.inf, math.inf, math.inf]
    aabb_max = [-math.inf, -math.inf, -math.inf]

    def expand_aabb(bmin: list[float], bmax: list[float]) -> None:
        for i in range(3):
            aabb_min[i] = min(aabb_min[i], bmin[i])
            aabb_max[i] = max(aabb_max[i], bmax[i])

    total_mass = Decimal("0")
    total_cost = 0

    for pid in sorted(part_map.keys()):
        p = part_map[pid]
        ev = part_evals[pid]
        r = find(pid)
        pos = [float(v) for v in p["pose"]["p"]]
        quat = canonicalize_quat([float(v) for v in p["pose"]["q"]])
        rmat = quat_to_mat3(quat)
        body_mass_items[r].append((ev["massKg"], pos, rmat, ev["localInertia"]))
        bmin, bmax = compute_shape_aabb_world(ev["shape"], pos, quat)
        expand_aabb(bmin, bmax)
        total_mass += Decimal(str(ev["massKg"]))
        total_cost += ev["costCr"]

    ident = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    r_sph = float(FIXTURE_SPHERE_RADIUS)

    for j in machine["joints"]:
        pa = part_map[j["a"]]
        pb = part_map[j["b"]]
        ra_mat = quat_to_mat3(canonicalize_quat([float(v) for v in pa["pose"]["q"]]))
        rb_mat = quat_to_mat3(canonicalize_quat([float(v) for v in pb["pose"]["q"]]))
        anc_a_w = [
            float(pa["pose"]["p"][i]) + sum(ra_mat[i][k] * float(j["anchorA"][k]) for k in range(3))
            for i in range(3)
        ]
        anc_b_w = [
            float(pb["pose"]["p"][i]) + sum(rb_mat[i][k] * float(j["anchorB"][k]) for k in range(3))
            for i in range(3)
        ]
        ga = find(j["a"])
        gb = find(j["b"])

        if j["kind"] == "fixed":
            total_mass += JOINT_FIXED_MASS
            total_cost += JOINT_FIXED_COST
            half_m = float(JOINT_FIXED_MASS / Decimal("2"))
            body_mass_items[ga].append((half_m, anc_a_w, ident, sphere_inertia(half_m, r_sph)))
            body_mass_items[gb].append((half_m, anc_b_w, ident, sphere_inertia(half_m, r_sph)))
        elif j["kind"] == "hinge":
            total_mass += JOINT_HINGE_MASS
            total_cost += JOINT_HINGE_COST
            half_m = float(JOINT_HINGE_MASS / Decimal("2"))
            body_mass_items[ga].append((half_m, anc_a_w, ident, sphere_inertia(half_m, r_sph)))
            body_mass_items[gb].append((half_m, anc_b_w, ident, sphere_inertia(half_m, r_sph)))
        elif j["kind"] == "slider":
            total_cost += JOINT_SLIDER_S1_COST
            # S1 barrel on a-side (0.24 kg) and rod on b-side (0.24 kg)
            bm = S1_SPEC["barrelMass"]
            rm = S1_SPEC["rodMass"]
            total_mass += bm + rm
            axis_a_w = mat3_mul_vec3(ra_mat, [float(v) for v in j["axisA"]])
            n_len = vec3_norm(axis_a_w)
            n_dir = [axis_a_w[i] / n_len for i in range(3)]
            # Construct rotation matrix whose +X column is n_dir
            up = [0.0, 1.0, 0.0] if abs(n_dir[1]) < 0.9 else [0.0, 0.0, 1.0]
            y_dir = vec3_cross(up, n_dir)
            yn = vec3_norm(y_dir)
            y_dir = [y_dir[i] / yn for i in range(3)]
            z_dir = vec3_cross(n_dir, y_dir)
            s1_rmat = [
                [n_dir[0], y_dir[0], z_dir[0]],
                [n_dir[1], y_dir[1], z_dir[1]],
                [n_dir[2], y_dir[2], z_dir[2]],
            ]
            s1_quat = mat3_to_quat(s1_rmat)
            # Barrel extends from anc_a_w along +n_dir by barrelLength (0.20 m)
            bl = float(S1_SPEC["barrelLength"])
            barrel_center = [anc_a_w[i] + 0.5 * bl * n_dir[i] for i in range(3)]
            barrel_i = cylinder_x_inertia(
                float(bm), bl, float(S1_SPEC["barrelOuterRadius"]), float(S1_SPEC["barrelInnerRadius"])
            )
            body_mass_items[ga].append((float(bm), barrel_center, s1_rmat, barrel_i))
            bmin, bmax = compute_shape_aabb_world(
                {"kind": "cylinderX", "length": bl, "radius": float(S1_SPEC["barrelOuterRadius"])},
                barrel_center,
                s1_quat,
            )
            expand_aabb(bmin, bmax)

            # Rod extends from anc_b_w along -n_dir by rodLength (0.19 m)
            rl = float(S1_SPEC["rodLength"])
            rod_center = [anc_b_w[i] - 0.5 * rl * n_dir[i] for i in range(3)]
            rod_i = cylinder_x_inertia(float(rm), rl, float(S1_SPEC["rodOuterRadius"]), 0.0)
            body_mass_items[gb].append((float(rm), rod_center, s1_rmat, rod_i))
            rmin, rmax = compute_shape_aabb_world(
                {"kind": "cylinderX", "length": rl, "radius": float(S1_SPEC["rodOuterRadius"])},
                rod_center,
                s1_quat,
            )
            expand_aabb(rmin, rmax)

            if j.get("spring") is not None:
                k_val = Decimal(str(j["spring"]["k"]))
                c_val = Decimal(str(j["spring"]["c"]))
                sp_mass = Decimal("0.05") + Decimal("0.00002") * k_val + Decimal("0.0001") * c_val
                sp_cost = 5 + math.ceil(Decimal("0.002") * k_val + Decimal("0.02") * c_val)
                total_mass += sp_mass
                total_cost += sp_cost
                half_sp = float(sp_mass / Decimal("2"))
                body_mass_items[ga].append((half_sp, anc_a_w, ident, sphere_inertia(half_sp, r_sph)))
                body_mass_items[gb].append((half_sp, anc_b_w, ident, sphere_inertia(half_sp, r_sph)))

    total_cost += len(machine["sensors"]) * SENSOR_COST

    # Compose mass, COM, inertia tensor, eigendecomposition for each merged rigid body
    bodies_summary: dict[str, dict[str, Any]] = {}
    for body_id in sorted(groups.keys()):
        items = body_mass_items[body_id]
        m_tot = sum(it[0] for it in items)
        com = [sum(it[0] * it[1][k] for it in items) / m_tot for k in range(3)]
        inertia_world = [[0.0, 0.0, 0.0] for _ in range(3)]
        for m_i, p_i, r_i, i_loc in items:
            i_rot = mat3_mul(mat3_mul(r_i, i_loc), mat3_transpose(r_i))
            d = [p_i[k] - com[k] for k in range(3)]
            d2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2]
            for r_idx in range(3):
                for c_idx in range(3):
                    parallel = m_i * ((d2 if r_idx == c_idx else 0.0) - d[r_idx] * d[c_idx])
                    inertia_world[r_idx][c_idx] += i_rot[r_idx][c_idx] + parallel

        eig = jacobi_eigendecompose_3x3(inertia_world)
        bodies_summary[body_id] = {
            "bodyId": body_id,
            "partIds": sorted(groups[body_id]),
            "massKg": m_tot,
            "comWorld": [clean_zero(v) for v in com],
            "inertiaTensorWorld": [[clean_zero(v) for v in row] for row in inertia_world],
            "principalInertia": eig["principalInertia"],
            "principalAxesQuat": eig["principalAxesQuat"],
            "frobeniusRelError": eig["frobeniusRelError"],
        }

    # Hashes (Section 9)
    hash_machine = machine
    if raw_bytes is not None:
        # Keep exact source decimals for controller constants; geometry remains float64.
        exact = json.loads(raw_bytes.decode("utf-8"), parse_float=Decimal)
        hash_machine = {**machine, "controller": exact["controller"]}
    norm_machine = domain_normalize_machine(hash_machine, include_name=True)
    norm_physics = domain_normalize_machine(hash_machine, include_name=False)
    jcs_machine = jcs_canonicalize(norm_machine)
    jcs_physics = jcs_canonicalize(norm_physics)
    hashes = {
        "rawMachineHash": sha256_hex(raw_bytes) if raw_bytes is not None else None,
        "machineHash": sha256_hex(jcs_machine.encode("utf-8")),
        "physicsHash": sha256_hex(jcs_physics.encode("utf-8")),
    }

    return {
        "name": machine["name"],
        "partCount": len(machine["parts"]),
        "jointCount": len(machine["joints"]),
        "actuatorCount": len(machine["actuators"]),
        "sensorCount": len(machine["sensors"]),
        "bodyCount": len(bodies_summary),
        "totalMassKg": float(total_mass),
        "totalCostCr": total_cost,
        "boundingBox": {
            "min": [round(v, 9) for v in aabb_min],
            "max": [round(v, 9) for v in aabb_max],
            "size": [round(aabb_max[i] - aabb_min[i], 9) for i in range(3)],
        },
        "parts": [part_evals[pid] for pid in sorted(part_evals.keys())],
        "bodies": bodies_summary,
        "hashes": hashes,
    }


# ===========================================================================
# Catalog Oracle (Section 4)
# ===========================================================================
def build_catalog_oracle() -> dict[str, Any]:
    # 1m x 15mm x 15mm bar comparison
    bar_dims = (Decimal("1.0"), Decimal("0.015"), Decimal("0.015"))
    bar_vol = bar_dims[0] * bar_dims[1] * bar_dims[2]
    materials_out: dict[str, Any] = {}
    for name, m in MATERIALS.items():
        bar_mass = bar_vol * m["density"]
        bar_cost = math.ceil(bar_mass * m["pricePerKg"])
        materials_out[name] = {
            "densityKgM3": float(m["density"]),
            "pricePerKg": float(m["pricePerKg"]),
            "volumetricCostCrM3": float(m["density"] * m["pricePerKg"]),
            "contactClass": m["contactClass"],
            "bar_1m_15mm_15mm": {
                "volumeM3": float(bar_vol),
                "massKg": float(bar_mass),
                "costCr": int(bar_cost),
            },
        }

    wheels_out = {}
    for sku, w in WHEEL_SKUS.items():
        wheels_out[sku] = {
            "radiusM": float(w["radius"]),
            "widthM": float(w["width"]),
            "massKg": float(w["mass"]),
            "costCr": w["cost"],
            "contactClass": w["contactClass"],
            "localInertia": cylinder_x_inertia(float(w["mass"]), float(w["width"]), float(w["radius"]), 0.0),
        }

    batteries_out = {}
    for sku, b in BATTERY_SKUS.items():
        sx, sy, sz = (float(v) for v in b["size"])
        batteries_out[sku] = {
            "sizeM": [sx, sy, sz],
            "massKg": float(b["mass"]),
            "costCr": b["cost"],
            "energyWh": b["energyWh"],
            "energyJ": b["energyJ"],
            "voltageV": b["voltageV"],
            "maxDischargeW": b["maxDischargeW"],
            "localInertia": box_inertia(float(b["mass"]), sx, sy, sz),
        }

    computers_out = {}
    for sku, c in COMPUTER_SKUS.items():
        sx, sy, sz = (float(v) for v in c["size"])
        computers_out[sku] = {
            "sizeM": [sx, sy, sz],
            "massKg": float(c["mass"]),
            "costCr": c["cost"],
            "powerW": c["powerW"],
            "localInertia": box_inertia(float(c["mass"]), sx, sy, sz),
        }

    motors_out = {}
    for sku, m in MOTOR_SKUS.items():
        by_ratio = {}
        bx, by, bz = m["baseSize"]
        for ratio, g in GEAR_UNITS.items():
            sx = bx + Decimal("0.02") + Decimal("0.001") * Decimal(ratio)
            mass = m["baseMass"] + g["mass"]
            cost = int(m["baseCost"]) + int(g["cost"])
            by_ratio[str(ratio)] = {
                "ratio": ratio,
                "sizeM": [float(sx), float(by), float(bz)],
                "massKg": float(mass),
                "costCr": cost,
                "efficiency": float(g["efficiency"]),
                "outputAnchorX": float(sx / Decimal("2")),
                "localInertia": box_inertia(float(mass), float(sx), float(by), float(bz)),
            }
        motors_out[sku] = {
            "baseSizeM": [float(v) for v in m["baseSize"]],
            "baseMassKg": float(m["baseMass"]),
            "baseCostCr": m["baseCost"],
            "ratedPowerW": m["ratedPowerW"],
            "maxTorqueNm": float(m["maxTorqueNm"]),
            "resistanceOhm": float(m["resistanceOhm"]),
            "kt": float(m["kt"]),
            "byRatio": by_ratio,
        }

    s1_out = {
        "costCr": JOINT_SLIDER_S1_COST,
        "initialSeparationM": float(S1_SPEC["initialSeparation"]),
        "strokeRangeM": [float(S1_SPEC["strokeMin"]), float(S1_SPEC["strokeMax"])],
        "barrel": {
            "lengthM": float(S1_SPEC["barrelLength"]),
            "outerRadiusM": float(S1_SPEC["barrelOuterRadius"]),
            "innerRadiusM": float(S1_SPEC["barrelInnerRadius"]),
            "massKg": float(S1_SPEC["barrelMass"]),
            "localInertia": cylinder_x_inertia(
                float(S1_SPEC["barrelMass"]),
                float(S1_SPEC["barrelLength"]),
                float(S1_SPEC["barrelOuterRadius"]),
                float(S1_SPEC["barrelInnerRadius"]),
            ),
        },
        "rod": {
            "lengthM": float(S1_SPEC["rodLength"]),
            "outerRadiusM": float(S1_SPEC["rodOuterRadius"]),
            "innerRadiusM": 0.0,
            "massKg": float(S1_SPEC["rodMass"]),
            "localInertia": cylinder_x_inertia(
                float(S1_SPEC["rodMass"]),
                float(S1_SPEC["rodLength"]),
                float(S1_SPEC["rodOuterRadius"]),
                0.0,
            ),
        },
    }

    spring_samples = []
    for k, c in ((0, 0), (500, 20), (1000, 50), (2500, 125), (5000, 300)):
        kd, cd = Decimal(str(k)), Decimal(str(c))
        mass = Decimal("0.05") + Decimal("0.00002") * kd + Decimal("0.0001") * cd
        cost = 5 + math.ceil(Decimal("0.002") * kd + Decimal("0.02") * cd)
        spring_samples.append({"k": k, "c": c, "massKg": float(mass), "costCr": int(cost)})

    return {
        "materials": materials_out,
        "wheels": wheels_out,
        "batteries": batteries_out,
        "computers": computers_out,
        "motors": motors_out,
        "gearUnits": {
            str(r): {
                "addedMassKg": float(g["mass"]),
                "addedCostCr": g["cost"],
                "efficiency": float(g["efficiency"]),
                "addedLengthXM": float(Decimal("0.02") + Decimal("0.001") * Decimal(r)),
            }
            for r, g in GEAR_UNITS.items()
        },
        "s1LinearUnit": s1_out,
        "springDamperSamples": spring_samples,
    }


# ===========================================================================
# VM Oracle Vectors (Section 7 & CF06)
# ===========================================================================
def build_12joint_gait_program() -> dict[str, Any]:
    """
    Reference 12-joint gait controller program exercising sin/cos/mod/select/sqrt/div/mul/add/sub/abs/neg/min/max/lt/gt/time/const/copy/output.
    12 actuators: leg0_hip..leg5_hip, leg0_knee..leg5_knee (or j0..j11).
    """
    prog: list[dict[str, Any]] = [
        {"op": "time", "d": 0},                  # r0 = tick * S
        {"op": "const", "d": 1, "value": 120},   # r1 = 120.0
        {"op": "div", "d": 2, "a": 0, "b": 1},   # r2 = t_sec = tick / 120
        {"op": "const", "d": 3, "value": 6.283185},  # r3 = 2*pi approx
        {"op": "const", "d": 4, "value": 1.5},   # r4 = freq = 1.5 Hz
        {"op": "mul", "d": 5, "a": 2, "b": 4},   # r5 = t * freq
        {"op": "mul", "d": 5, "a": 5, "b": 3},   # r5 = phase = 2*pi*freq*t
        {"op": "mod", "d": 5, "a": 5, "b": 3},   # r5 = phase mod 2*pi
        {"op": "const", "d": 6, "value": 3.141593},  # r6 = pi
        {"op": "const", "d": 7, "value": 0.5},   # r7 = amp_hip = 0.5
        {"op": "const", "d": 8, "value": 0.35},  # r8 = amp_knee = 0.35
        {"op": "const", "d": 9, "value": 0},     # r9 = 0
        {"op": "const", "d": 10, "value": 0.25}, # r10 = 0.25 (for sqrt -> 0.5)
        {"op": "sqrt", "d": 11, "a": 10},        # r11 = 0.5
    ]
    # 6 legs (0..5), alternating tripod phase shift (0 or pi), hip uses sin, knee uses cos gated by select
    for leg in range(6):
        if leg % 2 == 0:
            prog.append({"op": "copy", "d": 12, "a": 5})
        else:
            prog.append({"op": "add", "d": 12, "a": 5, "b": 6})
        prog.append({"op": "sin", "d": 13, "a": 12})
        prog.append({"op": "cos", "d": 14, "a": 12})
        prog.append({"op": "mul", "d": 13, "a": 13, "b": 7})
        prog.append({"op": "gt", "d": 15, "a": 14, "b": 9})
        prog.append({"op": "mul", "d": 14, "a": 14, "b": 8})
        prog.append({"op": "select", "d": 14, "c": 15, "a": 14, "b": 9})
        prog.append({"op": "output", "id": f"hip_{leg}", "a": 13})
        prog.append({"op": "output", "id": f"knee_{leg}", "a": 14})
    return {"registers": 16, "program": prog}


def build_vm_oracle(ref_rover: dict[str, Any]) -> dict[str, Any]:
    # 1. Arithmetic & rounding edge cases
    edge_cases = {
        "roundDiv_pos_half": vm_round_div(1, 2),          # 1
        "roundDiv_neg_half": vm_round_div(-1, 2),         # -1
        "roundDiv_neg_3_2": vm_round_div(-3, 2),          # -2
        "roundDiv_neg_denom": vm_round_div(1, -2),        # -1
        "mul_10e24_intermediate": vm_round_div(VM_MAX * VM_MAX, VM_SCALE),  # 10^18 -> saturates to 10^12
        "mul_large_no_sat": vm_round_div(1_000_000_000 * 1_000_000_000, VM_SCALE),  # 10^12 (exact max)
        "mod_neg_euclid": (-1_500_000) % 1_000_000,       # +500_000
        "mod_neg_exact_mult": (-2_000_000) % 1_000_000,   # 0
        "sqrt_0": vm_exact_isqrt_nearest(0),              # 0
        "sqrt_1": vm_exact_isqrt_nearest(1_000_000),      # 1_000_000
        "sqrt_2": vm_exact_isqrt_nearest(2_000_000),      # 1_414_214
        "sqrt_0_25": vm_exact_isqrt_nearest(250_000),     # 500_000
        "sqrt_max": vm_exact_isqrt_nearest(VM_MAX),       # 1_000_000_000
        "sqrt_tie_boundary_up": vm_exact_isqrt_nearest(1),  # sqrt(1e6) = 1000
    }

    # 2. Trig samples
    trig_angles = [
        -6_283_185,
        -3_141_593,
        -1_570_796,
        -500_000,
        0,
        500_000,
        1_000_000,
        1_570_796,
        3_141_593,
        4_712_389,
        6_283_184,
        6_283_185,
        10_000_000,
    ]
    trig_samples = [
        {"angle": ang, "sin": vm_sin(ang), "cos": vm_cos(ang)}
        for ang in trig_angles
    ]

    # 3. Reference Rover controller outputs
    rover_ctrl = ref_rover["controller"]
    rover_cases = [
        {"label": "straight_valid", "tick": 0, "sensors": {"heading": 0, "lat": 0, "valid": 1_000_000}},
        {"label": "steer_right", "tick": 4, "sensors": {"heading": 200_000, "lat": 100_000, "valid": 1_000_000}},
        {"label": "steer_clamp_pos", "tick": 8, "sensors": {"heading": 1_000_000, "lat": 1_000_000, "valid": 1_000_000}},
        {"label": "steer_clamp_neg", "tick": 12, "sensors": {"heading": -1_000_000, "lat": -1_000_000, "valid": 1_000_000}},
        {"label": "heading_invalid", "tick": 16, "sensors": {"heading": 500_000, "lat": 500_000, "valid": 0}},
        {"label": "unpowered", "tick": 20, "sensors": {"heading": 200_000, "lat": 100_000, "valid": 1_000_000}, "powered": False},
    ]
    rover_steps = []
    for c in rover_cases:
        vm = FixedPointVM(rover_ctrl["registers"], rover_ctrl["program"])
        res = vm.step(c["tick"], c["sensors"], powered=c.get("powered", True))
        rover_steps.append({
            "label": c["label"],
            "tick": c["tick"],
            "sensors": c["sensors"],
            "powered": c.get("powered", True),
            "outputs": res["outputs"],
            "brakes": res["brakes"],
            "diagFlags": res["diagFlags"],
        })

    # 4. 12-joint gait controller outputs
    gait_ctrl = build_12joint_gait_program()
    gait_vm = FixedPointVM(gait_ctrl["registers"], gait_ctrl["program"])
    gait_steps = []
    for tick in (0, 4, 20, 40, 80, 120):
        res = gait_vm.step(tick, {})
        gait_steps.append({
            "tick": tick,
            "outputs": res["outputs"],
            "diagFlags": res["diagFlags"],
        })

    return {
        "scale": VM_SCALE,
        "range": [VM_MIN, VM_MAX],
        "trigTable": {
            "size": TRIG_TABLE_SIZE,
            "period": TRIG_PERIOD,
            "halfPeriod": TRIG_HALF_PERIOD,
            "sha256_int32_le": SIN_TABLE_LE_BYTES_SHA256,
            "sha256_json": SIN_TABLE_JSON_SHA256,
            "first8": SIN_TABLE[:8],
            "quarterPoints": {
                "idx_0": SIN_TABLE[0],
                "idx_1024": SIN_TABLE[1024],
                "idx_2048": SIN_TABLE[2048],
                "idx_3072": SIN_TABLE[3072],
            },
        },
        "arithmeticEdgeCases": edge_cases,
        "trigSamples": trig_samples,
        "referenceRoverSteps": rover_steps,
        "gait12JointSteps": gait_steps,
    }


# ===========================================================================
# Self-Test Suite
# ===========================================================================
def run_self_test(repo_root: Path) -> dict[str, Any]:
    rover_path = repo_root / "fixtures" / "machines" / "reference-rover.json"
    raw_bytes = rover_path.read_bytes()
    rover = json.loads(raw_bytes.decode("utf-8"))

    rover_analysis = analyze_machine(rover, raw_bytes)
    catalog_oracle = build_catalog_oracle()
    vm_oracle = build_vm_oracle(rover)

    # Assert Reference Rover spec exact values (Section 13)
    assert rover_analysis["partCount"] == 11, f"Expected 11 parts, got {rover_analysis['partCount']}"
    assert rover_analysis["jointCount"] == 10, f"Expected 10 joints, got {rover_analysis['jointCount']}"
    assert rover_analysis["actuatorCount"] == 4
    assert rover_analysis["sensorCount"] == 3
    assert rover_analysis["bodyCount"] == 5, f"Expected 5 bodies (chassis + 4 wheels), got {rover_analysis['bodyCount']}"
    assert abs(rover_analysis["totalMassKg"] - 19.226) < 1e-12, (
        f"Expected 19.226 kg, got {rover_analysis['totalMassKg']}"
    )
    assert rover_analysis["totalCostCr"] == 800, f"Expected 800 cr, got {rover_analysis['totalCostCr']}"
    bbox = rover_analysis["boundingBox"]["size"]
    assert abs(bbox[0] - 0.72) < 1e-9, f"Expected width 0.72, got {bbox[0]}"
    assert abs(bbox[1] - 0.42) < 1e-9, f"Expected height 0.42, got {bbox[1]}"
    assert abs(bbox[2] - 0.86) < 1e-9, f"Expected length 0.86, got {bbox[2]}"

    # Assert each merged body has valid eigendecomposition
    for bid, b in rover_analysis["bodies"].items():
        assert b["frobeniusRelError"] <= 1e-10, f"Body {bid} Jacobi error {b['frobeniusRelError']}"
        l0, l1, l2 = b["principalInertia"]
        assert 0 < l0 <= l1 <= l2, f"Body {bid} eigenvalues not sorted positive: {b['principalInertia']}"
        assert l0 + l1 >= l2 * (1.0 - 1e-9), f"Body {bid} triangle inequality failed"

    # Assert material 1m x 15mm x 15mm bar comparison (Section 4)
    assert abs(catalog_oracle["materials"]["HDPE"]["bar_1m_15mm_15mm"]["massKg"] - 0.21375) < 1e-12
    assert catalog_oracle["materials"]["HDPE"]["bar_1m_15mm_15mm"]["costCr"] == 7
    assert abs(catalog_oracle["materials"]["AL6061"]["bar_1m_15mm_15mm"]["massKg"] - 0.60750) < 1e-12
    assert catalog_oracle["materials"]["AL6061"]["bar_1m_15mm_15mm"]["costCr"] == 5
    assert abs(catalog_oracle["materials"]["STEEL"]["bar_1m_15mm_15mm"]["massKg"] - 1.76625) < 1e-12
    assert catalog_oracle["materials"]["STEEL"]["bar_1m_15mm_15mm"]["costCr"] == 4

    # Assert VM arithmetic & trig invariants
    assert vm_round_div(1, 2) == 1
    assert vm_round_div(-1, 2) == -1
    assert vm_round_div(-3, 2) == -2
    assert vm_sin(0) == 0 and vm_cos(0) == 1_000_000
    assert vm_sin(TRIG_PERIOD) == 0 and vm_cos(TRIG_PERIOD) == 1_000_000
    assert abs(vm_sin(TRIG_HALF_PERIOD)) <= 2
    assert abs(vm_cos(TRIG_HALF_PERIOD) + 1_000_000) <= 2
    assert vm_exact_isqrt_nearest(2_000_000) == 1_414_214
    assert vm_exact_isqrt_nearest(VM_MAX) == 1_000_000_000

    # Assert Reference Rover VM outputs
    s0 = vm_oracle["referenceRoverSteps"][0]["outputs"]
    assert s0 == {"driveR": -750_000, "driveRearR": -750_000, "driveL": 750_000, "driveRearL": 750_000}
    s_unpow = vm_oracle["referenceRoverSteps"][5]["outputs"]
    assert s_unpow == {}

    # Assert JCS & domain normalization invariants (CF08 / CF12)
    rover_reordered = json.loads(raw_bytes.decode("utf-8"))
    rover_reordered["name"] = "Different Display Name"
    rover_reordered["parts"] = list(reversed(rover_reordered["parts"]))
    rover_reordered["joints"] = list(reversed(rover_reordered["joints"]))
    rover_reordered["actuators"] = list(reversed(rover_reordered["actuators"]))
    rover_reordered["sensors"] = list(reversed(rover_reordered["sensors"]))
    # Flip sign of one quaternion (q -> -q)
    q0 = rover_reordered["parts"][0]["pose"]["q"]
    rover_reordered["parts"][0]["pose"]["q"] = [-c for c in q0]
    reordered_analysis = analyze_machine(rover_reordered)
    assert reordered_analysis["hashes"]["physicsHash"] == rover_analysis["hashes"]["physicsHash"], (
        "physicsHash must be invariant to array order, display name, and q -> -q!"
    )
    assert reordered_analysis["hashes"]["machineHash"] != rover_analysis["hashes"]["machineHash"], (
        "machineHash must change when display name changes!"
    )

    # Assert quaternion canonicalization edge cases (CF12)
    assert canonicalize_quat([0.5, -0.5, 0.5, 0.5]) == canonicalize_quat([-0.5, 0.5, -0.5, -0.5])
    assert canonicalize_quat([-0.0, -1.0, 0.0, -5e-13]) == [0.0, 1.0, 0.0, 0.0]

    return {
        "oracleVersion": "p1-1.0",
        "specVersion": "v1.3",
        "referenceRover": rover_analysis,
        "catalog": catalog_oracle,
        "vm": vm_oracle,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="FORGE ARENA P1 Independent Python Oracle")
    parser.add_argument("--self-test", action="store_true", help="Run all oracle self-tests")
    parser.add_argument("--dump-json", type=str, default=None, help="Write reference JSON to path")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[2]
    data = run_self_test(repo_root)

    if args.dump_json:
        out_path = Path(args.dump_json)
        if not out_path.is_absolute():
            out_path = repo_root / out_path
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Wrote P1 Python oracle reference to {out_path}")

    if args.self_test or not args.dump_json:
        rr = data["referenceRover"]
        print(
            f"[PASS] P1 Python Oracle self-test passed!\n"
            f"  Reference Rover: mass={rr['totalMassKg']:.3f} kg, cost={rr['totalCostCr']} cr, "
            f"bbox={rr['boundingBox']['size']}, bodies={rr['bodyCount']}\n"
            f"  rawMachineHash:  {rr['hashes']['rawMachineHash']}\n"
            f"  machineHash:     {rr['hashes']['machineHash']}\n"
            f"  physicsHash:     {rr['hashes']['physicsHash']}\n"
            f"  sinTable SHA256: {data['vm']['trigTable']['sha256_int32_le']}"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
