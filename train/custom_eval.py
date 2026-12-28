"""Greedy evaluation of a checkpoint from scratch (no savestate/prefix).
Usage: .venv/bin/python train/custom_eval.py --checkpoint runs/twisty_ppo/best_model.pt [--substeps 10] [--max-steps 20000] [--write-best-json]"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from env.custom_env import NUM_ACTIONS, OBS_DIM, CustomVecEnv
from train.custom_ppo import decode_replay_toggles
from train.model import ActorCritic, RunningMeanStd


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--checkpoint", required=True)
    p.add_argument("--substeps", type=int, default=10)
    p.add_argument("--max-steps", type=int, default=30000)
    p.add_argument("--track", default=str(Path(__file__).resolve().parent.parent / "vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track"))
    p.add_argument("--route", default=str(Path(__file__).resolve().parent.parent / "route_wr.json"))
    p.add_argument("--write-best-json", action="store_true", help="if finished, also write inputs/best.json + best.replay")
    a = p.parse_args()

    ckpt = torch.load(a.checkpoint, map_location="cpu", weights_only=False)
    hidden = ckpt["config"]["hidden_dim"] if isinstance(ckpt.get("config"), dict) else 256
    model = ActorCritic(OBS_DIM, NUM_ACTIONS, hidden_dim=hidden, use_layer_norm=True, activation="silu")
    model.load_state_dict(ckpt["model_state_dict"]); model.eval()
    obs_rms = RunningMeanStd((OBS_DIM,)); obs_rms.load_state_dict(ckpt["obs_rms"])

    env = CustomVecEnv(num_envs=1, track_path=a.track, route_path=a.route, substeps=a.substeps, capture_finish_replay=True)
    obs = env.reset()
    actions = []
    total_r = 0.0; finish = None; last_info = {}
    for i in range(a.max_steps):
        with torch.no_grad():
            act = model.get_greedy_action(torch.as_tensor(obs_rms.normalize(obs)))
        ai = int(act.item()); actions.append(ai)
        obs, r, term, trunc, infos = env.step(np.array([ai]))
        total_r += float(r[0]); last_info = infos[0]
        obs_rms.update(obs) if False else None  # frozen RMS for eval determinism
        if i % 500 == 0:
            print(f"step={i} prog={last_info['max_progress_m']:.0f}m speed={last_info['speed_kmh']:.0f} frames={last_info['frames']}")
        if term or trunc:
            finish = last_info.get("finish_frames")
            print(f"done step={i} term={term} trunc={trunc} finished={last_info['has_finished']} finish_frames={finish} prog={last_info['max_progress_m']:.1f}m return={total_r:.1f}")
            break
    replay = env.export_replay(0)
    env.close()
    print(f"RESULT finished={finish is not None} finish_sec={(finish/1000) if finish else None} best_prog_m={last_info.get('max_progress_m')} replay_len={len(replay)}")
    if finish is not None and a.write_best_json:
        root = Path(__file__).resolve().parent.parent
        best = {"track_code": (root/"track.txt").read_text().strip(),
                "finish_frames": int(finish), "finish_sec": finish/1000.0,
                "substeps_ms": a.substeps, "actions_10ms": actions,
                "toggles_1ms": decode_replay_toggles(replay), "replay": replay,
                "note": "greedy eval from scratch (no savestate); verify with scripts/custom/verify_replay.mjs"}
        (root/"inputs").mkdir(parents=True, exist_ok=True)
        (root/"inputs"/"best.json").write_text(json.dumps(best))
        (root/"inputs"/"best.replay").write_text(replay)
        print("wrote inputs/best.json + inputs/best.replay")


if __name__ == "__main__":
    main()
