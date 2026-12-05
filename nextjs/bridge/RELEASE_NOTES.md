# TAVONEL Bridge release notes (text for WO-CN-22 to publish verbatim)

Start the Bridge as `python -I tavonel-bridge.py serve`. Python 3.12 or newer. Windows (NTFS, ReFS) and Linux (a local disk) only.

## What it does and where it stops
- Scan, classify and plan run on this computer and send nothing. The AI assistant sees counts and totals unless you allow more.
- A quote sends TAVONEL a neutral name that keeps only the file extension, the type, the size, a fingerprint of the contents and, for an image, one page. No file content and no real name.
- Files leave this computer only after you type `approve` in a terminal, only for the files covered by the credit ceiling you typed, and only on the routes you agreed to. A file that changed after the scan is not sent; the others continue.
- The assistant cannot approve, raise the ceiling, add a folder or widen what it sees. Those need you at the keyboard.
- Bridge-lite uses an API key you create for the Bridge (documents:intake only) and keep in the operating system credential store. The key is never printed or returned by a tool. The approval is recorded on this computer; a server-held approval arrives with the device login.

## What it does not catch (measured, uncalibrated)
- Detection of secrets and personal data is heuristic. A count of zero does not mean none exist. Free text is masked best-effort: a password written in prose can be missed.
- Structured files (csv, spreadsheets, json, yaml, sql) show recognised generic column labels only; no cell value is returned. A file with a credential word in any cell, or in a sheet name, is held back with no override in this version.
- Short words such as PIN, OTP and CVV are recognised in short header cells only. Words outside the built-in vocabulary, leetspeak and encoded values are not recognised. GBK, Shift-JIS, Big5 and cp1251 files are read as other encodings, so only their Latin stems match.
- Sheet comments, document properties, headers and footers are not checked. Only the first 1 MiB or 200 lines of a .txt or .md table-like file are judged for structure.
- A file with a very large number of random ids can be held back as a suspected credential file.
- Files above about 4 MiB that are mostly non-Latin text may be held back as unreadable. Files over 5 MiB are not read or sent.
- A workbook with more than 60 sheets is held back whole.
- Classification stops after about 120 seconds plus one worker slice and says so; items not reached stay denied.
- On Windows the inspection worker has a time limit but no memory limit.
- A scan stops at 5,000 entries and says so (scanComplete false). Continuation plans are not built yet.
- One approval covers at most 128 files. Files over the quote's ceiling stay held until you approve again.
