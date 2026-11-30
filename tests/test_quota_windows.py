"""Synthetic quota-window regressions; no account or Gateway access."""
import runpy
import unittest
from pathlib import Path

from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
MODULE = runpy.run_path(str(ROOT / "tools" / "codex-usage-header"))
normalize = MODULE["normalize_windows"]
aggregate = MODULE["aggregate_windows"]
get_usage = MODULE["get_usage"]


def window(label, used=25, reset=1800000000000):
    return {"label": label, "usedPercent": used, "resetAt": reset}


class QuotaWindowTests(unittest.TestCase):
    def test_week_and_five_hours_are_preserved(self):
        rows = normalize([window("week", 30), window("5 hours", 70)])
        self.assertEqual([w["label"] for w in rows], ["week", "5h"])
        self.assertEqual([w["remainingPercent"] for w in rows], [70, 30])
        self.assertEqual(rows[1]["durationMs"], 18000000)

    def test_short_only_account_is_usable_without_weekly_substitution(self):
        fixture = {"updatedAt": 1800000000000, "providers": [
            {"provider": "openai", "plan": "example", "windows": [window("5h")]}
        ]}
        with patch.dict(get_usage.__globals__, {"run_json": lambda *a, **k: fixture}):
            result = get_usage("main", "openai:example")
        self.assertEqual(result["windows"][0]["remainingPercent"], 75)
        self.assertNotIn("remainingPercent", result)

    def test_future_window_and_unknown_duration(self):
        rows = normalize([window("custom"), {**window("monthly"), "windowMinutes": 43200}])
        self.assertIsNone(rows[0]["durationMs"])
        self.assertEqual(rows[1]["durationMs"], 2592000000)

    def test_invalid_percent_and_reset_do_not_become_zero(self):
        for used in (None, -1, 101, float("nan"), True):
            row = normalize([window("5h", used, None)])[0]
            self.assertIsNone(row["remainingPercent"])
            self.assertIsNone(row["resetAt"])

    def test_matching_same_plan_windows(self):
        rows = [{"plan": "example", "windows": normalize([window("5h", n)])}
                for n in (20, 60)]
        result = aggregate(rows, 2)[0]
        self.assertTrue(result["comparable"])
        self.assertEqual(result["remainingPercent"], 60)
        self.assertFalse(aggregate(rows, 3)[0]["comparable"])
        rows[1]["plan"] = "other"
        self.assertFalse(aggregate(rows, 2)[0]["comparable"])

    def test_missing_or_duplicate_window_is_not_aggregated(self):
        rows = [{"plan": "example", "windows": normalize([window("5h"), window("5h")])},
                {"plan": "example", "windows": normalize([window("week")])}]
        self.assertTrue(all(not w["comparable"] for w in aggregate(rows, 2)))


if __name__ == "__main__":
    unittest.main()
