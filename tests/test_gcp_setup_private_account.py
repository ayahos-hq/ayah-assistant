"""Privacy-only regression checks; never invoke real cloud commands."""
from __future__ import annotations

import os
from pathlib import Path
import re
import subprocess

SCRIPT = Path(__file__).resolve().parents[1] / "infra" / "gcp-llm-setup.sh"
ADDRESS = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def test_gcp_setup_never_publishes_literal_account_addresses():
    source = SCRIPT.read_text(encoding="utf-8")
    # Do not print the actual address if this ever regresses.
    assert ADDRESS.search(source) is None, "cloud account identity must not be committed"
    assert 'ACCOUNT="${GCP_ACCOUNT_EMAIL:-}"' in source


def test_missing_account_fails_before_any_gcloud_invocation(tmp_path):
    marker = tmp_path / "called"
    fake_gcloud = tmp_path / "gcloud"
    fake_gcloud.write_text('#!/bin/sh\nprintf called > "$TEST_GCLOUD_MARKER"\nexit 91\n')
    fake_gcloud.chmod(0o700)
    env = os.environ.copy()
    env.pop("GCP_ACCOUNT_EMAIL", None)
    env["PATH"] = f"{tmp_path}{os.pathsep}{env['PATH']}"
    env["TEST_GCLOUD_MARKER"] = str(marker)
    result = subprocess.run(
        ["bash", str(SCRIPT), "status"], env=env, text=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False,
    )
    assert result.returncode != 0
    assert "GCP_ACCOUNT_EMAIL" in result.stderr
    assert not marker.exists(), "missing identity must not change cloud CLI configuration"


def test_gcp_setup_passes_shell_syntax_check():
    subprocess.run(["bash", "-n", str(SCRIPT)], check=True)
