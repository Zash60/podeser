# Ver replay via mod_ghost no Android (PolyModLoader APK)

## ⚠️ MOD POLYRL REMOVIDO — NÃO ESTÁ MAIS DISPONÍVEL

O mod `PolyRL` (mod_ghost/) e o repositório GitHub `Zash60/polyrl-mod` (GitHub Pages)
foram **removidos a pedido do usuário** nesta data. Não há mais endpoint `latest` pra
o PML baixar, então o painel PolyRL não pode ser instalado nem atualizado.

Se você ainda tem o mod carregado no PML/APK:
- **Descarregue (Unload)** o mod PolyRL na tela de Mods do PML.
- Depois remova a entrada da lista (URL `https://zash60.github.io/polyrl-mod/`).
- Para eliminar o risco de re-upload do record local ao kodub, toque em **"Clear ghost records"** (se a versão instalada tiver o botão) **antes** de abrir a tela de leaderboard da pista — ou apague o perfil do jogo se quiser zerar tudo.

O histórico completo (schema do record, bloqueio de upload, códigos BF por pista) fica
abaixo como referência.

## O que o mod_ghost fazia

`mod_ghost/0.1.1/main.mod.js` é um mod do **PolyModLoader** (PML) que roda
*dentro* do PolyTrack no Android. Ele:

- Exibe um painel fixo (tecla **P** para alternar) com status e botões.
- **v0.1.1 — ghost embutido:** o replay BF de **9.924 s** (`runs/mp_bf_kjsage/best.replay`,
  verificado do zero) já vai embutido no mod. O botão **"Ghost 9.924s (BF)"** grava a
  gravação no slot de personal-best do `localStorage` do jogo e o sistema de ghost
  nativo do PolyTrack a re-simula frame a frame contra a física real — exatamente o
  ground-truth de "este replay termina a pista?". **Não precisa do brain/WebSocket.**
- **v0.1.2 — correção do schema do record:** o ghost da v0.1.1 nunca aparecia porque o
  mod escrevia um schema antigo (`{frames, recording, nickname, isSelf}`). Lendo o
  `main.bundle.js` do jogo 0.6.3, o `loadRecord()` real exige
  `{uploadId: null, tokenHash: sha256(tokenDoPerfil), frames, recording}` nas chaves
  `polytrack_v5_prod_record_<slot>_{default,undeterministic}_<trackId>` (e rejeita
  qualquer outra forma). A v0.1.2 lê o perfil do usuário
  (`polytrack_v5_prod_user_<slot>`), calcula `sha256(token)` via WebCrypto (o jogo usa
  js-sha256 — idêntico para token ASCII) e escreve as **duas** chaves (o estado de
  determinismo do aparelho é desconhecido).
- **v0.1.3 — BLOQUEIO de upload ao leaderboard (IMPORTANTE):** o jogo 0.6.3 faz
  **auto-upload** do record local quando a tela de leaderboard de uma pista abre
  (`recordsService.syncRecord`: existe record local + sem entrada no servidor →
  `POST vps.kodub.com/v6/leaderboard`). Como o mod arma o ghost escrevendo um record
  local, **abrir a leaderboard sem o bloqueio envia a volta de 9.924 s como se fosse do
  jogador** — foi assim que ela apareceu no leaderboard oficial (violação dos ToS do
  PolyTrack: "manipulated leaderboard records"). A v0.1.3 intercepta `XMLHttpRequest`/
  `fetch` e neutraliza todo método ≠ GET para o endpoint `leaderboard` do kodub (o jogo
  engole o erro no `.catch` que já tem; browsing da leaderboard e ghost continuam
  normais). O painel mostra "Leaderboard uploads: BLOCKED" e ganhou o botão
  **"Clear ghost record"** (apaga as chaves do record — sem record local, não há o que
  auto-enviar). **O bloqueio vale enquanto o mod estiver carregado**; desmontar o mod
  reativa envios reais (deliberado).
- **v0.1.4 — ghosts multi-pista:** `EMBEDDED_GHOSTS` carrega uma entrada por pista
  (`trackId` + `frames` + `recording`) e o painel tem um botão por pista:
  **"Ghost SmallLoop (BF)"** (volta do BF sobre o WR oficial de "SmallLoop" de
  ThatsRude — seed 4081f) e **"Ghost Twisty 9.924s (BF)"** (o de sempre). Armar
  escreve o record sob o `trackId` daquela pista; **"Clear ghost records"** apaga as
  chaves das duas. O bloqueio de upload (v0.1.3) é por endpoint — vale para qualquer
  pista.
- **v0.1.5 — SmallLoop 3.934 s:** segunda run do BF (900 s, rng 42, seed 3966):
  P4/ES −13 ms + P1 round 2 −10 ms → **3934 f (3.934 s)**, verificado do zero.
  Cumulativo vs o WR oficial de 4.081 s: **−147 ms (−3.6%)**.
- Pode armar ghosts vindos do brain local (`ws://127.0.0.1:8766`), capturar demos e
  exportar gravações (opcional).

**Pistas com ghost embutido:**
- "Twisty Turny Track of Fun II." de Donny — `trackId f9f8e9cf…398fff`
- "SmallLoop" de ThatsRude — `trackId a9dba9a1…3785c`

## Replays disponíveis

| Replay | Tempo | Observação |
|---|---|---|
| `runs/mp_bf_smallloop2/best.replay` | **3.934 s** | nosso best em "SmallLoop" (2 runs do BF multi-process v2: 4081→3966→3934, **-147 ms** vs WR oficial; verificado do zero, 71.5 km/h no finish) — **embutido no mod v0.1.5** |
| `inputs/wr_smallloop.replay` | 4.081 s | WR oficial de "SmallLoop" (######_fan2.0), verificado do zero |
| `runs/mp_bf_kjsage/best.replay` | **9.924 s** | nosso best em "Twisty Turny" (BF multi-process v2, **-43 ms** vs WR oficial; verificado do zero, 363.0 km/h no finish) — **embutido no mod v0.1.1** |
| `inputs/wr_kjsage.replay` | 9.967 s | WR oficial do KJSAGE (leaderboard), verificado do zero |
| `inputs/best.replay` | 12.585 s | best antigo (BF encadeado sobre o WR do piw-piw) |

---

## Passo 1 — Instalar o PolyModLoader APK

O guia oficial está em <https://polymodloader.com/howtoplay/>: o app é baixado da
página de releases do PML. No navegador do Android:

1. Acesse <https://codeberg.org/polytrackmods/PolyModLoader/releases>
   (espelho: <https://git.polymodloader.com/polytrackmods/PolyModLoader/releases>).
2. Na release estável mais nova (v0.6.3-3), baixe o asset **`PolyModLoader.apk`** (~15 MiB).
3. Instale o APK (Android vai pedir permissão para "instalar apps desconhecidos" —
   autorize para o navegador/gerenciador de arquivos usado).
4. O app **não atualiza sozinho**: de vez em quando volte à página de releases.

Alternativas sem instalação:
- **Web:** <https://web.polymodloader.com> funciona no navegador do Android (e desktop).
- **app.asar:** dá para substituir o `app.asar` de uma instalação PolyTrack/PML existente.

Obs.: o PML "puro" é minimal por design — a UI de mods vem do **PMLCore** (mod padrão
do ecossistema). Se o APK não mostrar forma de adicionar mods, instale o PMLCore antes.

## Passo 2 — Carregar o mod_ghost no PML

**Estrutura exigida pelo PML (pós-0.6.0)** — a URL do mod aponta para a **raiz**
(da pasta que contém o `manifest.json`), nunca para o `main.mod.js` direto:

```text
mod_ghost/                  ← raiz do mod (URL = http://127.0.0.1:8000/)
|-- manifest.json           ← { name, id, author, latest: { "0.6.3": "0.1.1" } }
|-- serve.py                ← servidor com CORS (opcional, recomendado)
`-- 0.1.1/                  ← pasta da versão (semver válido)
    |-- main.mod.js
    `-- version.json        ← { targets: ["0.6.3"], dependencies: [], main: "main.mod.js" }
```

> **Como o PML resolve (lido do código, `src/PolyModLoader.ts`, método `addMod`):**
> 1. `fetch(<URL>/manifest.json)` → se version = `latest`, resolve
>    `latest["0.6.3"]` → `"0.1.1"` (a versão do app PML é 0.6.3, conf. package.json)
> 2. `fetch(<URL>/0.1.1/version.json)` → `{ targets, main }`
>    (`addMod` exige `targets` contendo a versão do jogo)
> 3. `import(<URL>/0.1.1/main.mod.js)` (precisa de MIME `application/javascript`)
>
> Qualquer falha de fetch cai no catch-all:
> `Couldn't find mod manifest or version json for "<url>"`.

### ⚠️ Servidor local NÃO funciona no APK (descoberto lendo o código)

O APK do PML é um app **Capacitor** que carrega o jogo de
`https://app-polytrack-android.polymodloader.com` (conf. `capacitor.config.json`
do repo PML-Mobile). WebView com origem **https** bloqueia `fetch` para
`http://127.0.0.1` (**mixed content**) — a requisição nem chega ao servidor, e o
PML mostra o catch-all acima. Sintoma: o log do `serve.py` fica só com `HEAD /`
e probes de OUTRO app escaneando a porta (`/health`, `/v1/models` — ignore-os).
O `serve.py` só serviria para testes em browser desktop; no APK o mod **precisa
estar em https**.

### Solução: GitHub Pages (já no ar) — repo `Zash60/polyrl-mod`

O mod é hospedado em **https://github.com/Zash60/polyrl-mod** (repo público —
só os arquivos do mod, sem segredos; Pages gratuito exige repo público).
Verificado: manifest/version/json em `application/json` e o `main.mod.js` em
`application/javascript` (essencial para o `import()`).

Na tela **Add** do PML (menu Mods do PMLCore):
- **Mod URL (Pages):** `https://zash60.github.io/polyrl-mod/`
- **Mod URL (CDN oficial do PML, alternativa):** `https://cdn.polymodloader.com/gh/Zash60/polyrl-mod/main/`
- **Version:** `latest` (ou `0.1.1` explícita — mesmo resultado)

Depois: **Add** → **Load** no mod da lista → **Apply** (recarrega a página).

Para atualizar o mod no futuro: edite os arquivos no repo (ou faça push de
`mod_ghost/` local). Neste aparelho o helper de credenciais do git não funciona
com o gh — use o token direto:
```bash
cd /tmp/opencode/polyrl-mod   # clone local do repo do mod
# ... editar arquivos ...
git add -A && git commit -m "update"
git push "https://x-access-token:$(gh auth token)@github.com/Zash60/polyrl-mod.git" main
```
O Pages reconstrói em ~1 min.

## Passo 3 — Ver o ghost no jogo (SmallLoop ou Twisty)

1. Abra o PolyTrack (PML) e entre na pista do ghost desejado:
   **"SmallLoop"** (ThatsRude) ou **"Twisty Turny Track of Fun II."** (Donny).
2. O painel PolyRL aparece **por padrão** no canto superior direito. No celular não
   existe tecla P: o **chip flutuante "PolyRL"** (canto superior esquerdo) mostra/esconde
   o painel — toque nele se o painel sumir. (Com teclado físico, a tecla **P** também
   funciona.)
3. Toque no botão da pista: **"Ghost SmallLoop 3.934s (BF)"** ou
   **"Ghost Twisty 9.924s (BF)"** → status vira *"<Pista> ghost armed (Nf, slot M) —
   restart the track"*.
4. (Re)inicie a pista: o ghost nativo roda a volta de **3.934 s** (SmallLoop) ou
   **9.924 s** (Twisty).

Status possíveis do botão:
- *"no profile — drive one lap in the game first"* → o jogo ainda não tem perfil de
  usuário (`polytrack_v5_prod_user_<slot>`): jogue/termine uma volta qualquer e toque de novo.
- *"ghost write failed: …"* → mensagem do erro (localStorage bloqueado etc.).
- **Atenção:** armar o ghost **sobrescreve o PB local desta pista** no slot ativo (o
  jogo passa a tratar 9.924 s como seu recorde e o ghost como sua volta).
- Após atualizar o mod, **remova a entrada do mod na lista do PML e adicione de novo**
  (URL `https://zash60.github.io/polyrl-mod/`, version `latest`), depois **Load** +
  **Apply** — o PML cacheia a versão antiga no IndexedDB.
- **Com o record do ghost no localStorage, NÃO abra a tela de leaderboard da pista sem
  o mod v0.1.3 carregado** (auto-upload — ver acima). Se o kodub remover a entrada do
  leaderboard, abrir a leaderboard de novo **re-envia** o record local; com a v0.1.3
  isso está bloqueado, e o botão "Clear ghost records" apaga os records locais de vez
  (todas as pistas embutidas).

## Passo 4 — Confirmar no jogo

Após carregar o ghost, o jogo deve mostrar:
- Tempo: **9.924 s** (9924 frames)
- Velocidade de chegada: ~**363 km/h**
- Posição de chegada: detetor de finish em (450, 30, 160) — o nosso termina em (449.74, 27.34, 159.68)

Se o tempo bater e não houver colisão visível, o replay é válido no jogo real.

### Opção B — replay colado direto (sem mod)

O `.replay` é importável no PolyTrack 0.6.3 nativo (5 canais de toggle, zlib, base64url).
Copie a linha abaixo (best de 9.924 s) e cole no sistema de replay/personal-best do jogo
na pista do KJSAGE/Donny:

```
eNo1yzEKgmAchvHfv4_PwUGkLQQHL5CLa2do9xhBQ_cKXKLdm1iX0ISe4eWBlydIhZJz4ZrcSzc-yYUmtPQhOPgxZ8e_1NmLLkzbcuLNwMKD595-k3F7K93erzkZC4k
```

---

## Bruteforce que gerou o replay (nesta máquina)

O best de 9.924 s saiu do **bruteforce multi-process v2** (`scripts/custom/mp_bf.mjs`,
ver Etapa 8 do `LOG.md`): rodada de 1800 s, 7 workers, 10 809 evals, 9967 → 9924.

```bash
# rodar de novo / retomar do best atual:
node scripts/custom/mp_bf.mjs --seconds 1800 --procs 7 --rng 42 --out runs/mp_bf_kjsage
node scripts/custom/mp_bf.mjs --seed runs/mp_bf_kjsage/best.replay --seconds 1800 --rng 77 --out runs/mp_bf_kjsage2

# verificar qualquer replay do zero (regra do repo):
node scripts/custom/verify_replay.mjs vendor/polytrack/0.6.3/tracks/custom/twisty_turny_ii.track runs/mp_bf_kjsage/best.replay
```

Para embutir um replay novo no mod: atualize `EMBEDDED_GHOST` em
`mod_ghost/0.1.1/main.mod.js` (`frames` + `recording` do `best.json`/`best.replay`
verificado) e recarregue o mod no PML.

**Regra da tarefa:** replays derivados de WR alheio não são submetidos ao leaderboard —
ficam como artefatos locais verificados.