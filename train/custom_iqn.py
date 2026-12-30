"""Risk-Seeking Dueling IQN for the custom track (Frigid Tombs), adapted from
train/iqn.py (official env, OBS_DIM=91) to env/custom_env.py (OBS_DIM=66,
36 rays, substeps=10ms, reward v3 pace in sim/worker_server_custom.mjs).

Reuses IQNNetwork / ReplayBuffer / quantile_huber_loss from train.iqn.
Differences vs train/iqn.py:
- CustomVecEnv + route file; reward comes from the custom worker (pace 25 +
  scaled crash), scaled by --reward-scale before entering the buffer.
- Prefix curriculum identical to train/custom_ppo.py: WR toggles resets
  (--wr-replay/--wr-prefix-prob, biased to later lap) + own-best prefix
  (--prefix-prob), both annealed to *_end after 10 finishes.
- --seed-replays seeds the buffer by replaying demo replays (majority action
  per 10ms) in a 1-env CustomVecEnv + DQfD margin warmstart, as upstream.
- metrics.jsonl/status.json/best_agent.replay use the same fields as
  custom_ppo.py so the web page/watchdog work unchanged (plus eps/loss;
  entropy/kl/vloss are null). Checkpoints latest/best_model.pt; resume
  restores net/target/optimizer/obs_rms/step/PB (replay buffer NOT saved).
- torch threads=1 (PPO speedup finding: tiny matrices, thread contention).

Usage:
  .venv/bin/python train/custom_iqn.py --track ../inputs2/newmap.track \
      --route ../inputs2/route_frigid_rl.json --run-dir runs/frigid_iqn \
      --num-envs 4 --substeps 10 --total-steps 5000000 \
      --wr-replay ../inputs2/frigid_tombs_21027.replay \
      --seed-replays ../inputs2/frigid_tombs_21027.replay
  .venv/bin/python train/custom_iqn.py --eval-only runs/frigid_iqn/best_model.pt
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np
import torch
from torch import nn

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from env.custom_env import NUM_ACTIONS, OBS_DIM, CustomVecEnv
from train.custom_ppo import decode_replay_toggles
from train.iqn import IQNNetwork, ReplayBuffer, quantile_huber_loss
from train.model import RunningMeanStd

_REPO_ROOT = Path(__file__).resolve().parent.parent


@dataclass
class Cfg:
    track: str = str(_REPO_ROOT / "vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track")
    route: str = str(_REPO_ROOT / "route.json")
    run_dir: str = "runs/frigid_iqn"
    num_envs: int = 4
    substeps: int = 10
    max_frames: int = 150000
    total_steps: int = 5_000_000
    hidden_dim: int = 192
    num_cosines: int = 64
    num_quantiles: int = 16
    num_target_quantiles: int = 16
    num_eval_quantiles: int = 16
    risk_tau_min: float = 0.5
    risk_tau_max: float = 1.0
    n_step: int = 5
    gamma: float = 0.999
    kappa: float = 1.0
    lr: float = 3e-4
    batch_size: int = 128
    buffer_size: int = 400_000
    learning_starts: int = 2000
    gradient_steps: int = 1  # per vec step (num_envs env steps)
    tau_polyak: float = 0.005
    max_grad_norm: float = 10.0
    eps_start: float = 0.3
    eps_end: float = 0.02
    eps_decay_steps: int = 400_000
    seed: int = 42
    resume: str | None = None
    log_interval: int = 2000
    save_every: int = 10_000
    reward_scale: float = 0.02
    wr_replay: str | None = None
    wr_prefix_prob: float = 0.25
    wr_prefix_prob_end: float = 0.1
    prefix_prob: float = 0.25
    prefix_prob_end: float = 0.1
    seed_replays: str | None = None
    seed_copies: int = 20
    warmstart_steps: int = 1000
    warmstart_margin: float = 0.8


def save_ckpt(path, online, target, opt, obs_rms, step, best_ff, best_prog, cfg):
    path.parent.mkdir(parents=True, exist_ok=True)
    torch.save({
        "algo": "custom_iqn",
        "model_state_dict": online.state_dict(),
        "target_state_dict": target.state_dict(),
        "optimizer_state_dict": opt.state_dict(),
        "obs_rms": obs_rms.state_dict(),
        "global_step": step,
        "best_finish_frames": best_ff,
        "best_progress_m": best_prog,
        "config": asdict(cfg),
    }, path)


def _epsilon(cfg, step):
    frac = min(1.0, step / max(1, cfg.eps_decay_steps))
    return cfg.eps_start + (cfg.eps_end - cfg.eps_start) * frac


def _grad_step(cfg, online, target, opt, buf, obs_rms, margin_actions=False):
    obs_b, act_b, rew_b, next_b, done_b, gamma_b = buf.sample(cfg.batch_size, obs_rms, torch.device("cpu"))
    with torch.no_grad():
        next_q = online.q_values(next_b, num_quantiles=cfg.num_eval_quantiles,
                                  tau_min=cfg.risk_tau_min, tau_max=cfg.risk_tau_max)
        next_act = next_q.argmax(dim=-1)
        target_q, _ = target(next_b, num_quantiles=cfg.num_target_quantiles)
        target_z = target_q.gather(2, next_act.view(-1, 1, 1).expand(
            cfg.batch_size, cfg.num_target_quantiles, 1)).squeeze(2)
        targets = rew_b.unsqueeze(1) + (1.0 - done_b.unsqueeze(1)) * gamma_b.unsqueeze(1) * target_z
    pred_all, tau = online(obs_b, num_quantiles=cfg.num_quantiles)
    pred_z = pred_all.gather(2, act_b.view(-1, 1, 1).expand(
        cfg.batch_size, cfg.num_quantiles, 1)).squeeze(2)
    loss = quantile_huber_loss(pred_z, targets, tau, kappa=cfg.kappa)
    if margin_actions:  # DQfD large-margin supervised loss (demo actions)
        q_mean = pred_all.mean(dim=1)
        margin = torch.full_like(q_mean, cfg.warmstart_margin)
        margin.scatter_(1, act_b.unsqueeze(1), 0.0)
        q_demo = q_mean.gather(1, act_b.unsqueeze(1)).squeeze(1)
        loss = loss + ((q_mean + margin).max(dim=1).values - q_demo).mean()
    opt.zero_grad(); loss.backward()
    nn.utils.clip_grad_norm_(online.parameters(), cfg.max_grad_norm)
    opt.step()
    for p, tp in zip(online.parameters(), target.parameters()):
        tp.data.lerp_(p.data, cfg.tau_polyak)
    return float(loss.item())


def _seed_buffer(cfg, buf, obs_rms):
    from train.bc_pretrain import _majority_action
    seed_env = CustomVecEnv(num_envs=1, track_path=cfg.track, route_path=cfg.route,
                            substeps=cfg.substeps, max_frames=cfg.max_frames)
    best_actions: list[int] = []
    try:
        for sp in [Path(s.strip()) for s in cfg.seed_replays.split(",") if s.strip()]:
            toggles = decode_replay_toggles(sp.read_text().strip())
            obs_cur = seed_env.reset()[0]
            trans, acts, f_cur, fin = [], [], 0, None
            while f_cur < cfg.max_frames:
                act = _majority_action(toggles, f_cur, cfg.substeps)
                nxt, rew, term, trunc, infos = seed_env.step(np.array([act]))
                done = bool(term[0] or trunc[0])
                trans.append((obs_cur.copy(), act, float(rew[0]) * cfg.reward_scale,
                              nxt[0].copy(), done))
                acts.append(act); obs_cur = nxt[0]; f_cur += cfg.substeps
                if infos[0].get("has_finished"):
                    fin = infos[0].get("finish_frames")
                if done:
                    break
            if trans:
                obs_rms.update(np.stack([t[0] for t in trans]))
                for _ in range(max(1, cfg.seed_copies)):
                    buf.add_episode(trans)
                if not best_actions:
                    best_actions = acts
                print(f"  seeded buffer from {sp.name}: {len(trans)} steps "
                      f"({'%.3fs' % (fin / 1000) if fin else 'DNF'}) x{cfg.seed_copies}", flush=True)
    finally:
        seed_env.close()
    return best_actions


def train(cfg: Cfg) -> dict:
    np.random.seed(cfg.seed); torch.manual_seed(cfg.seed)
    torch.set_num_threads(1); torch.set_num_interop_threads(1)
    run_dir = Path(cfg.run_dir); replay_dir = run_dir / "replays"
    run_dir.mkdir(parents=True, exist_ok=True); replay_dir.mkdir(exist_ok=True)
    metrics_path = run_dir / "metrics.jsonl"
    route_total_m = float(json.loads(Path(cfg.route).read_text()).get("totalLength", 0) or 0)

    online = IQNNetwork(OBS_DIM, NUM_ACTIONS, cfg.hidden_dim, cfg.num_cosines)
    target = IQNNetwork(OBS_DIM, NUM_ACTIONS, cfg.hidden_dim, cfg.num_cosines)
    target.load_state_dict(online.state_dict()); target.eval()
    opt = torch.optim.Adam(online.parameters(), lr=cfg.lr, fused=True)
    obs_rms = RunningMeanStd((OBS_DIM,))
    buf = ReplayBuffer(cfg.buffer_size, OBS_DIM, cfg.num_envs, cfg.n_step, cfg.gamma)

    global_step, best_ff, best_prog = 0, None, 0.0
    if cfg.resume:
        ckpt = torch.load(cfg.resume, map_location="cpu", weights_only=False)
        online.load_state_dict(ckpt["model_state_dict"])
        target.load_state_dict(ckpt.get("target_state_dict", ckpt["model_state_dict"]))
        opt.load_state_dict(ckpt["optimizer_state_dict"])
        for g in opt.param_groups: g["fused"] = True
        obs_rms.load_state_dict(ckpt["obs_rms"])
        global_step = int(ckpt.get("global_step", 0))
        best_ff = ckpt.get("best_finish_frames"); best_prog = float(ckpt.get("best_progress_m", 0.0))
        print(f"resumed {cfg.resume} @ step={global_step:,} best_prog={best_prog:.1f}m "
              f"best_finish={best_ff} (buffer vazio: re-seed via --seed-replays se quiser)", flush=True)

    wr_toggles, wr_max_frame = None, 0
    if cfg.wr_replay:
        wr_toggles = decode_replay_toggles(Path(cfg.wr_replay).read_text().strip())
        wr_max_frame = max((max(v) if v else 0) for v in wr_toggles.values())
        print(f"WR frontier resets loaded: {cfg.wr_replay} max_toggle_frame={wr_max_frame}", flush=True)

    best_full_actions: list[int] = []
    if cfg.seed_replays and not cfg.resume:
        best_full_actions = _seed_buffer(cfg, buf, obs_rms)
        if cfg.warmstart_steps > 0 and len(buf) >= cfg.batch_size:
            losses = [_grad_step(cfg, online, target, opt, buf, obs_rms, margin_actions=True)
                      for _ in range(cfg.warmstart_steps)]
            target.load_state_dict(online.state_dict())
            print(f"  warmstart done ({cfg.warmstart_steps} steps, buf={len(buf):,}, "
                  f"final_loss={np.mean(losses[-50:]):.4f})", flush=True)

    vec = CustomVecEnv(num_envs=cfg.num_envs, track_path=cfg.track, route_path=cfg.route,
                       substeps=cfg.substeps, max_frames=cfg.max_frames,
                       capture_finish_replay=True)
    raw_obs = vec.reset(); obs_rms.update(raw_obs)
    ep_returns = np.zeros(cfg.num_envs)
    env_actions: list[list[int]] = [[] for _ in range(cfg.num_envs)]
    best_full_prog = best_prog; saved_best_prog = best_prog
    total_finishes = 0
    recent_ret, recent_prog, recent_cp, recent_loss = [], [], [], []
    interval_fin = 0
    next_log = global_step + cfg.log_interval
    next_save = global_step + cfg.save_every
    t_start = time.perf_counter(); step0 = global_step

    def anneal(p, p_end):
        return p_end if total_finishes >= 10 else p - (p - p_end) * (total_finishes / 10.0)

    def sample_prefix(_idx):
        if wr_toggles is not None and np.random.random() < anneal(cfg.wr_prefix_prob, cfg.wr_prefix_prob_end):
            until = int((np.random.random() ** 0.5) * wr_max_frame)
            return ("toggles", wr_toggles, max(1, until))
        if len(best_full_actions) < 10 or np.random.random() >= anneal(cfg.prefix_prob, cfg.prefix_prob_end):
            return None
        lo = max(1, int(0.20 * len(best_full_actions)))
        hi = max(lo, int(0.85 * len(best_full_actions)))
        return best_full_actions[:int(np.random.randint(lo, hi + 1))]

    try:
        while global_step < cfg.total_steps:
            eps = _epsilon(cfg, global_step)
            if global_step < cfg.learning_starts and len(buf) < cfg.batch_size:
                act_np = np.random.randint(0, NUM_ACTIONS, size=cfg.num_envs, dtype=np.int64)
            else:
                with torch.no_grad():
                    act_np = online.select_action(
                        torch.as_tensor(obs_rms.normalize(raw_obs)),
                        num_quantiles=cfg.num_eval_quantiles,
                        tau_min=cfg.risk_tau_min, tau_max=cfg.risk_tau_max).numpy()
                mask = np.random.random(cfg.num_envs) < eps
                if mask.any():
                    act_np[mask] = np.random.randint(0, NUM_ACTIONS, size=int(mask.sum()))
            for i in range(cfg.num_envs):
                if not vec.is_prefix[i]:
                    env_actions[i].append(int(act_np[i]))
            next_obs, rewards, terms, truncs, infos = vec.step(act_np, prefix_sampler=sample_prefix)
            obs_rms.update(next_obs)
            dones = np.logical_or(terms, truncs)
            buf.add_batch(raw_obs, act_np, rewards * cfg.reward_scale, next_obs, dones)
            raw_obs = next_obs; global_step += cfg.num_envs; ep_returns += rewards

            for i in range(cfg.num_envs):
                info, is_pref = infos[i], bool(infos[i].get("is_prefix", False))
                prog = float(info["max_progress_m"])
                if not is_pref:
                    best_prog = max(best_prog, prog)
                if dones[i]:
                    recent_ret.append(float(ep_returns[i])); recent_prog.append(prog)
                    recent_cp.append(int(info["checkpoint"])); ep_returns[i] = 0.0
                    if not is_pref:
                        if prog > best_full_prog:
                            best_full_prog = prog; best_full_actions = list(env_actions[i])
                        if info["has_finished"] and info["finish_frames"] is not None:
                            interval_fin += 1; total_finishes += 1
                            ff = int(info["finish_frames"])
                            if best_ff is None or ff < best_ff:
                                best_ff = ff; best_full_actions = list(env_actions[i])
                                replay_str = info.get("replay", "")
                                if replay_str:
                                    (replay_dir / f"pb_{ff/1000:.3f}s_step{global_step}.replay").write_text(replay_str)
                                    (run_dir / "best_agent.replay").write_text(replay_str)
                                save_ckpt(run_dir / "best_model.pt", online, target, opt,
                                          obs_rms, global_step, best_ff, best_prog, cfg)
                                print(f"NEW PB {ff/1000:.3f}s @ step {global_step:,}", flush=True)
                    env_actions[i] = []

            if global_step >= cfg.learning_starts and len(buf) >= cfg.batch_size:
                for _ in range(cfg.gradient_steps):
                    recent_loss.append(_grad_step(cfg, online, target, opt, buf, obs_rms))

            if best_ff is None and best_prog > saved_best_prog:
                saved_best_prog = best_prog
                save_ckpt(run_dir / "best_model.pt", online, target, opt,
                          obs_rms, global_step, best_ff, best_prog, cfg)

            if global_step >= next_log or global_step >= cfg.total_steps:
                sps = (global_step - step0) / max(time.perf_counter() - t_start, 1e-6)
                rec = {"ts": round(time.time(), 1), "step": global_step, "sps": round(sps, 1),
                       "route_total_m": round(route_total_m, 1),
                       "best_progress_pct": round(100.0 * best_prog / route_total_m, 2) if route_total_m else None,
                       "best_finish_frames": best_ff,
                       "mean_ep_return": round(float(np.mean(recent_ret)) if recent_ret else 0.0, 2),
                       "mean_max_prog_m": round(float(np.mean(recent_prog)) if recent_prog else 0.0, 1),
                       "best_progress_m": round(best_prog, 1),
                       "max_cp": max(recent_cp) if recent_cp else 0,
                       "update_finishes": interval_fin, "total_finishes": total_finishes,
                       "best_finish_s": None if best_ff is None else round(best_ff / 1000, 3),
                       "entropy": None, "kl": None, "vloss": None,
                       "eps": round(eps, 4),
                       "loss": round(float(np.mean(recent_loss)) if recent_loss else 0.0, 4),
                       "buffer": len(buf)}
                with metrics_path.open("a") as f:
                    f.write(json.dumps(rec) + "\n")
                (run_dir / "status.json").write_text(json.dumps(
                    {**rec, "track": str(cfg.track), "total_steps": cfg.total_steps,
                     "num_updates": None, "wr_replay": cfg.wr_replay, "algo": "iqn"}))
                pb = f"{best_ff/1000:.3f}s" if best_ff is not None else "--"
                print(f"[step {global_step:,}/{cfg.total_steps:,}] sps={sps:.0f} eps={eps:.3f} "
                      f"loss={rec['loss']:.3f} ret={rec['mean_ep_return']:.1f} "
                      f"prog={rec['mean_max_prog_m']:.0f}m best={best_prog:.0f}m "
                      f"fin={total_finishes} PB={pb} buf={len(buf):,}", flush=True)
                recent_ret.clear(); recent_prog.clear(); recent_cp.clear(); recent_loss.clear()
                interval_fin = 0; next_log += cfg.log_interval

            if global_step >= next_save or global_step >= cfg.total_steps:
                save_ckpt(run_dir / "latest_model.pt", online, target, opt,
                          obs_rms, global_step, best_ff, best_prog, cfg)
                next_save += cfg.save_every
        return {"global_step": global_step, "best_progress_m": best_prog,
                "best_finish_frames": best_ff, "total_finishes": total_finishes}
    finally:
        vec.close()


def evaluate(ckpt_path, track=None, route=None, replay_out=None):
    ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=False)
    c = ckpt.get("config", {})
    net = IQNNetwork(OBS_DIM, NUM_ACTIONS, int(c.get("hidden_dim", 256)), int(c.get("num_cosines", 64)))
    net.load_state_dict(ckpt["model_state_dict"]); net.eval()
    obs_rms = RunningMeanStd((OBS_DIM,)); obs_rms.load_state_dict(ckpt["obs_rms"])
    vec = CustomVecEnv(num_envs=1, track_path=track or c["track"], route_path=route or c["route"],
                       substeps=int(c.get("substeps", 10)), max_frames=int(c.get("max_frames", 150000)))
    try:
        obs = vec.reset(); total_rew, steps, info = 0.0, 0, {}
        while True:
            with torch.no_grad():
                act = net.select_action(torch.as_tensor(obs_rms.normalize(obs)),
                                        num_quantiles=int(c.get("num_eval_quantiles", 32)),
                                        tau_min=float(c.get("risk_tau_min", 0.5)),
                                        tau_max=float(c.get("risk_tau_max", 1.0))).numpy()
            obs, rew, term, trunc, infos = vec.step(act)
            total_rew += float(rew[0]); steps += 1; info = infos[0]
            if term[0] or trunc[0]:
                break
        replay = vec.export_replay(0)
        if replay_out:
            Path(replay_out).write_text(replay)
        return {"steps": steps, "has_finished": bool(info.get("has_finished")),
                "finish_frames": info.get("finish_frames"),
                "max_progress_m": float(info.get("max_progress_m", 0)),
                "total_reward": total_rew, "replay_len": len(replay)}
    finally:
        vec.close()


def main():
    p = argparse.ArgumentParser(description="Risk-Seeking IQN on custom track")
    d = Cfg()
    for name, typ in [("track", str), ("route", str), ("run-dir", str), ("num-envs", int),
                      ("substeps", int), ("max-frames", int), ("total-steps", int),
                      ("hidden-dim", int), ("n-step", int), ("gamma", float), ("lr", float),
                      ("batch-size", int), ("buffer-size", int), ("learning-starts", int),
                      ("gradient-steps", int), ("eps-start", float), ("eps-end", float),
                      ("eps-decay-steps", int), ("seed", int), ("resume", str),
                      ("log-interval", int), ("save-every", int), ("reward-scale", float),
                      ("wr-replay", str), ("wr-prefix-prob", float), ("prefix-prob", float),
                      ("seed-replays", str), ("seed-copies", int), ("warmstart-steps", int)]:
        p.add_argument(f"--{name}", type=typ, default=getattr(d, name.replace("-", "_")))
    p.add_argument("--eval-only", default=None)
    p.add_argument("--replay-out", default=None)
    a = p.parse_args()
    if a.eval_only:
        r = evaluate(a.eval_only, replay_out=a.replay_out)
        fin = f"{r['finish_frames']/1000:.3f}s" if r["finish_frames"] else "DNF"
        print(f"IQN eval: finish={fin} prog={r['max_progress_m']:.1f}m steps={r['steps']} "
              f"return={r['total_reward']:.1f} replay_len={r['replay_len']}")
        return
    kw = {k: v for k, v in vars(a).items() if k not in ("eval_only", "replay_out")}
    print(train(Cfg(**kw)))


if __name__ == "__main__":
    main()
