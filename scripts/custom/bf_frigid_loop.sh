#!/bin/bash
# BF total Frigid Tombs (2026-12-29, Zash: remover IA, foco BF)
# Diversidade (2026-12-29): rotaciona phase-frac/es-sigma0/snap por rodada e
# a cada 5 rodadas usa seed alternativa de rodada antiga (best <= BEST+10ms,
# linhagem diferente) p/ fugir do minimo local. Resumivel via runs/bf_frigid_*.txt.
cd /home/hatch/workspace/polytrack-bruteforce/podeser || exit 1
SEED=../inputs2/frigid_tombs_21027.replay
BEST=21027
ROUND=49
# resume: estado salvo manda (watchdog relanca sem perder best/rodada)
[ -f ../runs/bf_frigid_best.txt ] && BEST=$(cat ../runs/bf_frigid_best.txt)
[ -f ../runs/bf_frigid_seed.txt ] && SEED=$(cat ../runs/bf_frigid_seed.txt)
[ -f ../runs/bf_frigid_round.txt ] && ROUND=$(( $(cat ../runs/bf_frigid_round.txt) + 1 ))
while true; do
  OUT=../runs/mp_bf_newmap_r$ROUND
  # --- diversidade por rodada ---
  case $((ROUND % 4)) in
    0) PHASE_FRAC="0.30,0.35,0.25,0.10"; ES_SIGMA=16; SNAP=500 ;;
    1) PHASE_FRAC="0.45,0.20,0.20,0.15"; ES_SIGMA=8;  SNAP=500 ;;
    2) PHASE_FRAC="0.20,0.50,0.20,0.10"; ES_SIGMA=32; SNAP=1000 ;;
    3) PHASE_FRAC="0.25,0.25,0.35,0.15"; ES_SIGMA=4;  SNAP=500 ;;
  esac
  ROUND_SEED="$SEED"
  if [ $((ROUND % 5)) -eq 0 ]; then
    # seed alternativa: best antigo proximo, arquivo diferente do seed atual
    ALT=""
    for d in ../runs/mp_bf_newmap_r*/; do
      [ -f "$d/result.txt" ] && [ -f "$d/best.replay" ] || continue
      FF=$(grep -o 'finish_frames=[0-9]*' "$d/result.txt" | cut -d= -f2)
      [ -n "$FF" ] && [ "$FF" -le $((BEST + 10)) ] || continue
      cmp -s "$d/best.replay" "$SEED" && continue
      ALT="$d/best.replay"
    done
    # rotaciona entre candidatas pelo numero da rodada
    if [ -n "$ALT" ]; then
      CANDS=$(for d in ../runs/mp_bf_newmap_r*/; do
        [ -f "$d/result.txt" ] && [ -f "$d/best.replay" ] || continue
        FF=$(grep -o 'finish_frames=[0-9]*' "$d/result.txt" | cut -d= -f2)
        [ -n "$FF" ] && [ "$FF" -le $((BEST + 10)) ] || continue
        cmp -s "$d/best.replay" "$SEED" && continue
        echo "$d/best.replay"
      done | sort -u)
      N=$(echo "$CANDS" | grep -c .)
      IDX=$(( (ROUND / 5) % N + 1 ))
      ROUND_SEED=$(echo "$CANDS" | sed -n "${IDX}p")
    fi
  fi
  echo "[$(date -Is)] round $ROUND seed=$ROUND_SEED best=$BEST frac=$PHASE_FRAC sigma=$ES_SIGMA snap=$SNAP" >> ../runs/bf_frigid.log
  rm -f "$OUT/result.txt"
  node scripts/custom/mp_bf.mjs --seed "$ROUND_SEED" --track ../inputs2/newmap.track --route ../inputs2/route_newmap.json --seconds 600 --procs 6 --rng $((1000+ROUND)) --phase-frac "$PHASE_FRAC" --es-sigma0 "$ES_SIGMA" --snap "$SNAP" --out "$OUT" >> ../runs/bf_frigid.log 2>&1
  if [ -f "$OUT/result.txt" ]; then
    FF=$(grep -o 'finish_frames=[0-9]*' "$OUT/result.txt" | cut -d= -f2)
    echo "[$(date -Is)] round $ROUND result=$FF" >> ../runs/bf_frigid.log
    if [ -n "$FF" ] && [ "$FF" -lt "$BEST" ]; then
      # verificar do frame 0 antes de aceitar
      if node scripts/custom/verify_replay.mjs ../inputs2/newmap.track "$OUT/best.replay" 2>&1 | grep -q "finished=true finishFrames=$FF"; then
        BEST=$FF
        cp "$OUT/best.replay" "../inputs2/frigid_tombs_${FF}.replay"
        SEED=../inputs2/frigid_tombs_${FF}.replay
        echo "$SEED" > ../runs/bf_frigid_seed.txt
        echo "[$(date -Is)] NEW BEST $FF verificado" >> ../runs/bf_frigid.log
      fi
    fi
  fi
  echo "$ROUND" > ../runs/bf_frigid_round.txt
  echo "$BEST" > ../runs/bf_frigid_best.txt
  ROUND=$((ROUND+1))
done
