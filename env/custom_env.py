"""Vectorized env for the custom track, talking to sim/worker_server_custom.mjs
over the binary stdio protocol (same opcodes/framing as upstream env/, but
OBS_DIM=66 with 36 rays). No gymnasium dependency."""
from __future__ import annotations

import json
import struct
import subprocess
import shutil
from pathlib import Path
from typing import Callable, Sequence

import numpy as np

OBS_DIM = 66
NUM_ACTIONS = 12
_CMD_RESET, _CMD_STEP, _CMD_EXPORT, _CMD_CLOSE, _CMD_RESET_PREFIX, _CMD_RESET_TOGGLES = 1, 2, 3, 4, 5, 6
_RESET_BYTES = OBS_DIM * 4
_META_FMT = "<fiifffiI"
_STEP_BYTES = _RESET_BYTES + struct.calcsize(_META_FMT)

_REPO_ROOT = Path(__file__).resolve().parent.parent
_WORKER = _REPO_ROOT / "sim" / "worker_server_custom.mjs"
_DEFAULT_TRACK = _REPO_ROOT / "vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track"
_DEFAULT_ROUTE = _REPO_ROOT / "route.json"


def _read_exact(stream, n: int) -> bytes:
    buf = bytearray(n); view = memoryview(buf); got = 0
    while got < n:
        chunk = stream.read(n - got)
        if not chunk:
            raise EOFError(f"worker closed stdout (read {got}/{n})")
        view[got:got+len(chunk)] = chunk; got += len(chunk)
    return bytes(buf)


class _Handle:
    def __init__(self, track_path, max_frames=150000, route_path=None):
        node = shutil.which("node")
        if not node:
            raise FileNotFoundError("node not on PATH")
        self.proc = subprocess.Popen(
            [node, str(_WORKER), str(track_path), str(int(max_frames)), str(route_path or _DEFAULT_ROUTE)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            cwd=str(_REPO_ROOT), bufsize=0)
        self._stderr_note = ""

    def _w(self, b: bytes) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(b); self.proc.stdin.flush()

    def send_reset(self): self._w(struct.pack("<BBH", _CMD_RESET, 0, 0))
    def send_reset_prefix(self, actions, substeps):
        act = bytes(int(a) & 0xFF for a in actions)
        self._w(struct.pack("<BBHH", _CMD_RESET_PREFIX, 0, len(act), int(substeps)) + act)
    def send_reset_toggles(self, toggles, until_frame):
        payload = json.dumps({"toggles": toggles, "untilFrame": int(until_frame)}).encode()
        self._w(struct.pack("<BBHI", _CMD_RESET_TOGGLES, 0, 0, len(payload)) + payload)
    def recv_reset(self) -> np.ndarray:
        assert self.proc.stdout is not None
        return np.frombuffer(_read_exact(self.proc.stdout, _RESET_BYTES), dtype=np.float32).copy()
    def send_step(self, action, substeps): self._w(struct.pack("<BBH", _CMD_STEP, int(action), int(substeps)))
    def recv_step(self):
        assert self.proc.stdout is not None
        raw = _read_exact(self.proc.stdout, _STEP_BYTES)
        obs = np.frombuffer(raw[:_RESET_BYTES], dtype=np.float32).copy()
        reward, frames, finish_frames, speed, progress, max_progress, cp, flags = struct.unpack(_META_FMT, raw[_RESET_BYTES:])
        info = {
            "frames": int(frames),
            "finish_frames": None if finish_frames < 0 else int(finish_frames),
            "speed_kmh": float(speed), "progress_m": float(progress),
            "max_progress_m": float(max_progress), "checkpoint": int(cp),
            "has_finished": bool(flags & 4), "is_prefix": bool(flags & 8),
        }
        return obs, float(reward), bool(flags & 1), bool(flags & 2), info
    def export_replay(self) -> str:
        self._w(struct.pack("<BBH", _CMD_EXPORT, 0, 0))
        assert self.proc.stdout is not None
        (n,) = struct.unpack("<I", _read_exact(self.proc.stdout, 4))
        return _read_exact(self.proc.stdout, n).decode("utf-8")
    def close(self):
        if self.proc.poll() is None:
            try:
                self._w(struct.pack("<BBH", _CMD_CLOSE, 0, 0))
                self.proc.wait(timeout=2)
            except Exception:
                self.proc.kill(); self.proc.wait()


class CustomVecEnv:
    """N parallel Node workers; auto-reset on done; optional prefix curriculum
    (prefix_sampler(env_idx)->actions|None) and fixed toggles prefix (savestate
    via 1ms replay toggles, upstream RESET_TOGGLES mechanism)."""

    def __init__(self, num_envs=4, track_path=_DEFAULT_TRACK, route_path=_DEFAULT_ROUTE,
                 substeps=10, max_frames=150000, capture_finish_replay=True,
                 fixed_prefix_toggles=None):
        self.num_envs = int(num_envs); self.substeps = int(substeps)
        self.capture_finish_replay = capture_finish_replay
        self.fixed_prefix_toggles = fixed_prefix_toggles
        self._workers = [_Handle(track_path, max_frames, route_path) for _ in range(self.num_envs)]
        self.is_prefix = np.zeros(self.num_envs, dtype=bool)

    def _send_reset(self, i, prefix_actions=None):
        w = self._workers[i]
        if prefix_actions is not None and isinstance(prefix_actions, tuple) and prefix_actions and prefix_actions[0] == "toggles":
            _, toggles, until = prefix_actions
            w.send_reset_toggles(toggles, int(until)); self.is_prefix[i] = True
        elif prefix_actions is not None and len(prefix_actions) > 0:
            w.send_reset_prefix(prefix_actions, self.substeps); self.is_prefix[i] = True
        elif self.fixed_prefix_toggles is not None:
            toggles, until = self.fixed_prefix_toggles
            w.send_reset_toggles(toggles, until); self.is_prefix[i] = True
        else:
            w.send_reset(); self.is_prefix[i] = False

    def _reset_one(self, i, prefix_actions=None):
        self._send_reset(i, prefix_actions)
        return self._workers[i].recv_reset()

    def reset(self) -> np.ndarray:
        return np.stack([self._reset_one(i) for i in range(self.num_envs)], axis=0)

    def step(self, actions, prefix_sampler: Callable[[int], Sequence[int] | None] | None = None):
        for w, a in zip(self._workers, actions):
            w.send_step(int(a), self.substeps)
        obs_list, rewards = [], np.empty(self.num_envs, dtype=np.float32)
        terminateds = np.empty(self.num_envs, dtype=bool); truncateds = np.empty(self.num_envs, dtype=bool)
        infos, reset_idx = [], []
        for i, w in enumerate(self._workers):
            ob, rew, term, trunc, info = w.recv_step()
            info["is_prefix"] = bool(self.is_prefix[i])
            obs_list.append(ob); rewards[i] = rew; terminateds[i] = term; truncateds[i] = trunc
            if term and self.capture_finish_replay and not self.is_prefix[i]:
                info["replay"] = w.export_replay()
            if term or trunc:
                reset_idx.append(i)
            infos.append(info)
        # Send all resets first so prefix replays run in parallel across workers
        # (a WR-prefix reset re-simulates up to ~20k frames in the worker).
        for i in reset_idx:
            pa = prefix_sampler(i) if prefix_sampler else None
            self._send_reset(i, pa)
        for i in reset_idx:
            obs_list[i] = self._workers[i].recv_reset()
        return np.stack(obs_list, axis=0), rewards, terminateds, truncateds, infos

    def export_replay(self, env_idx: int) -> str:
        return self._workers[env_idx].export_replay()

    def close(self):
        for w in self._workers: w.close()
