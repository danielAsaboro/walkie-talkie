# Room performance, before and after the data-oriented pass

`node bench/room.bench.js 2000`, 2,000 notes in one channel, run alternately against the old Room (`WT_ROOM=bench/baseline/lib/room`) and the new one on the same machine (load average around 20 from other work, so absolute times are noisy; the ratios held across runs).

|                                          | Before          | After                         |                                 |
| ---------------------------------------- | --------------- | ----------------------------- | ------------------------------- |
| Build one snapshot (all notes + members) | 11.5 to 15.1 ms | 1.4 to 1.9 ms                 | about 8x faster                 |
| Snapshot size                            | 1,799 KB        | 881 KB                        | half                            |
| Snapshot size when no note changed       | 1,799 KB        | notes omitted (`notes: null`) |                                 |
| Mark a note heard (lookup + write)       | 0.022 ms        | 0.003 ms                      | about 7x faster                 |
| Heap after ingest                        | 110 MB          | 63 to 86 MB                   | about 25% less                  |
| Ingest 2,000 notes from the log          | 1.2 to 2.6 s    | 1.2 to 1.9 s                  | same (bound by Hyperbee writes) |
| DOM nodes per note waveform              | 48              | 3 (one SVG, two paths)        |                                 |

What changed, by principle:

- **Flat arrays and indices instead of hash tables.** Members are an array; a member's index is its id in note rows and in the online bitset. Note lookups are a binary search over the member's rows, not a Hyperbee `get`.
- **No caches, a faster design instead.** Every snapshot used to scan the notes Hyperbee and rebuild each note. Now Hyperbee is only the durable record, read once at open; notes live in the table and every change writes through.
- **Structure of arrays.** `NoteTable` keeps one typed array per field (author, start, parts, duration, time, delivered, mime index) and one 48-byte waveform slab, instead of an array of note objects.
- **Inline-capacity lists.** Each member's rows are a `RowList` that starts at 8 slots in one `Uint32Array`. JavaScript has no stack allocation, so this is the closest equivalent: one allocation in the common case.
- **Bitsets, not arrays of bools.** `ended`, `heard`, `relayed` and who is `online` are bitsets. Online is recomputed when a connection changes, never on read.
- **Smaller wire format.** Waveforms travel as 96 hex characters, not 48 floats, and a channel's notes are left out of a snapshot when they haven't changed.

Found along the way: quitting the app left its Bare P2P worker running as an orphan that stayed in the swarm (ten were alive from earlier runs, and peers saw them as "in reach"). Workers are now ended on quit, and exit by themselves when their pipe closes.
