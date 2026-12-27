Verbatim copies of upstream Omarchy's `.github/workflows/*.yml` at `omacom/omarchy`
`quattro` f0e89dbf12b17b0cb7a81dbdfcdd72a295566b54. `test_upstream_sync.py` uses them
to test `check-actions` (they are not under `.github/workflows`, so nothing runs them).
Refresh after a sync with:

    for f in $(git ls-tree --name-only upstream/quattro:.github/workflows | grep -E '\.ya?ml$'); do
      git show upstream/quattro:.github/workflows/$f > .github/scripts/fixtures/upstream-workflows/$f
    done
