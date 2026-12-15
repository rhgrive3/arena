#!/usr/bin/env python3
"""
Independent Anti-Fabrication Unittest Suite for FORGE ARENA P0 Python Oracle Verifier.

Loads docs/p0/browser-p0-report.json (asserting baseline PASS) and systematically
mutates copies across every tampering vector to prove verify_report_data() NEVER
trusts fabricated "PASS" strings.
"""

from __future__ import annotations

import copy
import importlib.util
import json
import math
import unittest
from pathlib import Path
from typing import Any, Dict

REPO_ROOT = Path(__file__).resolve().parents[3]
ORACLE_PATH = Path(__file__).resolve().parent / "verify_p0_oracle.py"
REPORT_PATH = REPO_ROOT / "docs" / "p0" / "browser-p0-report.json"

_spec = importlib.util.spec_from_file_location("verify_p0_oracle", ORACLE_PATH)
assert _spec is not None and _spec.loader is not None
oracle = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(oracle)


def _find_gate(report: Dict[str, Any], gate_id: str) -> Dict[str, Any]:
    for g in report["gates"]:
        if g["id"] == gate_id:
            return g
    raise KeyError(f"Gate {gate_id} not found")


class TestOracleAntiFabrication(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.self_test_bundle = oracle.run_self_test()
        cls.base_report = json.loads(REPORT_PATH.read_text(encoding="utf-8"))

    def _clone(self) -> Dict[str, Any]:
        r = copy.deepcopy(self.base_report)
        ph14 = _find_gate(r, "PH14")
        if ph14["metrics"].get("maxAnchorErrMm", 0) == 0:
            ph14["metrics"]["maxAnchorErrMm"] = 2.5
        return r

    def _verify(self, data: Any) -> Dict[str, Any]:
        return oracle.verify_report_data(data, source_label="<mutated>", oracle_self_test=self.self_test_bundle)

    # -------------------------------------------------------------------------
    # Baseline: Valid live report MUST PASS
    # -------------------------------------------------------------------------
    def test_00_valid_browser_report_passes(self) -> None:
        res = oracle.verify_report(REPORT_PATH, oracle_self_test=self.self_test_bundle)
        self.assertEqual(res["status"], "PASS", msg=f"Unexpected errors: {res.get('errors')}")
        self.assertEqual(res["failed_count"], 0)
        self.assertGreaterEqual(res["check_count"], 100)

    # -------------------------------------------------------------------------
    # Vector 1: Fabricated "PASS" with violated numeric metrics across gates
    # -------------------------------------------------------------------------
    def test_01a_fabricated_pass_ph01_violated_lag(self) -> None:
        r = self._clone()
        g = _find_gate(r, "PH01")
        g["status"] = "PASS"
        g["metrics"]["contPosErr240HzM"] = 0.05
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_01b_fabricated_pass_ph02_violated_inertia(self) -> None:
        r = self._clone()
        g = _find_gate(r, "PH02")
        g["status"] = "PASS"
        g["metrics"]["inertiaRelFrobErr"] = 0.4959
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_01c_fabricated_pass_ph04_violated_theta_crit(self) -> None:
        r = self._clone()
        g = _find_gate(r, "PH04")
        g["status"] = "PASS"
        g["metrics"]["thetaCritDeg"] = 45.0
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_01d_fabricated_pass_ph05_violated_restitution(self) -> None:
        r = self._clone()
        g = _find_gate(r, "PH05")
        g["status"] = "PASS"
        g["metrics"]["inelasticMeasuredE"] = 0.25
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_01e_fabricated_pass_ph06_violated_joint_limit(self) -> None:
        r = self._clone()
        g = _find_gate(r, "PH06")
        g["status"] = "PASS"
        g["metrics"]["maxHingeLimitOvershootRad"] = 0.15
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_01f_fabricated_pass_ph14_wrong_scale_counts(self) -> None:
        r = self._clone()
        g = _find_gate(r, "PH14")
        g["status"] = "PASS"
        g["metrics"]["dynamicBodyCount"] = 12
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_01g_fabricated_pass_probe_brake_reverse_accel(self) -> None:
        r = self._clone()
        g = _find_gate(r, "PROBE_BRAKE")
        g["status"] = "PASS"
        g["metrics"]["spindownMinOmegaRadS"] = -0.25
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_01h_fabricated_pass_probe_implicit_drive_passivity(self) -> None:
        r = self._clone()
        g = _find_gate(r, "PROBE_IMPLICIT_DRIVE")
        g["status"] = "PASS"
        g["metrics"]["kineticEnergyJ"] = 5.0
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_01i_fabricated_pass_cf01_bad_sha256(self) -> None:
        r = self._clone()
        g = _find_gate(r, "CF01")
        g["status"] = "PASS"
        g["metrics"]["stateDigestSha256"] = "not-a-valid-sha256"
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    # -------------------------------------------------------------------------
    # Vector 2: Missing required gate
    # -------------------------------------------------------------------------
    def test_02_missing_required_gate_fails(self) -> None:
        r = self._clone()
        r["gates"] = [g for g in r["gates"] if g["id"] != "PH06"]
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("PH06" in e for e in res["errors"]))

    # -------------------------------------------------------------------------
    # Vector 3: NOT_RUN gate status
    # -------------------------------------------------------------------------
    def test_03_not_run_gate_status_fails(self) -> None:
        r = self._clone()
        _find_gate(r, "PROBE_CHECKPOINT")["status"] = "NOT_RUN"
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("PROBE_CHECKPOINT" in e for e in res["errors"]))

    # -------------------------------------------------------------------------
    # Vector 4: UNKNOWN gate status
    # -------------------------------------------------------------------------
    def test_04_unknown_gate_status_fails(self) -> None:
        r = self._clone()
        _find_gate(r, "PROBE_TRIMESH")["status"] = "UNKNOWN"
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("PROBE_TRIMESH" in e for e in res["errors"]))

    # -------------------------------------------------------------------------
    # Vector 5: Duplicate gate ID
    # -------------------------------------------------------------------------
    def test_05_duplicate_gate_id_fails(self) -> None:
        r = self._clone()
        r["gates"].append(copy.deepcopy(_find_gate(r, "PH01")))
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("duplicate" in e.lower() for e in res["errors"]))

    # -------------------------------------------------------------------------
    # Vector 6: NaN / Infinity / non-numeric metric
    # -------------------------------------------------------------------------
    def test_06a_nan_metric_fails(self) -> None:
        r = self._clone()
        _find_gate(r, "PH02")["metrics"]["comErrM"] = math.nan
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("all_numbers_finite" in e for e in res["errors"]))

    def test_06b_infinity_metric_fails(self) -> None:
        r = self._clone()
        _find_gate(r, "PH14")["metrics"]["maxLinSpeedMs"] = math.inf
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_06c_non_numeric_string_metric_fails(self) -> None:
        r = self._clone()
        _find_gate(r, "PH05")["metrics"]["inelasticMeasuredE"] = "0.05"
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    # -------------------------------------------------------------------------
    # Vector 7: Negative control violations
    # -------------------------------------------------------------------------
    def test_07a_ph01_negative_g95_not_rejected_fails(self) -> None:
        r = self._clone()
        _find_gate(r, "PH01")["metrics"]["negativeControlRejected"] = False
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_07b_angvel_clamp_188_5_not_detected_fails(self) -> None:
        r = self._clone()
        g = _find_gate(r, "PROBE_ANGVEL_CLAMP")
        g["metrics"]["rapierInternalClampDetectedAt200"] = False
        g["metrics"]["omega_200_after"] = 200.0
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_07c_ccd_disabled_negative_control_fails(self) -> None:
        r = self._clone()
        _find_gate(r, "PROBE_CCD_STEP")["metrics"]["ccdDisabledTunneled"] = False
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    # -------------------------------------------------------------------------
    # Vector 8: Budget / threshold & cross-field consistency violations
    # -------------------------------------------------------------------------
    def test_08a_perf_p95_exceeds_4ms_budget_fails(self) -> None:
        r = self._clone()
        _find_gate(r, "PERF_P0")["metrics"]["smallTickP95Ms"] = 4.5
        r["performance"]["smallFixtureStepMs"]["p95Ms"] = 4.5
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_08b_console_errors_nonzero_fails(self) -> None:
        r = self._clone()
        r["e2eVerification"]["consoleErrorCount"] = 1
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_08c_page_errors_nonzero_fails(self) -> None:
        r = self._clone()
        r["e2eVerification"]["pageErrorCount"] = 1
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_08d_summary_required_passed_mismatch_fails(self) -> None:
        r = self._clone()
        r["summary"]["requiredPassed"] = 14
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")

    def test_08e_solver_config_wrong_gravity_fails(self) -> None:
        r = self._clone()
        r["environment"]["solverConfig"]["gravity"] = [0, -9.5, 0]
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")


    # -------------------------------------------------------------------------
    # Wave 3: BEDA-01, BEDA-02, BEDA-03, Kilo U13
    # -------------------------------------------------------------------------
    def test_09a_beda02_ph06_chain20_passed_false_fails(self) -> None:
        r = self._clone()
        _find_gate(r, "PH06")["metrics"]["chain20Passed"] = False
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("chain20Passed" in e for e in res["errors"]))

    def test_09b_beda02_ph06_chain20_anchor_error_999mm_fails(self) -> None:
        r = self._clone()
        _find_gate(r, "PH06")["metrics"]["chain20MaxAnchorErrorMm"] = 999.0
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("chain20MaxAnchorErrorMm" in e for e in res["errors"]))

    def test_09c_beda01_ph14_hardcoded_zero_anchor_err_fails(self) -> None:
        r = self._clone()
        _find_gate(r, "PH14")["metrics"]["maxAnchorErrMm"] = 0
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("maxAnchorErrMm" in e for e in res["errors"]))

    def test_09d_beda01_ph14_excessive_anchor_err_99mm_fails(self) -> None:
        r = self._clone()
        _find_gate(r, "PH14")["metrics"]["maxAnchorErrMm"] = 99.0
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("maxAnchorErrMm" in e for e in res["errors"]))

    def test_10a_beda03_perf_max_tick_9ms_exceeds_8_33ms_fails(self) -> None:
        r = self._clone()
        g = _find_gate(r, "PERF_P0")
        g["metrics"]["maxTickP95Ms"] = 9.0
        g["metrics"]["maxTickP99Ms"] = 9.5
        r["performance"]["maxFixtureStepMs"]["p95Ms"] = 9.0
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("max_tick_budget_lt_8_33ms" in e for e in res["errors"]))

    def test_10b_beda03_perf_max_tick_5ms_within_8_33ms_passes(self) -> None:
        r = self._clone()
        g = _find_gate(r, "PERF_P0")
        g["metrics"]["maxTickP95Ms"] = 5.0
        g["metrics"]["maxTickP99Ms"] = 5.5
        r["performance"]["maxFixtureStepMs"]["p95Ms"] = 5.0
        res = self._verify(r)
        self.assertEqual(res["status"], "PASS", msg=f"Unexpected errors: {res.get('errors')}")

    def test_11a_u13_missing_e2e_verification_fails(self) -> None:
        r = self._clone()
        del r["e2eVerification"]
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("e2e_verification_present" in e for e in res["errors"]))

    def test_11b_u13_missing_viewport_fails(self) -> None:
        r = self._clone()
        del r["e2eVerification"]["desktopViewport"]
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("viewport_blocks_present" in e for e in res["errors"]))

    def test_11c_u13_missing_performance_block_fails(self) -> None:
        r = self._clone()
        del r["performance"]
        res = self._verify(r)
        self.assertEqual(res["status"], "FAIL")
        self.assertTrue(any("performance_block_present" in e for e in res["errors"]))

if __name__ == "__main__":
    unittest.main()
