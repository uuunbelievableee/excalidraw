# 2026-12-23 L1 online functional experiment

- Tested source: `1783da70`; protected Preview on `deliver/l1-course-native-zero-cost`.
- One observed open, HTTP 200, request ID in `server-diagnostics.json`; one iframe. Both gateway and code-server password logins completed.
- Actual editor workbench visible in the whiteboard. Gateway logged four WebSocket upgrades with HTTP 101 before refresh. Terminal command and returned output provided application-level bidirectional evidence. Frame counters were not captured.
- Browser screenshot showed `python3 hello.py` output `hello from rebuilt OpenLabs`. Existing file executed; creation and saving of a separate new file were not confirmed.
- User physically interrupted a running Python program; `KeyboardInterrupt` and returned shell prompt observed in browser.
- Refresh restored one whiteboard element and the editor; before/after SHA-256 of existing `hello.py` identical (see browser evidence).
- Open click 17:15:17.947 UTC; gateway form observed +89.246s; code-server form observed +220.069s; terminal output observed by +541.710s. The 30-second target was not met; observation times include manual login and automation delays and are not pure service latencies. Refresh-to-visible-workbench upper bound 21.916s. Drag was not independently verified this run.
- Watchdog pinned-identity GET confirmed stopped at 17:31:30.750708 UTC; used 3521s, remaining 7279s, increase 966s. Scoped experiment proxy cleaned.
- Evidence is recorded from observed browser screenshots and the user's actual interaction; raw screenshots, credentials, capability URLs, and cookies are not included. A full course acceptance milestone is deferred because the 30-second requirement and fresh-file creation/save were not demonstrated.
- Enabled Preview revoked; disabled Preview Ready, deployment protection `all_except_custom_domains`, Production unchanged. Controller restored both lifecycle flags to false and removed temporary Token/run ID/deadline. Independent environment metadata confirmed temporary keys absent; encrypted flag values were not independently readable.
