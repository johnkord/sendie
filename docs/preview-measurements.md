# Local preview measurements

## Connection lookup

From the repository root run `dotnet run -c Release --project tests/benchmarks/PeerLookup`. To repeat the baseline, copy that benchmark directory into a clean checkout of `e522c5d` at the same relative path. Each row creates one member per room, warms 16,384 successful lookups, then cycles through all the connections for 65,536 lookups on one thread. The timed interval excludes setup and formatting.

| Populated rooms | Baseline bytes/lookup | Indexed bytes/lookup | Baseline ns/lookup | Indexed ns/lookup |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 184 | 0 | 653 | 153 |
| 64 | 688 | 0 | 4,156 | 169 |
| 256 | 2,224 | 0 | 7,943 | 183 |

The index locates a roster. Lookup still checks expiry and membership under its lock, and the hub repeats membership checks inside the room operation. These measurements describe one local process. They do not estimate VM capacity or end-to-end latency.

## Forwarded movie and ordinary file delivery

Run `node tests/browser/run.mjs --benchmark-forwarding` after the [browser setup](../README.md#try-the-full-application-locally). Set `FULL_APP_DIST` to another built SPA to measure that version with the same harness. The fixture generates a 24-second 640×360 WebM of 4,191,079 bytes (SHA-256 `cba68a44e4828bc439ae380d8a18e72543b35f151009f44817e9f942e97a314d` during these runs). Two or three participants means one sender and one or two recipients. Each accepted its offer, checked exact bytes and opened a decoder. All runs used Chromium 159.0.8154.6 on local loopback.

| Client | Participants | Path | Sender RTC bytes | Last recipient playable, ms | Sampled JS heap increase, MiB | Chat, ms |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| e522c5d | 2 | Watch | 5,628,402 | 1,276 | 100.4 | 114 |
| e522c5d | 2 | File | 4,200,926 | 984 | 73.4 | 129 |
| e522c5d | 3 | Watch | 11,257,434 | 1,872 | 113.7 | 144 |
| e522c5d | 3 | File | 8,401,852 | 2,137 | 76.1 | 267 |
| Refactored | 2 | Watch | 5,628,402 | 1,706 | 91.4 | 142 |
| Refactored | 2 | File | 4,200,926 | 1,279 | 73.6 | 253 |
| Refactored | 3 | Watch | 11,257,434 | 1,794 | 109.6 | 145 |
| Refactored | 3 | File | 8,401,852 | 1,458 | 74.4 | 270 |

Sender bytes count encrypted RTC data-channel writes, including control messages and chat. They exclude SCTP, ICE and network headers. Time starts before selection and includes browser consent and decoder startup. The file path includes saving, verifying and opening the downloaded copy through a test-only file picker. Chat measures the UI send through display on every recipient after the first 64 KiB of sender traffic. Heap growth is the maximum sampled sum of page V8 heaps above the pre-transfer sample, polled about every 50 ms. It excludes worker, decoder and native storage memory. Each cell describes one run per build and topology. Browser scheduling affects timings.

The ordinary file path used about 25% fewer sender bytes at both sizes. A 16 KiB movie chunk expands to 21,848 bytes of base64 before JSON. Timing and chat results varied. The binary file path currently ends at a download, while a watch party must consent to local movie storage and acknowledge a playable file. Keep the v3 forwarding format. A possible future transport is described in the [protocol proposal](decisions/0004-binary-watch-forwarding.md).
