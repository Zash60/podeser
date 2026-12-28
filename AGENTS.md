# PolyTrack TAS/RL — instruções para agente

Repo: `/home/polytrack-rl` (Android aarch64, node v22, 7 workers).  
Trabalho em português (PT-BR). Nenhum envio ao leaderboard (regra LOG.md).  
Physics/WASM **nunca** toca; todo ganho verificado do zero (`verify_replay.mjs`, frame 0).

---

## Regras do repo

- **LOG.md**: fonte da verdade sobre etapas/estado. Todo novo achado vai lá.
- `scripts/custom/verify_replay.mjs`: valida um replay de frame 0 (sem savestate).
- Nenhum replay derivado é enviado ao leaderboard oficial — ToS do PolyTrack proíbe "manipulated leaderboard records". O mod PolyRL v0.1.3+ **bloqueia** o auto-upload do `syncRecord` (POST `vps.kodub.com/v6/leaderboard`).
- TV/replay local no celular: o record local (ghost) não sai do aparelho. Só não abrir a tela de leaderboard da pista com record local + mod descarregado (re-envia automático).

---

## Bruteforce (mp_bf.mjs)

Uso padrão: `node scripts/custom/mp_bf.mjs --seed <replay> --track <track> --route <route.json> --seconds N --procs 7 --rng S --out runs/...`  
Fases: P1 hill-climb → P2 segmentos encadeados (linha de trabalho) → P3 coordinate descent → P4 ES de resíduos. Verificação do zero a cada ganho.

Parâmetros úteis:
- `--win-after N` — restringe mutações/varredura/ES a toques ≥ frame N (foco pós-espera/glitch).
- `--analyze` — só analisa o seed e sai.

Resultados finais (verify do zero OK):

| Pista | WR | Nosso BF | Arquivo |
|---|---|---|---|
| Twisty Turny II. | 9967 | **9924** (-43 ms) | `runs/mp_bf_kjsage/best.replay` |
| SmallLoop | 4081 | **3933** (-148 ms) | `runs/mp_bf_smallloop3/best.replay` |
| (1)glitch all the way | 5656 | **5640** (-16 ms) | `runs/mp_bf_glitch/best.replay` |

Scripts auxiliares: `build_route.mjs` (grafo de peças), `build_route_from_replay.mjs` (rota da trajetória — para pistas onde o grafo não cobre o caminho real, ex: glitch), `analyze_moments.mjs` (blocos/engasgos/colisões/delta por decíleo), `viewer.mjs` (HTTP 4173, `--ghost` para lado a lado).

Render vídeo 3D: não existe script ativo; foi removido (`render_compare.mjs` apagado).

---

## Ghosts no jogo (mod PolyRL — PML)

⚠️ **REMOVIDO** — o mod `PolyRL` (pasta `mod_ghost/`) e o repositório GitHub
`Zash60/polyrl-mod` foram deletados a pedido do usuário. Não há mais endpoint
`latest` pra o PML baixar.

Se ainda tiver o mod carregado no PML/APK do aparelho: descarregue (Unload) o mod
PolyRL na tela de Mods do PML e remova a entrada da lista. Toque em "Clear ghost
records" antes de abrir a tela de leaderboard da pista (se a versão instalada
tiver o botão), para evitar re-upload do record local ao kodub.

Os artifacts locais dos ghosts (replays verificados) continuam em
`runs/mp_bf_*/best.replay` — podem ser reembutidos em um novo mod se desejar.

O nome do ghost no jogo é o **nickname do perfil** do jogador (não do record).
Para ficar "KJSAGE": definir o nickname do perfil como KJSAGE no jogo.

---

## Replay Viewer (PML)

Mod `replayviewer` publicado em `https://zash60.github.io/replayviewer/` (manifest `latest` → **1.0.1**). Adiciona botão "Load replay" na tela de leaderboard; cola o **code + frames**. Versão 1.0.1 exibe o apelido **KJSAGE** nos replays carregados (patch de 1 string sobre o original de cwcinc). Nada enviado ao servidor.

---

## Comandos rápidos

```bash
# verificar um replay do zero
node scripts/custom/verify_replay.mjs <track> <replay>

# construir rota a partir de um replay (pistas sem rota boa)
node scripts/custom/build_route_from_replay.mjs <track> <replay> <out.json> [1.5]

# analisar onde ganhar tempo
node scripts/custom/analyze_moments.mjs <track> <replayA> <replayB> [route.json]

# viewer lado a lado (abrir http://localhost:4173)
node scripts/custom/viewer.mjs <replayA> --track <track> --ghost <replayB> --no-open

# empurrar mod para o GitHub Pages (helper de credenciais do git não funciona no Android)
TOKEN=$(gh auth token)
git push "https://x-access-token:${TOKEN}@github.com/Zash60/<repo>.git" main
```

---

## Estado atual

- Nenhum processo `mp_bf` ou `viewer` rodando.
- `runs/` limpo (~4 MB, só artefatos reais).
- Replays BF finais estão em `runs/mp_bf_*/best.replay` com o code impresso no `best.json`/tela.
- LOG.md tem o histórico completo por etapa (8, 9, 10).