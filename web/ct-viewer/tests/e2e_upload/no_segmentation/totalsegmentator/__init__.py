# Test-only stand-in used by tests/e2e_upload.spec.ts (ANN-74). The spec puts this folder first on the upload
# server's PYTHONPATH, so segmentation is "unavailable" on every machine exactly as in CI (where TotalSegmentator
# is not installed). That keeps the end-to-end upload test deterministic and fast, and it never downloads model
# weights. The server code is unchanged: the job fails after the preview with error_class "model_unavailable"
# (ANN-29, emgmirror/ctapp/failures.py).
raise ModuleNotFoundError(
    "No module named 'totalsegmentator' (segmentation disabled for the end-to-end upload test)",
    name="totalsegmentator",
)
