"""Behavioral cloning from the WR demo dataset (scripts/custom/demo_collect.mjs).
Trains ActorCritic actor (CE) + critic (MSE to discounted progress returns),
saves a checkpoint loadable via train/custom_ppo.py --resume and
train/custom_eval.py --checkpoint.

Usage: .venv/bin/python train/custom_bc.py [--dataset demo_dataset.json] [--epochs 200] [--out runs/bc_wr/bc_model.pt]
"""
from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from torch import nn

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from env.custom_env import NUM_ACTIONS, OBS_DIM
from train.custom_ppo import Cfg
from train.model import ActorCritic, RunningMeanStd


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--dataset", default="demo_dataset.json")
    p.add_argument("--out", default="runs/bc_wr/bc_model.pt")
    p.add_argument("--epochs", type=int, default=200)
    p.add_argument("--hidden-dim", type=int, default=128)
    p.add_argument("--lr", type=float, default=1.5e-3)
    p.add_argument("--batch-size", type=int, default=256)
    p.add_argument("--seed", type=int, default=42)
    a = p.parse_args()
    np.random.seed(a.seed); torch.manual_seed(a.seed)

    d = json.loads(Path(a.dataset).read_text())
    obs = np.asarray(d["obs"], dtype=np.float32)
    act = np.asarray(d["actions"], dtype=np.int64)
    prog = np.asarray(d["progress"], dtype=np.float32)
    print(f"dataset obs={obs.shape} actions={np.unique(act).tolist()} prog0={prog[0]:.0f} progEnd={prog[-1]:.0f}")
    assert obs.shape[1] == OBS_DIM

    # critic targets: discounted returns of approx. worker reward (scaled /15)
    rew = np.zeros(len(act), dtype=np.float32)
    rew[1:] = 1.5 * np.diff(prog) - 0.01
    rew[-1] += 200.0 + (150.0 - 15.642) * 10.0  # finish bonus (worker formula, maxFrames=150s)
    rew = np.clip(rew / 15.0, -25, 25)
    gamma = 0.995
    rets = np.zeros(len(act), dtype=np.float32); run = 0.0
    for t in reversed(range(len(act))):
        run = rew[t] + gamma * run; rets[t] = run

    obs_rms = RunningMeanStd((OBS_DIM,)); obs_rms.update(obs)
    ret_rms = RunningMeanStd(()); ret_rms.update(rets)
    x = torch.from_numpy(obs_rms.normalize(obs).astype(np.float32))
    y = torch.from_numpy(act); v = torch.from_numpy(rets)

    model = ActorCritic(OBS_DIM, NUM_ACTIONS, hidden_dim=a.hidden_dim, use_layer_norm=True, activation="silu")
    opt = torch.optim.AdamW(model.parameters(), lr=a.lr, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=a.epochs, eta_min=5e-5)
    n = len(act)
    for ep in range(1, a.epochs + 1):
        model.train(); perm = torch.randperm(n); tot = cor = 0
        for s in range(0, n, a.batch_size):
            idx = perm[s:s+a.batch_size]
            bx = x[idx] + torch.randn_like(x[idx]) * 0.03
            logits = model.actor(bx); vals = model.critic(bx).squeeze(-1)
            loss = F.cross_entropy(logits, y[idx], label_smoothing=0.02) + 0.05 * F.mse_loss(vals, v[idx])
            opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(model.parameters(), 1.0); opt.step()
            tot += float(loss.item()) * len(idx); cor += int((logits.argmax(-1) == y[idx]).sum())
        sched.step()
        if ep % 40 == 0 or ep == a.epochs:
            print(f"[BC ep {ep}/{a.epochs}] loss={tot/n:.4f} acc={100*cor/n:.1f}%")

    out = Path(a.out); out.parent.mkdir(parents=True, exist_ok=True)
    cfg = Cfg(hidden_dim=a.hidden_dim, substeps=10)
    torch.save({
        "model_state_dict": model.state_dict(),
        "optimizer_state_dict": opt.state_dict(),
        "obs_rms": obs_rms.state_dict(), "ret_rms": ret_rms.state_dict(),
        "global_step": 0, "best_finish_frames": None,
        "best_progress_m": float(prog[-1]), "config": asdict(cfg),
    }, out)
    print(f"saved {out}")


if __name__ == "__main__":
    main()
