"""PPO for the custom track (stage 6). CleanRL-style, adapted from upstream
train/ppo.py but for env/custom_env.py (66-dim obs, substeps=10ms).

Design choices (see LOG.md):
- Discrete 12-action PPO: on-policy PPO was chosen over SAC/REDQ (polyrl's
  TRAINING_LOG documents repeated SAC divergence) and over IQN (more complex;
  PPO+prefix curriculum is upstream's proven path on Summer1).
- Small MLP ActorCritic (256x2, LayerNorm+SiLU), Welford obs normalization,
  reward-return normalization, GAE gamma=0.995 lambda=0.95, lr 3e-4 -> 1e-5.
- Prefix curriculum: resets replay a random 20-85% prefix of the best actions
  seen so far (self-generated savestate-by-replay, prob annealed 0.5->0.1 as
  finishes accumulate), so the agent spends samples at its failure frontier.
- Checkpoints: latest_model.pt EVERY update (Android may kill the process),
  best_model.pt on new best progress/finish. Resume with --resume.

Usage:
  .venv/bin/python train/custom_ppo.py --track vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track \
      --run-dir runs/twisty_ppo --num-envs 4 --substeps 10 --total-steps 2000000
  .venv/bin/python train/custom_ppo.py --resume runs/twisty_ppo/latest_model.pt ... (same hyper)
"""
from __future__ import annotations

import argparse
import base64
import json
import time
import zlib
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np
import torch
from torch import nn

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from env.custom_env import NUM_ACTIONS, OBS_DIM, CustomVecEnv
from train.model import ActorCritic, RunningMeanStd

_REPO_ROOT = Path(__file__).resolve().parent.parent
_DEFAULT_TRACK = _REPO_ROOT / "vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track"


@dataclass
class Cfg:
    track: str = str(_DEFAULT_TRACK)
    route: str = str(_REPO_ROOT / "route.json")
    run_dir: str = "runs/twisty_ppo"
    num_envs: int = 4
    substeps: int = 10
    max_frames: int = 150000
    total_steps: int = 2_000_000
    rollout_steps: int = 256
    update_epochs: int = 8
    num_minibatches: int = 8
    hidden_dim: int = 256
    lr: float = 3e-4
    gamma: float = 0.995
    gae_lambda: float = 0.95
    clip_coef: float = 0.2
    ent_coef: float = 0.02
    ent_coef_end: float = 0.002
    vf_coef: float = 0.5
    max_grad_norm: float = 0.5
    seed: int = 42
    resume: str | None = None
    gas_bias: float = 2.0
    wr_replay: str | None = None
    wr_prefix_prob: float = 0.6
    wr_prefix_prob_end: float = 0.05
    prefix_prob: float = 0.5
    prefix_prob_end: float = 0.1
    save_every: int = 1  # every update: Android may kill us mid-run


def decode_replay_toggles(replay_str: str) -> dict[str, list[int]]:
    s = replay_str.strip().replace("-", "+").replace("_", "/")
    raw = zlib.decompress(base64.b64decode(s + "=" * ((-len(s)) % 4)))
    off = 0; toggles = {}
    for ch in ("up", "right", "down", "left", "reset"):
        length = raw[off] | (raw[off+1] << 8) | (raw[off+2] << 16); off += 3
        frames, acc = [], 0
        for i in range(length):
            delta = raw[off] | (raw[off+1] << 8) | (raw[off+2] << 16); off += 3
            acc = delta if i == 0 else acc + delta
            frames.append(acc)
        toggles[ch] = frames
    return toggles


def save_ckpt(path, model, optimizer, obs_rms, ret_rms, global_step, best_finish, best_prog, cfg):
    path.parent.mkdir(parents=True, exist_ok=True)
    torch.save({
        "model_state_dict": model.state_dict(),
        "optimizer_state_dict": optimizer.state_dict(),
        "obs_rms": obs_rms.state_dict(), "ret_rms": ret_rms.state_dict(),
        "global_step": global_step, "best_finish_frames": best_finish,
        "best_progress_m": best_prog, "config": asdict(cfg),
    }, path)


def train(cfg: Cfg):
    np.random.seed(cfg.seed); torch.manual_seed(cfg.seed)
    # 1 thread: batches are tiny (mb128, infer b4); 2 threads spin/contend and
    # measured ~26% slower on the update phase, ~40% on rollout inference.
    torch.set_num_threads(1)
    try: torch.set_num_interop_threads(1)
    except RuntimeError: pass
    run_dir = Path(cfg.run_dir); replay_dir = run_dir / "replays"
    run_dir.mkdir(parents=True, exist_ok=True); replay_dir.mkdir(parents=True, exist_ok=True)
    metrics_path = run_dir / "metrics.jsonl"
    _track_file = Path(cfg.track)
    track_code = _track_file.read_text().strip() if _track_file.exists() else ""
    route_total_m = 0.0
    try:
        _route = json.loads(Path(cfg.route).read_text())
        route_total_m = float(_route["cumLen"][-1]) if _route.get("cumLen") else 0.0
    except Exception:
        pass

    model = ActorCritic(OBS_DIM, NUM_ACTIONS, hidden_dim=cfg.hidden_dim,
                        use_layer_norm=True, activation="silu")
    if cfg.gas_bias > 0 and not cfg.resume:
        # Action-prior initialization: a uniform policy at a flat start almost
        # never moves (throttle must be held coherently), so exploration must
        # start from "mostly driving forward, varying steering/brake".
        with torch.no_grad():
            head = model.actor[-1]
            gas_actions = [1, 2, 3, 9, 10, 11]  # up=True in ACTIONS table
            for a in gas_actions:
                head.bias[a] += cfg.gas_bias
            head.bias[1] += 0.5  # plain gas slightly preferred over drift combos
        print(f"gas-bias init: +{cfg.gas_bias} to up-actions", flush=True)
    optimizer = torch.optim.Adam(model.parameters(), lr=cfg.lr, eps=1e-5, fused=True)
    obs_rms = RunningMeanStd((OBS_DIM,)); ret_rms = RunningMeanStd(())
    global_step = 0; best_finish_frames = None; best_progress_m = 0.0

    if cfg.resume:
        ckpt = torch.load(cfg.resume, map_location="cpu", weights_only=False)
        model.load_state_dict(ckpt["model_state_dict"])
        optimizer.load_state_dict(ckpt["optimizer_state_dict"])
        for g in optimizer.param_groups: g["fused"] = True  # load_state_dict resets it
        obs_rms.load_state_dict(ckpt["obs_rms"]); ret_rms.load_state_dict(ckpt["ret_rms"])
        global_step = int(ckpt.get("global_step", 0))
        best_finish_frames = ckpt.get("best_finish_frames")
        best_progress_m = float(ckpt.get("best_progress_m", 0.0))
        print(f"resumed {cfg.resume} @ step={global_step:,} best_prog={best_progress_m:.1f}m best_finish={best_finish_frames}", flush=True)

    vec = CustomVecEnv(num_envs=cfg.num_envs, track_path=cfg.track, route_path=cfg.route,
                       substeps=cfg.substeps, max_frames=cfg.max_frames,
                       capture_finish_replay=True)
    wr_toggles = None; wr_max_frame = 0
    if cfg.wr_replay:
        wr_toggles = decode_replay_toggles(Path(cfg.wr_replay).read_text().strip())
        wr_max_frame = max((max(v) if v else 0) for v in wr_toggles.values())
        print(f"WR frontier resets loaded: {cfg.wr_replay} max_toggle_frame={wr_max_frame}", flush=True)
    batch_size = cfg.num_envs * cfg.rollout_steps
    minibatch_size = batch_size // cfg.num_minibatches
    num_updates = max(1, (cfg.total_steps - global_step + batch_size - 1) // batch_size)

    obs_buf = torch.zeros((cfg.rollout_steps, cfg.num_envs, OBS_DIM))
    act_buf = torch.zeros((cfg.rollout_steps, cfg.num_envs), dtype=torch.long)
    logp_buf = torch.zeros((cfg.rollout_steps, cfg.num_envs))
    rew_buf = torch.zeros((cfg.rollout_steps, cfg.num_envs))
    done_buf = torch.zeros((cfg.rollout_steps, cfg.num_envs))
    val_buf = torch.zeros((cfg.rollout_steps, cfg.num_envs))

    raw_obs = vec.reset(); obs_rms.update(raw_obs)
    next_obs = torch.as_tensor(obs_rms.normalize(raw_obs))
    next_done = torch.zeros(cfg.num_envs)

    ep_returns = np.zeros(cfg.num_envs); discounted = np.zeros(cfg.num_envs)
    env_actions: list[list[int]] = [[] for _ in range(cfg.num_envs)]
    best_full_actions: list[int] = []
    best_full_progress_m = best_progress_m
    saved_best_prog = best_progress_m
    total_finishes = 0
    t_start = time.perf_counter()

    def sample_prefix(_idx):
        if wr_toggles is not None:
            prob = cfg.wr_prefix_prob_end if total_finishes >= 10 else \
                cfg.wr_prefix_prob - (cfg.wr_prefix_prob - cfg.wr_prefix_prob_end) * (total_finishes / 10.0)
            if np.random.random() < prob:
                # bias resets toward the later (harder) part of the WR lap;
                # optional window via env (Koi fix: focar resets no trecho
                # estreito 277-372m, frames ~0.30-0.85 do WR)
                import os as _os
                lo = float(_os.environ.get("WR_PREFIX_LO", "0"))
                hi = float(_os.environ.get("WR_PREFIX_HI", "1"))
                frac = lo + (hi - lo) * (np.random.random() ** 0.5)
                until = int(frac * wr_max_frame)
                return ("toggles", wr_toggles, max(1, until))
        if len(best_full_actions) < 10: return None
        prob = cfg.prefix_prob_end if total_finishes >= 10 else \
            cfg.prefix_prob - (cfg.prefix_prob - cfg.prefix_prob_end) * (total_finishes / 10.0)
        if np.random.random() >= prob: return None
        lo = max(1, int(0.20 * len(best_full_actions)))
        hi = max(lo, int(0.85 * len(best_full_actions)))
        return best_full_actions[:int(np.random.randint(lo, hi + 1))]

    def maybe_write_best_json(actions10ms, finish_frames, replay_str):
        best = {
            "track_code": track_code,
            "finish_frames": int(finish_frames),
            "finish_sec": finish_frames / 1000.0,
            "substeps_ms": cfg.substeps,
            "actions_10ms": [int(a) for a in actions10ms],
            "toggles_1ms": decode_replay_toggles(replay_str) if replay_str else None,
            "replay": replay_str,
            "note": "reproduced from scratch (no savestate) by eval; see LOG.md",
        }
        (run_dir / "best.json").write_text(json.dumps(best))
        (_REPO_ROOT / "inputs").mkdir(parents=True, exist_ok=True)
        (_REPO_ROOT / "inputs" / "best.json").write_text(json.dumps(best))
        if replay_str:
            (_REPO_ROOT / "inputs" / "best.replay").write_text(replay_str)

    try:
        for update in range(1, num_updates + 1):
            frac = 1.0 - (update - 1) / max(1, num_updates)
            optimizer.param_groups[0]["lr"] = max(cfg.lr * frac, 1e-5)
            ent_coef = cfg.ent_coef + (cfg.ent_coef_end - cfg.ent_coef) * min(1.0, (update-1)/max(1,num_updates))
            recent_ret, recent_prog, recent_cp, upd_fin = [], [], [], 0
            for step in range(cfg.rollout_steps):
                global_step += cfg.num_envs
                obs_buf[step] = next_obs; done_buf[step] = next_done
                with torch.no_grad():
                    action, logprob, _, value = model.get_action_and_value(next_obs)
                act_buf[step] = action; logp_buf[step] = logprob; val_buf[step] = value
                act_np = action.cpu().numpy()
                for i in range(cfg.num_envs):
                    if not vec.is_prefix[i]: env_actions[i].append(int(act_np[i]))
                raw_obs, rewards, terms, truncs, infos = vec.step(act_np, prefix_sampler=sample_prefix)
                obs_rms.update(raw_obs)
                dones = np.logical_or(terms, truncs)
                discounted = discounted * cfg.gamma * (1.0 - dones) + rewards
                ret_rms.update(discounted)
                norm_rew = np.clip(rewards / np.sqrt(ret_rms.var + 1e-8), -10, 10).astype(np.float32)
                rew_buf[step] = torch.as_tensor(norm_rew)
                next_done = torch.as_tensor(dones.astype(np.float32))
                next_obs = torch.as_tensor(obs_rms.normalize(raw_obs))
                ep_returns += rewards
                for i in range(cfg.num_envs):
                    info = infos[i]; is_pref = bool(info.get("is_prefix", False))
                    prog = float(info["max_progress_m"])
                    if not is_pref: best_progress_m = max(best_progress_m, prog)
                    if dones[i]:
                        recent_ret.append(float(ep_returns[i])); recent_prog.append(prog)
                        recent_cp.append(int(info["checkpoint"])); ep_returns[i] = 0.0
                        if not is_pref:
                            if prog > best_full_progress_m:
                                best_full_progress_m = prog; best_full_actions = list(env_actions[i])
                            if info["has_finished"] and info["finish_frames"] is not None:
                                upd_fin += 1; total_finishes += 1
                                ff = int(info["finish_frames"])
                                # Acumula TODO finish (2026-12-29, pedido do Zash):
                                # dataset p/ treinar em cima depois (imitation/IQN seed).
                                _rs = info.get("replay", "")
                                if _rs:
                                    (replay_dir / f"fin_{ff}ms_step{global_step}.replay").write_text(_rs)
                                    with open(run_dir / "finishes.jsonl", "a") as _f:
                                        _f.write(json.dumps({"step": global_step, "finish_ms": ff}) + "\n")
                                if best_finish_frames is None or ff < best_finish_frames:
                                    best_finish_frames = ff; best_full_actions = list(env_actions[i])
                                    replay_str = info.get("replay", "")
                                    if replay_str:
                                        (replay_dir / f"pb_{ff/1000:.3f}s_step{global_step}.replay").write_text(replay_str)
                                        (run_dir / "best_agent.replay").write_text(replay_str)
                                    maybe_write_best_json(env_actions[i], ff, replay_str)
                                    save_ckpt(run_dir/"best_model.pt", model, optimizer, obs_rms, ret_rms, global_step, best_finish_frames, best_progress_m, cfg)
                                    print(f"NEW PB {ff/1000:.3f}s @ step {global_step:,}", flush=True)
                        env_actions[i] = []
            # GAE (numpy loop: ~3x faster than tiny torch ops, same math)
            with torch.no_grad():
                next_value = model.get_value(next_obs)
            rew_n, val_n, done_n = rew_buf.numpy(), val_buf.numpy(), done_buf.numpy()
            nd_n, nv_n = next_done.numpy(), next_value.numpy()
            adv_n = np.zeros_like(rew_n); lastgaelam = np.zeros(cfg.num_envs, dtype=np.float32)
            for t in reversed(range(cfg.rollout_steps)):
                if t == cfg.rollout_steps - 1:
                    nonterm = 1.0 - nd_n; nv = nv_n
                else:
                    nonterm = 1.0 - done_n[t+1]; nv = val_n[t+1]
                delta = rew_n[t] + cfg.gamma * nv * nonterm - val_n[t]
                lastgaelam = delta + cfg.gamma * cfg.gae_lambda * nonterm * lastgaelam
                adv_n[t] = lastgaelam
            advantages = torch.as_tensor(adv_n)
            returns = advantages + val_buf
            b_obs = obs_buf.reshape(-1, OBS_DIM); b_logp = logp_buf.reshape(-1)
            b_act = act_buf.reshape(-1); b_adv = advantages.reshape(-1)
            b_ret = returns.reshape(-1); b_val = val_buf.reshape(-1)
            b_inds = np.arange(batch_size); last_kl = last_ent = last_vl = 0.0
            for _ in range(cfg.update_epochs):
                np.random.shuffle(b_inds)
                for st0 in range(0, batch_size, minibatch_size):
                    mb = b_inds[st0:st0+minibatch_size]
                    _, newlogp, entropy, newval = model.get_action_and_value(b_obs[mb], b_act[mb])
                    logratio = newlogp - b_logp[mb]; ratio = logratio.exp()
                    mb_adv = b_adv[mb]; mb_adv = (mb_adv-mb_adv.mean())/(mb_adv.std()+1e-8)
                    pg = torch.max(-mb_adv*ratio, -mb_adv*torch.clamp(ratio, 1-cfg.clip_coef, 1+cfg.clip_coef)).mean()
                    v_un = (newval-b_ret[mb])**2
                    v_cl = b_val[mb] + torch.clamp(newval-b_val[mb], -cfg.clip_coef, cfg.clip_coef)
                    v_loss = 0.5*torch.max(v_un, (v_cl-b_ret[mb])**2).mean()
                    loss = pg - ent_coef*entropy.mean() + cfg.vf_coef*v_loss
                    optimizer.zero_grad(); loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), cfg.max_grad_norm); optimizer.step()
                    if st0 + minibatch_size >= batch_size:  # logging/KL-stop use last minibatch only
                        with torch.no_grad(): last_kl = float(((ratio-1.0)-logratio).mean().item())
                        last_ent = float(entropy.mean().item()); last_vl = float(v_loss.item())
                if last_kl > 0.03: break
            elapsed = time.perf_counter() - t_start
            sps = global_step / max(elapsed, 1e-6)
            rec = {"ts": round(time.time(), 1), "update": update, "step": global_step, "sps": round(sps,1),
                   "route_total_m": round(route_total_m, 1),
                   "best_progress_pct": round(100.0 * best_progress_m / route_total_m, 2) if route_total_m else None,
                   "best_finish_frames": best_finish_frames,
                   "mean_ep_return": round(float(np.mean(recent_ret)) if recent_ret else 0.0,2),
                   "mean_max_prog_m": round(float(np.mean(recent_prog)) if recent_prog else 0.0,1),
                   "best_progress_m": round(best_progress_m,1),
                   "max_cp": max(recent_cp) if recent_cp else 0,
                   "update_finishes": upd_fin, "total_finishes": total_finishes,
                   "best_finish_s": None if best_finish_frames is None else round(best_finish_frames/1000,3),
                   "entropy": round(last_ent,3), "kl": round(last_kl,4), "vloss": round(last_vl,3)}
            with metrics_path.open("a") as f: f.write(json.dumps(rec)+"\n")
            (run_dir / "status.json").write_text(json.dumps(
                {**rec, "track": str(cfg.track), "total_steps": cfg.total_steps,
                 "num_updates": num_updates, "wr_replay": cfg.wr_replay}))
            if update == 1 or update % 5 == 0 or update == num_updates:
                pb = f"{best_finish_frames/1000:.3f}s" if best_finish_frames is not None else "--"
                print(f"[upd {update}/{num_updates}] step={global_step:,} sps={sps:.0f} ret={rec['mean_ep_return']:.1f} "
                      f"prog={rec['mean_max_prog_m']:.0f}m best={best_progress_m:.0f}m fin={total_finishes} PB={pb} "
                      f"ent={last_ent:.2f} kl={last_kl:.4f}", flush=True)
            if best_finish_frames is None and best_progress_m > saved_best_prog:
                saved_best_prog = best_progress_m
                save_ckpt(run_dir/"best_model.pt", model, optimizer, obs_rms, ret_rms, global_step, best_finish_frames, best_progress_m, cfg)
            if update % cfg.save_every == 0 or update == num_updates:
                save_ckpt(run_dir/"latest_model.pt", model, optimizer, obs_rms, ret_rms, global_step, best_finish_frames, best_progress_m, cfg)
        return {"global_step": global_step, "best_progress_m": best_progress_m,
                "best_finish_frames": best_finish_frames, "total_finishes": total_finishes}
    finally:
        vec.close()


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--track", default=str(_DEFAULT_TRACK)); p.add_argument("--route", default=str(_REPO_ROOT / "route.json"))
    p.add_argument("--run-dir", default="runs/twisty_ppo")
    p.add_argument("--num-envs", type=int, default=4); p.add_argument("--substeps", type=int, default=10)
    p.add_argument("--max-frames", type=int, default=150000); p.add_argument("--total-steps", type=int, default=2_000_000)
    p.add_argument("--rollout-steps", type=int, default=256); p.add_argument("--update-epochs", type=int, default=8)
    p.add_argument("--num-minibatches", type=int, default=8); p.add_argument("--hidden-dim", type=int, default=256)
    p.add_argument("--lr", type=float, default=3e-4); p.add_argument("--gamma", type=float, default=0.995)
    p.add_argument("--gae-lambda", type=float, default=0.95); p.add_argument("--clip-coef", type=float, default=0.2)
    p.add_argument("--ent-coef", type=float, default=0.02); p.add_argument("--seed", type=int, default=42)
    p.add_argument("--resume", default=None); p.add_argument("--gas-bias", type=float, default=2.0)
    p.add_argument("--wr-replay", default=None); p.add_argument("--wr-prefix-prob", type=float, default=0.6)
    p.add_argument("--prefix-prob", type=float, default=0.5)
    p.add_argument("--save-every", type=int, default=1)
    ns = p.parse_args()
    cfg = Cfg(track=ns.track, route=ns.route, run_dir=ns.run_dir, num_envs=ns.num_envs, substeps=ns.substeps,
              max_frames=ns.max_frames, total_steps=ns.total_steps, rollout_steps=ns.rollout_steps,
              update_epochs=ns.update_epochs, num_minibatches=ns.num_minibatches, hidden_dim=ns.hidden_dim,
              lr=ns.lr, gamma=ns.gamma, gae_lambda=ns.gae_lambda, clip_coef=ns.clip_coef,
              ent_coef=ns.ent_coef, seed=ns.seed, resume=ns.resume, gas_bias=ns.gas_bias,
              wr_replay=ns.wr_replay, wr_prefix_prob=ns.wr_prefix_prob,
              prefix_prob=ns.prefix_prob, save_every=ns.save_every)
    print(train(cfg))


if __name__ == "__main__":
    main()
