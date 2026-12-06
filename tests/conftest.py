"""Shared test setup.

The upload app requires a signed-in user on every job route (ANN-30). Tests run in its development mode
(``CTAPP_DEV=1``: a fixed local user, localhost only) unless a test removes the variable to exercise the
production (reverse-proxy header) mode, as ``tests/test_ctapp_access.py`` does.
"""
import pytest


@pytest.fixture(autouse=True)
def _ctapp_dev_mode(monkeypatch):
    monkeypatch.setenv("CTAPP_DEV", "1")
