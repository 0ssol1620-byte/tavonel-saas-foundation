# Changelog

## 0.1.6 - not yet published

### Added

- `discover_local_sources`: counts file types, numbers, sizes, exact duplicates
  and skipped entries in folders named in `TAVONEL_LOCAL_ROOTS`. It returns no
  name, path or content, and uploads nothing. Unset, it reads nothing.
- The package now serves 10 tools: the same nine read tools as 0.1.5, plus this
  one. The hosted server does not have it.
- `discover_local_sources` counts `.md`, `.txt`, `.csv` and `.json` as
  uploadable, up to 5 MiB each. `large_files` reports that ceiling as
  `native_text_threshold_bytes`.
- `discover_local_sources` skips cookie, login, wallet, mnemonic, token, key
  and vault export names as sensitive.
