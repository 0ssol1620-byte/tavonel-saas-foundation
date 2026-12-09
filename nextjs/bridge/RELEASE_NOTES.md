# TAVONEL Bridge release notes (text for WO-CN-22 to publish verbatim)

Start the Bridge as `python -I tavonel-bridge.py serve`. Python 3.12 or newer. Windows (NTFS, ReFS) and Linux (a local disk) only.

This is a cohort 0 version for people with a developer API key. Trial and free accounts have no such key, and the approval is recorded on this computer only.

## What it does and where it stops
- Scan, classify and plan run on this computer and send nothing. The AI assistant sees counts and totals unless you allow more.
- A quote sends TAVONEL a neutral name that keeps only the file extension, the type, the size, a fingerprint of the contents and, for an image, one page. No file content and no real name.
- Files leave this computer only after you type `approve` in a terminal, only for the files covered by the credit ceiling you typed, and only on the routes you agreed to. A file that changed after the scan is not sent; the others continue.
- The Bridge gives the assistant no command to approve, raise the ceiling, add a folder or widen what it sees; those need you at the keyboard. This holds for an assistant that has only the Bridge's tools. A host that also gives the assistant a shell or a terminal can run the same commands itself, can type into a pseudo-terminal, and can read the stored key, so the typed step is not a barrier there. Do not give such a host this Bridge.
- You can cancel with `python tavonel-bridge.py cancel <planId>` from another terminal while files are being sent. No new file is started, and a file whose upload has not finished is stopped: the Bridge looks for the cancel before each read of the file, which hands over at most 256 KiB (in practice 8 KiB), so in the usual case at most one such read goes out after the command returns. Worst case: the check compares the journal file's stamp and reads the journal itself on every 8th check, so if the stamp did not change, up to 7 further reads of 8 KiB (57,344 bytes) can go out before the cancel is seen. The file in flight is then not completed and its credit hold is released. A file whose bytes were all sent before the cancel is kept and confirmed. The command says "Cancelled" only when the run has stopped and "Cancelling" while it has not; it lists the files already sent (they stay sent) and says how to have them deleted.
- Bridge-lite uses an API key you create for the Bridge (documents:intake only) and keep in the operating system credential store. The key is never printed or returned by a tool. The approval is recorded on this computer; a server-held approval arrives with the device login.

## What it does not catch (measured, uncalibrated)
- Detection of secrets and personal data is heuristic. A count of zero does not mean none exist. Free text is masked best-effort: a password written in prose can be missed.
- Structured files (csv, spreadsheets, json, yaml, sql) show recognised generic column labels only; no cell value is returned. A file with a credential word in any cell, or in a sheet name, is held back with no override in this version.
- Short words such as PIN, OTP and CVV are recognised in short header cells only. Words outside the built-in vocabulary, leetspeak and encoded values are not recognised. GBK, Shift-JIS, Big5 and cp1251 files are read as other encodings, so only their Latin stems match.
- Sheet comments, document properties, headers and footers are not checked. Only the first 1 MiB or 200 lines of a .txt or .md table-like file are judged for structure.
- A file with a very large number of random ids can be held back as a suspected credential file.
- Files above about 4 MiB that are mostly non-Latin text may be held back as unreadable. Files over 25 MiB are not read or sent.
- A workbook with more than 60 sheets is held back whole.
- Classification stops after about 120 seconds plus one worker slice and says so; items not reached stay denied.
- On Windows the inspection worker has a time limit but no memory limit.
- A scan stops at 5,000 entries and says so (scanComplete false). Continuation plans are not built yet.
- One approval covers at most 128 files. Files over the quote's ceiling stay held until you approve again.

## Limits of this version (read before you use it)
- The first thing that leaves this computer is a quote. The assistant can ask for one without you: it sends TAVONEL the neutral names (file-001.pdf), types, sizes, a fingerprint of each file's contents and, for an image, one page. No file content, no real name. A fingerprint can tell someone who already has the same file that it is the same file. A quote reserves nothing and charges nothing.
- The Bridge cannot see what an API key is allowed to do and accepts any `tvnl_live_` key. Create a key with `documents:intake` only. A key with more scope is a bigger loss if it is stolen.
- The approval screen shows the number of files, the count by type, the total size, the pages and credits, the ceiling you type and the routes you agree to. Before you type the ceiling it shows the whole quote; after it, it shows exactly the files that will be sent (count, type, size, pages, credits) and how many were left out and why. It does not list the files. The assistant chooses what is selected before you approve, so check the count and the types.
- A proxy variable (HTTPS_PROXY, HTTP_PROXY, ALL_PROXY, in any capitalisation) makes the Bridge refuse to send, with a message. A proxy set in the system settings instead of the environment is still used as a tunnel: TLS and the certificate check stay between this computer and tavonel.com.
- A run that is killed leaves a lock file that names its process. The next run takes it over at once when that process is gone, and after 15 minutes without a heartbeat even if a process with that number exists.
- A file whose name is a Windows hidden stream (`name:stream`), a short 8.3 name, a device name (CON, NUL, COM1 to COM9 and COM1-3 with superscripts, CONIN$, CONOUT$), contains a control, bidirectional or zero-width character, ends in a dot or a space, is a network path, or differs from another file only by case is left out of the quote, and the quote result says why.
