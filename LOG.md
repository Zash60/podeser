# LOG — RL no PolyTrack: "Twisty Turny Track of Fun II." (Donny)

Ambiente: Android aarch64, 8 GB RAM, 8 cores, Ubuntu (proot/Termux-like), CPU only.
Regras respeitadas: nada enviado ao leaderboard; WASM/física não editados
(sha256 do `polytrack_physics.wasm` = `d4ef0267…e180e` e do `.js` = `42815d83…2df54a`,
idênticos aos baixados de `https://app-polytrack.kodub.com/0.6.3/...`).
Tempo só é declarado após reprodução do zero, sem savestate
(`scripts/custom/verify_replay.mjs`).

Código da pista salvo em `track.txt` (uma linha, idêntico ao enunciado;
cópia de trabalho em `vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track`).

## Etapa 1 — Comparação dos projetos (código lido, não só README) e escolha

| Projeto | O que é | Roda em aarch64 aqui? | Problemas para ESTA tarefa |
|---|---|---|---|
| **SpideyZac/polysim** (Rust, wasmtime) | Wrapper WASM com assets compilados (`simulation_assets.bin`, 3.2 MB), `PreparedTrack::from_export_string` (polytrack-codes v6), multi-car/worker | **Não compilou**: `cargo test --lib` falha — wasmtime 47 exige rustc ≥1.94; distro tem 1.93.1 (precisaria rustup ≥1.94) | Sem env de RL, sem raycaster/centerline, sem codec de replay, sem snapshot/savestate expostos; `physics.wasm` externo. Teria de construir tudo em Rust |
| **roowus/polyrl** (Node worker + Python SAC/TMRL) | Roda o `simulation_worker.bundle.js` original em `worker_threads`, assets vendored (wasm+`physics_assets.json`), mod in-game | Sim em princípio (Node puro); **usamos seus assets** (hashes idênticos aos oficiais) | Env só para trilhas oficiais por nome; centerline = retas Start→gates; SAC instável (`docs/TRAINING_LOG.md`: divergências v4/v5, teto de 64% de Summer1). **Achado crítico**: seu `physics_assets.json` guarda vértices em decimal → erro de 1 ulp vs float32 do jogo; com payload derivado dele o WR de Summer1 diverge e cai aos ~8 s |
| **exterminatorrat/polytrackengine** (Node WASM direto + Python PPO/IQN) | `ccall` direto no WASM (1 ms), parser genérico `loadTrackString`, raycaster espacial, PPO CleanRL + IQN, prefix-curriculum, snapshots de heap (savestate), codec de replay, otimizador TAS 1 ms | **Sim — escolhido**: benchmark oficial roda (abaixo) | Bloqueio original: `fetch_polytrack.mjs` extrai `init_payload.bin` via Chrome headless. **Resolvido sem Chrome**: conversão bit-exact de `simulation_assets.bin` do polysim → `init_payload.bin` (`scripts/custom/make_init_payload_polysim.py`), validada reproduzindo o WR replay de Summer1 em exatos **21.904 s / 308.8 km/h** |

**Escolha: polytrackengine** como motor+RL (único com PPO funcional, savestates
por snapshot/toggles e refinamento TAS prontos), com assets bootstrapados de
polysim (payload) + arquivos oficiais 0.6.3 (WASM/JS, hashes conferidos).

## Etapa 2 — Carregar a pista custom

`scripts/custom/load_and_rollout.mjs` (payload correto):

```
track name="Twisty Turny Track of Fun II." author="Donny" env=2
parts=121 checkpoints=0 finishes=2
finishes=[450,30,160] [520,80,160]        (grid (90,6,32) e (104,16,32))
start pos=(0,0.35,-1.35) quat=(0,1,0,0)
bounds min={x:-16,y:0,z:-80} max={x:115,y:33,z:37}   (grid 5m → ~655×165×585 m)
```

- **Surpresa estrutural: 0 checkpoints.** O `TrackCenterline` upstream
  (Dijkstra Start→CPs→Finish) degenera para um segmento só e produz uma
  "centerline" de **496 m em linha reta**, cortando todos os twists — inválida
  como progresso/recompensa. Não foi usada.
- Rota reconstruída (`scripts/custom/build_route.mjs` → `route.json`): grafo de
  partes dirigíveis (centroides/bboxes de triângulos voltados para cima) +
  passeio sequencial a partir do Start ("Rule A": vizinhos touching
  (bboxDist≈0) primeiro, depois menor distância de centróide; saltos ≤70 m só
  quando não há vizinho touching). Resultado: **54 partes, ≈2150 m**, terminando
  no detector FIN em (450,30,160). Waypoints = origem XZ de cada parte de
  edição (eixo do road) + Y do centróide, com ponto de pré-entrada 10 m antes
  (entradas de rampa alinhadas), reamostrado a cada 2 m.
- Validação empírica da rota com driver pure-pursuit caseiro
  (`scripts/custom/drive_pursuit*.mjs`): regras ingênuas falham de forma
  localizada e instrutiva (atalho no 2º TurnShortLeftWide → wedge na entrada da
  SlopeUp em (52,0,-110); menor caminho no cruzamento da reta inclinada →
  wedge em (56,11,-253); bowl inclinado exige velocidade/linha na parede).
  O driver **não completa a pista** (para/trava no bowl ~320–380 m) e por isso
  NÃO é usado como demo; fica como evidência de onde a centerline ingênua falha.
  A rota Rule-A é usada só como potencial de progresso do RL (projeção na
  polilinha), não como piloto.

Nada precisou ser capturado do navegador: o payload (malha de colisão dos 186
tipos de parte + detectores + startOffsets) veio do bin do polysim, que é o
mesmo conjunto de dados do Init do jogo.

## Etapa 3 — Determinismo

- `testDeterminism()` do WASM = `true` (benchmark oficial).
- `load_and_rollout.mjs` 5000 frames, 2 execuções do zero: posição final,
  velocidade e `trajHash` **idênticos** ((21.073,0.162,-121.734), 135.39 km/h).
- Round-trip de replay do benchmark oficial: bit-exact (`true`).
- Replay WR de Summer1 (`replays/summer1_wr_latest.replay`): termina em
  **21.904 s** a 308.8 km/h — bate com a tabela documentada do upstream ao frame.

## Etapa 4 — Throughput e RAM (antes de qualquer treino longo)

Ticks brutos de simulação (1 ms/tick), 20 000 ticks/worker, `scripts/custom/bench.mjs`:

| Workers | Custom ticks/s | Summer1 ticks/s |≈ RL steps/s (10 ms) custom |
|---:|---:|---:|---:|
| 1 | 15 144 | 9 535–11 444 | ~1 514 |
| 2 | 28 598 | 18 173 | ~2 860 |
| 4 | 39 540 | 25 124 | ~3 954 |

(No custom o ritmo acelera quando o carro sai da pista e rola no plano; Summer1 é o
cenário "em pista" mais representativo. Escala ≈2.6× com 4 workers — 4 núcleos
grandes + térmicas. Benchmark oficial 8 workers: 35 493 ticks/s.)

Env de RL (worker com 36 raios, 4 envs, substeps=10): ~585 env-steps/s.
PPO completo medido: ~170 steps/s (4 envs, h256, substeps10) → **~330 steps/s**
(8 envs, h128, substeps10) → **~230–250 steps/s** (8 envs, h128, substeps30,
fator limitante: inferência do torch em matmuls pequenos + raycast).
RAM: processo Node ~80–130 MB RSS medido após os workers (heap WASM ~23 MB/sim);
8 workers de env + Python/torch ficam muito abaixo de 8 GB (folga grande).

**Estimativa de treino (dita antes do treino longo):** a 230–330 steps/s,
1M steps ≈ 50–75 min; 3M ≈ 3–3,6 h; terminar uma volta de 2,15 km do zero é
incerto (referência: polyrl chegou a 64% de Summer1 com ~500k steps de SAC em
máquina mais rápida). Orçamento assumido: fase A de até ~3M steps, checkpoints
a cada update para retomar; sem promessa de volta completa dentro da sessão.

## Etapa 5 — Ambiente de RL (`sim/worker_server_custom.mjs`, `env/custom_env.py`)

- **Observação (66 floats)**: 36 raios horizontais no frame do carro
  (−175°…+175°, passo 10°, origem no teto, alcance 45 m, via `TrackRaycaster`
  do upstream) + velocidade (km/h/250) + velocidade local (3) + orientação
  (up 3 + forward 3) + steering + contatos das 4 rodas (4) + **direção do
  próximo waypoint** (ponto da rota 20 m à frente, frame local) + direção/dist.
  da linha de chegada + fração de progresso + distância à rota + ação anterior
  (3) + velocidade angular local (3).
- **Ação**: 12 combinações discretas (acelerar/frear/esq/dir/drift) — mesma
  tabela do upstream. Decisão sobre `substeps` ticks de 1 ms:
  - Padrão do env/PPO = **10 ticks (10 ms)**, como na spec/vídeo.
  - **Desvio documentado**: a fase A de exploração treina com `substeps=30`
    (default do exemplo PPO do upstream) porque a 10 ms a política aleatória
    troca de ação rápido demais para sequer se mover (medido: prog. máx. 2 m
    em 100k steps sem este ajuste vs. 447 m com ele a 30 ms + viés de gás).
    A fase B faz fine-tuning e avaliação a 10 ms; o replay final é sempre
    registrado/resimulado a 1 ms (ticks), logo o tempo declarado não depende
    do `substeps` de treino.
- **Recompensa**: `+1.0·Δprog +0.5·ΔmaxProg −1.0·Δt(s) −0.05·impulso(cap20)`
  + bônus de chegada `200 +10·(150s−tempo)`; truncamento −10. Sem checkpoints
  nesta pista (há 0), o termo de checkpoint do upstream é omitido.
- **Terminação**: chegada; `frames≥150000`; sem progresso por 4000 frames;
  distância à rota >85 m; capotado (upY<0.5) por 2000 frames; `y<minY`.
- **Savestates/currículo**: resets por prefixo de ações da melhor volta
  encontrada (20–85%, prob. 0.5→0.1) e resets por toggles de 1 ms com cache de
  snapshot de heap (`RESET_TOGGLES`, mesmo mecanismo do upstream) para retomar
  em frames arbitrários de um replay.
- **Algoritmo**: PPO (CleanRL) discreto, rede pequena 128×2 (LayerNorm+SiLU,
  ≥256 testado; 128 escolhido por throughput no telefone), obs-norm Welford,
  retorno normalizado, GAE γ=0.995, lr 3e-4→1e-5, entropia 0.02→0.002. (h256 foi testado no smoke: ~170 steps/s contra ~330 do h128.)
  PPO em vez de SAC: o log do polyrl documenta divergência repetida do SAC
  deles; PPO+currículo é o caminho provado no upstream. **Viés inicial de gás**
  (+2.0 nos logits das 6 ações com `up`, +0.5 em "gas puro"): sem ele a
  exploração uniforme nem sai do lugar na largada plana (medido acima).

## Etapa 6 — Treino

- Smoke 8k steps (substeps10, sem viés): best prog 2 m — mecânica OK, sinal nulo.
- Smoke 100k steps (substeps30, gás, 8 envs, h128): **best 447 m**, retornando
  ~+180/episódio (de −15). Fronteira ≈ saída do bowl inclinado/jump (~450 m).
- Fase A (rota cênica 2150 m, substeps30): interrompida aos ~453k steps com
  best 1433 m (parede leste), média ~500–1100 m — superseded pelo pivô WR abaixo
  (checkpoint preservado em `runs/twisty_ppo_phaseA/latest_model.pt`).

### Pivô: usar o WR do track (instrução do usuário)

- Leaderboard oficial (API `https://vps.kodub.com/v6`, somente leitura):
  `trackId = sha256(payload) = f9f8e9cf…398fff`. Para `version=0.6.3` há
  **1 entrada**: `piw-piw`, **15642 frames** (15.642 s), id 87321640,
  `verifiedState=0` (pending). Replay salvo em `inputs/wr.replay`;
  dump completo em `inputs/wr_leaderboard.json`.
- **Verificado do zero na nossa simulação: termina em exatos 15642 frames**
  (`scripts/custom/verify_replay.mjs`). A linha do WR NÃO é a volta cênica:
  reverte na largada para o pátio atrás do Start, faz a curva de retorno e
  ataca as S-turns na diagonal (±500 m) direto ao finish da parede
  (450,30,160), sem passar pelo bowl/parede-leste/blocos da volta longa.
- Uso (não é o tempo da IA): (1) rota/recompensa — trajetória do WR vira
  `route_wr.json` (519.5 m) para projeção de progresso; (2) **BC pretrain**
  sobre 1565 amostras obs→ação do WR a cada 10 ms
  (`scripts/custom/demo_collect.mjs` → `train/custom_bc.py`, 99% acc no
  dataset; em closed-loop a BC sozinha trava na manobra de reversão ~37 m);
  (3) **resets de fronteira no PPO**: com prob. 0.6→0.05, episódios começam de
  `RESET_TOGGLES` do WR em frame aleatório (viés para o fim da volta) —
  savestate por snapshot de heap no worker. Correção importante: esse reset
  NÃO pode ter tick idle inicial, senão o replay desloca 1 ms e diverge
  (verificado: prog. 79.3 m @8 s vs 79.7 m da trajetória pura).
- Fase B (atual): BC → PPO substeps=10 (spec), 8 envs, h128, rota WR,
  2M steps (`runs/twisty_wr_ppo`). **Desfecho:** o PPO apagou a BC em ~160k
  steps (guloso: 0 m, contra 37 m da BC pura) — encerrada por instrução do
  usuário em favor do bruteforce da etapa 7. A RL **não** completou a volta;
  melhor progresso fora do WR: 1433 m na rota cênica (fase A).

<!-- TREINO: preencher ao final -->

## Etapa 7 — Refinamento por busca de inputs (STATUS ATUAL)

**Pivô por instrução do usuário ("em vez de AI faça bruteforce igual
TrackMania"):** a fase B de PPO foi encerrada (o PPO vinha apagando a BC —
checkpoint guloso a 0 m após ~160k steps) e o esforço passou para
bruteforce direto sobre os inputs, no estilo TrackMania/TAS:

### Leaderboard oficial (atualizado 2026-12-27 ~15:53)

API `https://vps.kodub.com/v6`, `trackId = f9f8e9cf…398fff`, `version=0.6.3`,
**3 entradas**, todas `verifiedState=0` (pending):

| nickname | frames | tempo | id | nota |
|---|---:|---:|---:|---|
| **KJSAGE** | **9967** | **9.967 s** | 87532629 | Novo WR do leaderboard — **bate nosso 12.585 s** |
| piw-piw | 15642 | 15.642 s | 87321640 | WR base que usamos como seed do BF |
| Anonymous | 18615 | 18.615 s | 87530966 | |

**Nosso melhor local verificado:** 12585 frames = **12.585 s** (BF encadeado a
partir do WR piw-piw, 0 impulsos >1). Gap para o líder oficial: **2.618 s**
(≈2618 frames). Não submetido ao leaderboard (regras da tarefa).

**Replay do líder oficial (KJSAGE, 9967 frames = 9.967 s) extraído do
leaderboard JSON e salvo em `inputs/wr_kjsage.replay`** — verificado do zero
na nossa simulação: `finished=true`, `finishFrames=9967`, `finishSec=9.967`,
`speed=362.9`, `pos=(449.75,27.42,160.18)`. É o seed mais promissor para o
bruteforce (já está 2.618 s abaixo do nosso best anterior).

Replays: `inputs/best.replay` (12585), `inputs/wr.replay` (15642, WR piw-piw),
`inputs/wr_kjsage.replay` (9967, WR KJSAGE do leaderboard),
`inputs/wr_seed_15642.replay` (idem).

**Verificação do zero (2026-12-27):** `verify_replay.mjs` confirma
`inputs/best.replay` → `finished=true`, `finishFrames=12585`,
`finishSec=12.585`, `speed=343.2`, `pos=(449.74,27.33,161.17)` (detector FIN em
(450,30,160)), `find_wall_hits = 0`. Replay válido, reproduzível do zero sem
savestate.

### Bruteforce com WR do KJSAGE (9967 frames = 9.967 s) — concluído, sem ganho

Testado o replay extraído do leaderboard (`inputs/wr_kjsage.replay`) com BF
segmentado (`bf_fix.mjs`) em três segmentos e BF de volta inteira (`bf.mjs`):

| Ferramenta | Segmento/janela | Iterações | Melhorias de score | Melhorias de tempo total (accepts) |
|---|---|---:|---:|---:|
| `bf.mjs` | janela completa [0, 9967] | 597 | — | 0 |
| `bf_fix.mjs` | [0, 4000] ms | 294 | 2 (dist rota ↓) | 0 |
| `bf_fix.mjs` | [3000, 7000] ms | 519 | 0 | 0 |
| `bf_fix.mjs` | [7000, 9967] ms | 221 | 3 (dist rota ↓) | 0 |
| `bf_fix.mjs` ×6 | [0,2k],[1.5k,3.5k],[3k,5k],[4.5k,6.5k],[6k,8k],[7.5k,9.5k] ms | ~1100 total | vários (dist rota ↓) | **0** |

**Conclusão:** o WR do KJSAGE (9967 frames = **9.967 s**) está no limite do que
qualquer bruteforce simples de toggle-shifting consegue. Não houve nenhuma
melhoria de tempo total em nenhum segmento testado. Logs:
`runs/bf_kjsage.log`, `runs/bf_fix_kjsage*.log`, `runs/seg_*.log`.

### Próximos passos (em aberto)

1. **Bater o líder oficial (9.967 s / 9967 frames):** exige um BF mais sofisticado
   que o simples toggle-shifting — ex.: beam search com propagação de segmentos
   (como o upstream `polytrackengine` `scripts/tas/`), CMA-ES setor-setor, ou
   Sigma-Delta PWM contínuo. Ou um novo replay de seed melhor que 9967 s.
2. **Retomar RL (PPO) com rota WR + BC:** checkpoint preservado em
   `runs/twisty_ppo_phaseA/latest_model.pt`; fase B foi interrompida. Poderia
   tentar PPO a 10 ms com resets de fronteira no WR para completar a volta de
   RL puro (regra: tempo declarado só após reprodução do zero, sem savestate).
3. **Artefatos finais pendentes:** `LOG.md` com curva de progresso, `inputs/best.json`
   já atualizado (12585), replay no formato do jogo já gerado (.replay é
   importável no PolyTrack 0.6.3).

- Ferramenta principal: **`scripts/custom/bf.mjs`** — BF no estilo
  TMInterface (https://donadigo.com/tminterface/what-is-bf): mutações nos
  inputs do replay base + rewind por savestate (snapshot do heap WASM a cada
  1000 frames; candidato avaliado só a partir do snapshot anterior à primeira
  mudança). Parâmetros espelhando os do TMInterface: `bf_modify_prob`
  (prob. de cada toggle ser deslocado), `bf_max_time_diff` (deslocamento
  máx. inicial 200 ms, annealed até 10 ms), `bf_inputs_min/max_time`
  (janela de tempo onde os inputs podem mudar; rodamos 4 janelas em paralelo
  de 4 s), pulsos liga/desliga inseridos/removidos. Aceita só volta completa
  mais rápida; cada ganho é reconstruído/remedido do zero.
- Tentado antes: `train/bruteforce.py` do upstream (beam+polish+coord de 1 ms,
  resimula a volta inteira por candidato). Smoke OK (seed 15.642), mas a
  ~0,5–1 s/avaliação no telefone ficou inviável nas configurações completas;
  abandonado em favor do BF com savestate+janelas. `scripts/custom/refine.mjs`
  (hill-climbing próprio) não foi usado.
- **Aceleração do bruteforcer** (pedida pelo usuário): chamada direta ao
  export WASM (`_updateCarModel`, sem marshaling do `ccall` por tick),
  abort imediato de candidatos travados (speed≈0 por 600 ticks), avaliações
  só a partir do snapshot da janela. Resultado medido: 0,74 → 1,63 evals/s
  (janela completa, 1 processo) e 1,8 evals/s na janela final, ×4 processos.
- Resultados (todos verificados do zero com `verify_replay.mjs`):
  WR seed 15642 → janela 8–12 s: **15638** → janela 12 s–fim sobre esse seed:
  **15633 (15.633 s)**. Juntar diffs de janelas independentes NÃO compõe
  (15642+ambos = 15751): o estado na fronteira muda; por isso as rodadas são
  sequenciais (seed = melhor anterior). O que o BF mudou na reta final:
  toque de direita 93 ms mais cedo (14061→13968) e 4 toques de esquerda
  deslocados (−62/+69/+103/−104 ms) — micro-correções de linha a 300+ km/h.
- Saída atual: `inputs/best.json` + `inputs/best.replay` (15633, fonte BF
  sobre o WR — **não** é tempo de agente RL; a tentativa de RL está na
  etapa 6). Logs em `runs/bf_*.log`, resultados em `runs/bf_*/best.{replay,json}` e `result.txt` (estilo TMInterface).
- Colisões do replay (impulsos >1, `scripts/custom/find_wall_hits.mjs`): só na
  manobra de retorno atrás da largada — impacto aos 6.163 s em (48,0,35)
  (impulso 7441, 39 km/h) na face oeste do Straight grid (12,0,8) onde o
  pátio de Planes acaba, seguido de raspada parado 6.93–7.43 s no mesmo ponto
  enquanto faz a curva de retorno. Idêntico no WR e no BF; no finish (parede
  final, 348 km/h) não há impulso >1 — travessia limpa do detector.
- Rodada 3 (janelas 4–8 s e 12 s–fim sobre 15633, ~800 evals): nenhum ganho —
  retornos decrescentes claros a partir do WR já otimizado.
- Rodada 4 focada na curva (janela 5–8.5 s, diff 50 ms/prob 0.35, ~725 evals):
  **15617 (15.617 s**, −16 ms; total −25 ms sobre o WR). Os shifts aceitos são
  todos *depois* da raspada (right 7046→7056, 7238→7208, 8158→8156; down
  7550→7587, 7845→7829; left 7494→7515; up 7960→7962): a batida dos 6.163 s e
  a raspada até 7.432 s continuam **idênticas** — o BF de volta inteira não
  achou linha sem bater na parede (provavelmente a parede é usada como pivô;
  eliminar o contato exigiria BF segmentado com objetivo no estado de saída
  da curva aos ~8 s, não no tempo de volta).
- Melhor até aqui: **15617 frames = 15.617 s** (−25 ms sobre o WR; superado pelo fix encadeado abaixo).
- **Tentativa de fix da batida** (`scripts/custom/bf_fix.mjs`, BF segmentado
  estilo TMInterface "custom evaluation"/triggers): segmento 5–8,5 s com
  objetivo na saída (progresso 81,7 m) menos penalidade de impulso encontra
  **linha sem nenhuma batida** (impulso 0, saída aos 6,15 s vs 8,5 s travado);
  estendendo o segmento até o progresso dos 12 s, sai aos 8,85 s também com
  impulso 0. Porém a volta inteira splicada quebra no downstream: o carro
  chega rápido demais/dessincronizado e para em (255,1,107) aos ~11 s
  (`runs/bf_fix_test3/segment_candidate.replay`). Re-otimizar o downstream a
  partir desse estado (BF segmentado 8 s→finish, ~750 evals, 2 sementes) não
  achou volta completa no orçamento — o fix completo exige BF encadeado por
  segmentos com propagação (como o beam do upstream), não tentado até o fim.
  Foto top-down da batida: `inputs/hit_map.png` (gerada por
  `scripts/custom/render_hit.mjs`; verifier em `find_wall_hits.mjs`).
- **Fix concluído via triggers encadeados** (método TMInterface: otimizar até
  um trigger, mover o trigger adiante e repetir — `bf_fix.mjs` com alvo de
  progresso na rota): segmento 5–8,5 s (saída prog 81,7 m sem bater) →
  segmento até prog 212 m (8,85 s, impulso 0) → segmento 8–12 s (prog 350 m
  aos 10,7 s, 280 km/h, impulso 0) → segmento final até o finish com peso
  alto na distância ao detector (passava a 9,4 m do ponto de chegada).
  Resultado verificado do zero: **12585 frames = 12.585 s** e
  **`find_wall_hits` = 0 frames com impulso >1** (a batida dos 6,16 s sumiu;
  foto nova em `inputs/hit_map_fixed.png`: a trajetória curva limpa pelo
  ponto do antigo impacto e entra alinhada no Straight). São **−3,057 s**
  sobre o WR (15.642) e −3,032 s sobre o melhor anterior (15.617). É tempo
  de replay com inputs gerados por BF encadeado a partir do WR — **não**
  submeter ao leaderboard (replay derivado de WR alheio + regras da tarefa);
  fica como artefato local verificado. `inputs/best.json`/`best.replay`
  atualizados para 12585.

## Etapa 8 — Bruteforce multi-process v2 (`scripts/custom/mp_bf.mjs`)

O BF simples de toggle-shifting (etapa 7) fez **0 melhorias em ~1100 evals** sobre o
WR do KJSAGE (9967). O item 1 de "Próximos passos" pedia exatamente um BF mais
sofisticado (beam com propagação de segmentos, CMA-ES, PWM) — foi isso que a
`scripts/custom/mp_bf.mjs` implementa, adaptado ao hardware (8 cores, 8 GB):

| Mecanismo | Detalhe |
|---|---|
| **Paralelismo** | Orquestrador + 7 workers `fork` (cada um com WASM próprio), protocolo JSON por stdio IPC |
| **Cadeia de snapshots** | `snap0` (heap em frame 0, compartilhado) + delta esparso por fronteira de 1000 frames (diff vs snap0, ~100 KB). Rewind de qualquer fronteira em ~2 ms, bit-exato — em vez de 23 MB por snapshot como no `bf.mjs` |
| **Mutações estruturadas** | cluster-shift (todos os toques num raio R deslocam juntos — preserva a linha a 350 km/h), pair-shift/pair-resize, inserção/remoção de pulsos, patches de pedal (coast/brake tap), shift isolado multi-escala em onda triangular |
| **Fase 2: segmentos encadeados c/ linha de trabalho** | 5 segmentos por progresso na rota; beam=3; splice desloca o downstream em Δt; splice que melhora a volta vira best (verificado do zero); splice que só "compõe" (ganho de segmento ≥25 ms) é adotado como linha e os segmentos seguintes re-otimizam a partir do novo estado; rollback se a linha degradar > best+600 ms |
| **Fase 3: coordinate descent** | varredura determinística de cada toggle, deltas ±1..±64 ms em 4 schedules |
| **Fase 4: ES de resíduos** | (1+λ) com σ adaptativo sobre shifts contínuos por toggle |
| **Rejeição precoce** | stuck (\|v\|<2 por 640 ticks), off-route (>40 m da rota), stall (sem progresso por 1500 frames) |
| **Verificação do zero** | todo ganho é re-simulado de frame 0 (`verify` job) antes de escrever `best.replay` — regra do repo |

Resultados dos smoke tests (todos verificados do zero): seed 9967 → **9949 (-18 ms)**
em 300 s (rng 7: P1 achou 9949; P2/P3 refinaram), 9967 → **9962 (-5 ms)** em 90 s
(rng 11: P1 -3 ms, P2 splice -1 ms, P3 -1 ms). Comparação: o `bf.mjs` fez 597 evals
em 270 s sem nenhum ganho; o v2 faz ~4–10 evals/s com 7 workers e melhora o WR.

**Rodada de produção (1800 s, rng 42, 10 809 evals): 9967 → 9924 (-43 ms)**,
verificado do zero (`verify_replay.mjs`: `finishFrames=9924`, `finished=true`,
363.0 km/h no finish). Curva: P1 9967→9939 (-28 ms, o salto veio no ciclo de
delta grosso ~round 105), P2 splices 9939→9931→9924 (-15 ms nos segmentos 1 e 3),
P3/P4 e o round 2 não acharam mais nada (convergência — o WR do KJSAGE está no
limite do que toggle-BF acha, mas não no limite absoluto: -43 ms são reais).
Artefatos: `runs/mp_bf_kjsage/{best.replay,best.json,result.txt,progress.log}`.

## Etapa 9 — Novo alvo: "SmallLoop" (BF 4081 → 3933, -148 ms) + ghost multi-pista (mod v0.1.5)

Código de export da pista fornecido pelo usuário (`track2.txt`): **"SmallLoop" by
ThatsRude**, trackId `a9dba9a1…3785c` (loop pequeno; rota de 174,2 m, 6 nós). O WR
do leaderboard foi buscado read-only (114 entradas; node/undici dá ETIMEDOUT em
`vps.kodub.com` neste aparelho — **curl passa**, então o fetch foi feito via curl e
o JSON montado no formato do `fetch_wr.mjs`): rank1 `######_fan2.0`, **4081 f
(4.081 s)**, verificado do zero (`maxImp=0`, linha limpa). Seed salvo em
`inputs/wr_smallloop.replay` (+ `inputs/wr_leaderboard_smallloop.json`).

Ajuste no `mp_bf.mjs` para pistas curtas: as janelas do P1 eram absolutas
(calibradas p/ voltas ~10 s do KJSAGE); numa volta de ~4 s, 2 das 5 ficavam mortas
(`w0 ≥ bestFinish`) e o fase 1 girava em falso — agora as janelas mortas são
filtradas (comportamento em pistas longas inalterado).

Rodada 1 (rng 42, 7 procs) **interrompida pelo usuário** aos ~10 min (3696 evals,
toda no P1 — P2/P3/P4 não rodaram): **4081 → 3966 (-115 ms, -2.8%)**, verificado do
zero (`verify_replay.mjs`: `finishFrames=3966`, `finished=true`, 71 km/h no
finish).

Continuação a pedido do usuário (900 s, rng 42, seed 3966, `runs/mp_bf_smallloop2/`):
**3966 → 3934 (-32 ms)** — P1 -8, P2 0 (a rota só gera 2 segmentos), P3 -1,
**P4/ES -13**, P1 round 2 -10; 14 769 evals. Verificado do zero (`finishFrames=3934`,
71.5 km/h no finish). **Cumulativo: 4081 → 3934 = -147 ms (-3.6%)** — ganho relativo
~8x o da Etapa 8 (0.43%): pista curta com inputs esparsos (14 toggles no WR) é mais
fértil pra toggle-BF. P2–P4 renderam menos que o esperado (~-14 ms) — convergindo.

Run 3 a pedido do usuário (1200 s, rng 7, seed 3934, `runs/mp_bf_smallloop3/`):
**3934 → 3933 (-1 ms)** em 22 284 evals — P2 0, P3 0, P4/ES 0 (sigma encolhido a
0.5), P1 round 2 0. **Convergência confirmada**: 3933 é o limite do toggle-BF nesta
pista (3 runs, ~37k evals no total). Verificado do zero (`finishFrames=3933`, 71.6
km/h no finish). **Cumulativo final: 4081 → 3933 = -148 ms (-3.6%)**. O mod fica na
v0.1.5 (ghost 3934) — 1 ms não justifica outro ciclo no PML.

Artefatos: `runs/mp_bf_smallloop{,2,3}/{best.replay,best.json,result.txt,progress.log}`,
`vendor/polytrack/0.6.3/tracks/custom/smallloop.track`, `route_smallloop.json`.

**Mod v0.1.4→v0.1.5 (ghost multi-pista):** `EMBEDDED_GHOSTS` passa a ter uma entrada
por pista (`trackId`+`frames`+`recording`); o painel ganhou **"Ghost SmallLoop
3.934s (BF)"** ao lado de **"Ghost Twisty 9.924s (BF)"**, e "Clear ghost records"
apaga as chaves das duas. O bloqueio de upload ao leaderboard (v0.1.3) é por
endpoint — cobre qualquer pista. Publicado em `https://zash60.github.io/polyrl-mod/`
(manifest `latest` → 0.1.5, verificado no ar). Regra mantida: **nada é enviado ao
leaderboard** — os replays ficam como artefatos locais/ghost.

## Etapa 10.5 — "Complex Drift Map" (BF 14401 → 14346, -55 ms)

Código de export fornecido pelo usuário: **"Complex Drift Map" by arcticfox24**, trackId `aac231bb…4ef1c`, 68 entradas no leaderboard. WR oficial: `🐕🐕🐕🌮🌮🌮`, **14401 f (14.401 s)**, `maxImp=0`, 6 checkpoints. Seed salvo em `inputs/wr_complexdrift.replay` (+ `inputs/wr_leaderboard_complexdrift.json`), verificado do zero (`finished=true`, 205.8 km/h no finish).

- Track: `track4.txt` + `vendor/polytrack/0.6.3/tracks/custom/polytrack24pdDM3tDCCC.track`
- Rota: `build_route_from_replay.mjs` a partir da trajetória do WR → `route_complexdrift.json` (440 pts, 669.9 m; o grafo de peças não serve, como no glitch)
- **BF** (900 s, rng 42, 7 procs, `runs/mp_bf_complexdrift/`): **14401 → 14314 (-87 ms)**. P1: 14401→14346 (−55 ms, 560 evals). P3 (coordinate descent): 14346→14314 (−32 ms, 8 toggles). P2/P4 nada. Verificado do zero (`verify_replay.mjs`: `finished=true`, `finishFrames=14314`, `finishSec=14.314`, `speed=205.9`, `pos=(-2.67,0.32,2.61)`), `maxImp=0` (linha limpa). Confirmação com segundo run (300 s, rng 7, `runs/mp_bf_complexdrift2/`): partindo de 14346 chegou a 14342, não superou 14314 — convergência.
- Artefatos: `runs/mp_bf_complexdrift/{best.replay,best.json,result.txt,progress.log}`.
- Regra mantida: nada enviado ao leaderboard.

## Etapa 11 — "Solaris" (BF 27102 → 27081, -21 ms)

Código de export fornecido pelo usuário: **"Solaris" by HummusHere & cheesebob**, trackId `225fad12…7f7ec0`, 111.278 entradas no leaderboard. WR oficial: **cheesebob (81), 27102 f (27.102 s)**, verifiedState=1, 4 checkpoints. Seed salvo em `inputs/wr_solaris.replay` (+ `inputs/wr_leaderboard_solaris.json`), verificado do zero (`finished=true`, 306.0 km/h no finish).

- Track: `track8.txt` + `vendor/polytrack/0.6.3/tracks/custom/polytrack24pNp9m2uq.track`
- Rota: `build_route_from_replay.mjs` → `route_solaris.json` (1187 pts, 1820.8 m)
- **BF run 1** (900 s, rng 42, `runs/mp_bf_solaris/`): 27102 → 27083 (−19 ms). P1: −13 ms, P3: −6 ms.
- **BF run 2** (30 min, rng 999, `runs/mp_bf_solaris4/`): 27083 → **27081 (−2 ms, total −21 ms)**. P1 achou 27081; P2/P3 não melhoraram mais.
- **BF focado no início** (5 min, janela 0–3500 ms, `runs/bf_solaris_inicio/`): 0 melhoria — início já convergido.
- **BF run 7** (900 s, rng 555, `runs/mp_bf_solaris7/`): terminou sem encontrar melhorias (apenas start+seed+analysis, sem fases P1–P4 executadas). Best mantido em 27081.
- **Beam search** (`scripts/custom/beam_search_solaris.mjs`): rodado com 60s de orçamento — segmento 0 não melhorou, segmentos 1+ não tiveram candidatos válidos (targetProg/posição não batiam). Sem melhoria.
- **CMA-ES** (`scripts/custom/cma_es_solaris.mjs`): **rodando agora** (900 s, rng 42, pop=16, gens=100, sigma=0.3, ksMs=100ms). Perturba um *duty de steering suave* por setor de 100 ms (linha do carro, não toggle binário) — diferente do BF que já esgotou.
- Verificado do zero (`verify_replay.mjs`: `finished=true`, `finishFrames=27081`, `finishSec=27.081`, `speed=306.8`, `pos=(-60.75,82.41,-286.10)`).
- Artefatos: `runs/mp_bf_solaris/{best.replay,best.json,result.txt,progress.log}` (27081, fonte mp_bf_solaris4).
- Regra mantida: nada enviado ao leaderboard.

### `sim.cjs` (offline simulator do wjairplane) — FUNCIONANDO com Solaris ✅
- O usuário capturou `msgs.json` (messageType 0, 186 trackParts) e `track.json` (messageType 3, trackData + mountainVertices) no celular via console do navegador.
- Arquivos salvos: `scripts/custom/sim_assets/msgs.json` (14 MB) + `scripts/custom/sim_assets/tracks/solaris.json` (391 KB).
- `sim.js` renomeado para `sim.cjs` (package.json tem `"type": "module"`).
- **Fix do "memory access out of bounds":** reescrito baseado no `sim/engine.mjs` — carrega `polytrack_physics.js` em `vm.runInNewContext` com sandbox isolado, chama `PolyTrackSim({ wasmBinary })` diretamente. Funciona com tracks grandes (186 partes).
- **Verificação:** `sim.cjs` rodou o replay do Solaris (27081 frames) com `finishFrames=27081`, `maxImp=0` — idêntico ao `mp_bf.mjs`.
- APIs: `createSim()`, `run(recordingB64, targetFrames)`, `initFast()`, `verify(toggles, maxFrames)`, `encodeRecording(lists)`, `decodePos(last)`.
- Uso: `node -e "..." TRACK=solaris`

### Ferramentas TAS disponíveis para o Solaris
| Ferramenta | Descrição | Uso |
|------------|-----------|-----|
| `beam_search_solaris.mjs` | Beam search segmentado com snapshots + splice | `node scripts/custom/beam_search_solaris.mjs <base.replay> <budgetSec> <seed> [track] [route] [beamWidth] [muts] [segMs] [maxDiff]` |
| `cma_es_solaris.mjs` | CMA-ES contínuo — duty de steering suave por setor 100 ms | `node scripts/custom/cma_es_solaris.mjs <base.replay> <budgetSec> <seed> [track] [popSize] [gens] [sigma] [ksMs] [offFrom] [offTo]` |
| `mp_bf.mjs` | Bruteforce multi-process v2 (toggle-shifting estruturado) | já rodado 4x, best = 27081 |
| `verify_replay.mjs` | Verificação do zero sem savestate | `node scripts/custom/verify_replay.mjs <track> <replay>` |


Código de export fornecido pelo usuário (`track3.txt`): **"(1)glitch all the way" by
cheeze**, trackId `71ffa31b…3412`. WR do leaderboard (69 entradas): `Zayn(TAS)`,
**5656 f (5.656 s)** — seed verificado do zero (`maxImp=765`: batida faz parte do
estilo glitch). Salvo em `inputs/wr_glitch.replay` (+ `inputs/wr_leaderboard_glitch.json`).

**Descoberta estrutural:** a volta inteira acontece a **y≈385-390 m** — o carro
"teleporta" para essa altitude nos primeiros ~50 frames e roda numa caixa de
27×25×5 m. O `build_route.mjs` (grafo de peças) não cobre o caminho real (só 63 m /
4 nós), e uma rota curta demais mata todos os candidatos do mp_bf (rejeição
off-route >40 m e stall por falta de progresso). Solução: novo
**`scripts/custom/build_route_from_replay.mjs`** — dirige o replay da frame 0 e grava
as posições (≥1.5 m de separação) como polilinha: rota de 65.6 m / 39 pontos com
100% de cobertura (`route_glitch_traj.json`).

**BF** (1800 s, rng 42, 7 procs, 16 477 evals): **5656 → 5640 (-16 ms)**, tudo no P1
(5655→5648→5647→5646→5644→5643→5641→5640). P2 desativa sozinho (rota de 65 m ⇒ 1
segmento); P3 e P4 zeraram em 2 rounds — run interrompida pelo usuário na convergência.
Verificado do zero (`finishFrames=5640`, 85.4 km/h no finish).

**Análise momento a momento** (novo `scripts/custom/analyze_moments.mjs`: blocos de
400 ms, engasgos, colisões, delta por decíleo da rota): ~2.15 s dos 5.64 s são
**espera forçada** — (1) abertura em ré/deslize <15 km/h por ~1.94 s com 9+2 colisões
(imp até 765), idêntica no WR; (2) parada total f=3692-3913 (221-227 frames a spd=0
em (-5.0, 390.4, -6.3)) — WR e BF começam a esperar no MESMO frame (gatilho/ciclo do
glitch), e o BF já encurtou a espera em 6 frames. O trecho rápido (d3-d10) anda a
85 km/h; os -16 ms vieram da espera + meio da volta.

Run focada pós-espera (`--win-after 3900`, novo parâmetro do mp_bf que restringe
mutações/varreduras/ES a toques ≥ frame — 900 s, rng 7, interrompida pelo usuário):
**0 melhorias em 6664 evals** (230 rounds do P1 só em janelas 3900-5200/4600-5640) —
o trecho pós-espera também está convergido; só há 4 toggles ≥ 3900 no best (a sprint
roda com o gás segurado desde 1610). **5640 confirmado como best final.**

Artefatos: `runs/mp_bf_glitch{,_win}/{best.replay,best.json,result.txt,progress.log}`,
`vendor/polytrack/0.6.3/tracks/custom/glitch_all_the_way.track`, `route_glitch_traj.json`.
Regra mantida: nada enviado ao leaderboard.

## Comandos

```bash
# preparar assets (uma vez)
python3 scripts/custom/make_init_payload_polysim.py --bin ../candidates/polysim/simulation_assets.bin --out vendor/polytrack/0.6.3/init_payload.bin
node sim/benchmark.mjs
node scripts/custom/build_route.mjs
# treinar / retomar (checkpoint a cada update)
.venv/bin/python train/custom_ppo.py --run-dir runs/twisty_ppo_phaseA --num-envs 8 --hidden-dim 128 --substeps 30 --total-steps 3000000
.venv/bin/python train/custom_ppo.py --run-dir runs/twisty_ppo_phaseA --resume runs/twisty_ppo_phaseA/latest_model.pt --num-envs 8 --hidden-dim 128 --substeps 30 --total-steps 3000000
# fine-tune a 10 ms
.venv/bin/python train/custom_ppo.py --run-dir runs/twisty_ppo_phaseB10ms --resume runs/twisty_ppo_phaseA/best_model.pt --num-envs 8 --hidden-dim 128 --substeps 10 --total-steps 1000000
# avaliar guloso do zero / reproduzir melhor tempo
.venv/bin/python train/custom_eval.py --checkpoint runs/twisty_ppo_phaseA/best_model.pt --substeps 10
node scripts/custom/verify_replay.mjs vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track inputs/best.replay
# bruteforce estilo TMInterface (etapa 7, pivô atual): node bf.mjs <seed.replay> <budgetSec> <seed> <maxTimeDiff> <modifyProb> <track> <winMin> <winMax> <outDir>
node scripts/custom/bf.mjs inputs/wr.replay 300 4 200 0.5 vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track 12000 15642 runs/bf_final
node scripts/custom/verify_replay.mjs vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track runs/bf_final/best.replay
# assistir ao replay (viewer WebGL local; já testado HTTP 200 nesta máquina)
node scripts/viewer.mjs inputs/best.replay --track vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track
# comparar lado a lado com o WR original:
node scripts/viewer.mjs inputs/best.replay --track vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track --ghost inputs/wr.replay
# bruteforce multi-process v2 sobre o WR do KJSAGE (etapa 8):
node scripts/custom/mp_bf.mjs --seconds 1800 --procs 7 --rng 42 --out runs/mp_bf_kjsage
node scripts/custom/mp_bf.mjs --analyze   # só analisa o seed (trajetória/impactos/segmentos) e sai
# verificar o melhor encontrado do zero:
node scripts/custom/verify_replay.mjs vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track runs/mp_bf_kjsage/best.replay
# bruteforce sobre o WR do "SmallLoop" (etapa 9):
node scripts/custom/mp_bf.mjs --seed inputs/wr_smallloop.replay --track vendor/polytrack/0.6.3/tracks/custom/smallloop.track --route route_smallloop.json --seconds 1800 --procs 7 --rng 42 --out runs/mp_bf_smallloop
node scripts/custom/verify_replay.mjs vendor/polytrack/0.6.3/tracks/custom/smallloop.track runs/mp_bf_smallloop/best.replay
# "(1)glitch all the way" (etapa 10) — rota pela trajetória do replay (grafo de peças não cobre o "voo" a y≈385):
node scripts/custom/build_route_from_replay.mjs vendor/polytrack/0.6.3/tracks/custom/glitch_all_the_way.track inputs/wr_glitch.replay route_glitch_traj.json 1.5
node scripts/custom/mp_bf.mjs --seed inputs/wr_glitch.replay --track vendor/polytrack/0.6.3/tracks/custom/glitch_all_the_way.track --route route_glitch_traj.json --seconds 1800 --procs 7 --rng 42 --out runs/mp_bf_glitch
node scripts/custom/verify_replay.mjs vendor/polytrack/0.6.3/tracks/custom/glitch_all_the_way.track runs/mp_bf_glitch/best.replay
# análise momento a momento (blocos/engasgos/colisões/delta por decíleo):
node scripts/custom/analyze_moments.mjs <track> <replayA> <replayB> [route.json]
```
Abrir no navegador do aparelho: `http://localhost:4173`. No jogo vanilla, replays
são assistidos pelas entradas do leaderboard da pista (o nosso replay NÃO foi
submetido, conforme as regras) — o viewer local é o caminho para ver o arquivo.

## Remoção do mod PolyRL (esta data)

A pedido do usuário, o mod `PolyRL` foi **removido completamente**:
- Pasta local `mod_ghost/` apagada.
- Repositório GitHub `Zash60/polyrl-mod` deletado (`gh repo delete Zash60/polyrl-mod --yes`), o que removeu automaticamente o GitHub Pages `https://zash60.github.io/polyrl-mod/`.
- Não há mais endpoint `latest` pra o PML baixar; o painel PolyRL não pode ser instalado nem atualizado.
- Recomendação ao usuário: descarregar (Unload) e remover a entrada do mod na lista do PML, e tocar em "Clear ghost records" antes de abrir a tela de leaderboard da pista (se a versão instalada tiver o botão).

O replayviewer (`Zash60/replayviewer`, v1.0.1, apelido KJSAGE) **não** foi removido — continua disponível em `https://zash60.github.io/replayviewer/`.

---

## Estrutura atual (após limpeza — foco exclusivo no Solaris)

```
polytrack-rl/
├── LOG.md                          # este arquivo
├── package.json / package-lock.json
├── track.txt                       # código de export do Solaris
├── track8.txt                      # cópia do código do Solaris
├── route_solaris.json              # rota construída da trajetória do WR
├── vendor/polytrack/0.6.3/         # assets do jogo (WASM, JS, .track)
│   └── tracks/custom/polytrack24pNp9m2uq.track
├── sim/                            # engine WASM (engine.mjs, replay.mjs, track.mjs)
├── scripts/custom/
│   ├── mp_bf.mjs                   # bruteforce multi-process v2 (principal)
│   ├── sim.cjs                     # simulador offline (WASM direto, sem navegador)
│   ├── verify_replay.mjs           # verificação do zero sem savestate
│   └── sim_assets/
│       ├── msgs.json               # Init do simulation worker (186 trackParts)
│       ├── tracks/solaris.json     # trackData + mountainVertices do Solaris
│       ├── polytrack_physics.js
│       ├── polytrack_physics.wasm
│       └── worker.js
└── runs/mp_bf_solaris/             # best atual: 27081 frames (27.081 s)
    ├── best.replay
    ├── best.json
    └── result.txt
```

### Comandos rápidos (apenas o essencial)

```bash
# verificar o best do zero
node scripts/custom/verify_replay.mjs vendor/polytrack/0.6.3/tracks/custom/polytrack24pNp9m2uq.track runs/mp_bf_solaris/best.replay

# rodar bruteforce no Solaris
node scripts/custom/mp_bf.mjs --seed runs/mp_bf_solaris/best.replay --track vendor/polytrack/0.6.3/tracks/custom/polytrack24pNp9m2uq.track --route route_solaris.json --seconds 900 --procs 7 --rng 42 --out runs/mp_bf_solaris

# testar o simulador offline
node -e "const { createSim } = require('./scripts/custom/sim.cjs'); ..." TRACK=solaris
```

### Best atual do Solaris

| Track | WR oficial | Nosso melhor BF | Diferença | Verificado |
|-------|-----------|-----------------|-----------|------------|
| Solaris | 27102 (27.102 s) | **27081 (27.081 s)** | −21 ms | ✅ do zero |

---

## Mod TAS Mobile (PML) — 1.0.2

- Hooks (`preInit`/`init`/`postInit`/`onGameLoad`) viraram campos arrow: `PolyMod` os define na instância e escondia os métodos.
- Settings, decoder de replay (`Blob.stream().pipeThrough`), `ghost.keys` e slider corrigidos. Testado só em Node + jsdom, não no jogo.
- Versão nova porque o PML cacheia o código por versão (IndexedDB).
- **Pendente:** slow motion, TAS playback e "Wait for me" não funcionam (mixins type 0 ignorados no sim worker; falta postMessage página → worker; não usar INSERT com as âncoras atuais).
- **Pendente:** confirmar no aparelho se o botão Load funciona.

## Mod TAS Mobile — 1.0.3
- Botões de toque (◀ ▶ ▲ ▼ CP ↺) enviam keydown/keyup (`e.code`) em `window`; painel recolhido no botão "TAS". Testado só em jsdom.

## Mod TAS Mobile — 1.0.6
- Slow motion: mixins INSERT no sim worker (escala o relógio e o frame do input), controlados por BroadcastChannel. Só registra se os tokens existirem.
- Upload ao leaderboard/verifyRecordings (kodub) bloqueado enquanto o mod está carregado. Sem o mod, um record local salvo ainda pode ser reenviado.
- "Wait for me" removido do painel (não funcionava). Testado só em Node, não no app.

## Mod TAS Mobile — 1.0.7
- Botão "Meu replay": lista e copia os replays dos recordes pessoais salvos no aparelho (chaves `*_record_*`). Testado só em jsdom.
