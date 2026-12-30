# Frigid Tombs (by Hippo) — BF/RL inputs

- `frigid_tombs.track` — track import code (PolyTrack2...)
- `route_newmap.json` — route built from the track + WR replay (build_route.mjs)
- `frigid_tombs_21027.replay` — bruteforce best, 21.027s, verified from frame 0 (not submitted to the official leaderboard)
- `agent_24336.replay` — best RL agent (PPO) finish, 24.336s
- `pace_21027.json` — pace curve of the 21.027 replay

Loops live in `scripts/custom/` (`bf_frigid_loop.sh` etc.); they were written
for the local workspace layout (`~/workspace/polytrack-bruteforce/`, runs in
`../runs/`), so adjust paths before running them from a fresh clone.
