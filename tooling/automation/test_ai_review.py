"""Offline tests for advisory review output handling; no provider calls."""
import contextlib
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import ai_review


class ReviewOutputTests(unittest.TestCase):
    def test_blank_is_explicitly_unavailable(self):
        for value in ("", " \n ", None):
            with self.subTest(value=value):
                out = ai_review.format_review_result(value, truncated=False)
                self.assertIn(ai_review.REVIEW_MARKER, out)
                self.assertIn(ai_review.UNAVAILABLE_MARKER, out)
                self.assertIn("Manual review is required", out)
                self.assertNotIn("LGTM", out)

    def test_nonblank_output_gets_marker(self):
        out = ai_review.format_review_result("One finding.", truncated=False)
        self.assertEqual(out, f"{ai_review.REVIEW_MARKER}\nOne finding.")

    def test_partial_review_is_labeled(self):
        out = ai_review.format_review_result(
            f"{ai_review.REVIEW_MARKER}\nLGTM", truncated=True
        )
        self.assertIn("Partial review", out)
        self.assertIn("remaining changes manually", out)

    def test_provider_failure_has_no_secret_or_false_approval(self):
        with tempfile.TemporaryDirectory() as tmp:
            diff = Path(tmp) / "changes.diff"
            diff.write_text("+test\n")
            output = io.StringIO()
            with (
                patch("sys.argv", ["ai_review.py", str(diff)]),
                patch.object(ai_review, "review", side_effect=KeyError("synthetic-private-value")),
                contextlib.redirect_stdout(output),
            ):
                ai_review.main()
            self.assertIn(ai_review.UNAVAILABLE_MARKER, output.getvalue())
            self.assertNotIn("synthetic-private-value", output.getvalue())


if __name__ == "__main__":
    unittest.main()
