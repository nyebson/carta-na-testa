# Carta na Testa

Party game multiplayer em tempo real construído com **Node.js + Express + Socket.io** e frontend responsivo em HTML/CSS/JS vanilla (sem build step e sem WebRTC).

## Funcionalidades

- Salas em memória com código de 4 letras (2 a 8 jogadores).
- Máquina de estados: `LOBBY` → `ASSIGN_CARDS` → `PLAYING` → `REVEAL` → `ROUND_END`.
- Projeção anti-cheat no servidor (`sanitizeRoomStateForPlayer`): o próprio jogador nunca recebe sua carta enquanto ela estiver oculta.
- Reconexão automática via `sessionToken` salvo no `localStorage`.
- Opções de sala: tamanho do tabuleiro (`24` ou `32`), Modo Vidas (`off` ou `2` a `5`) e cartas repetidas.
- Grid de eliminação 100% local (salvo no `localStorage`) com busca rápida e contador de cartas restantes.
- Suporte a baralho customizado colado pelo host (mínimo de 24 palavras únicas, 1 por linha).
- Sons sintéticos opcionais via Web Audio API com botão de mudo.

## Baralhos incluídos (`/decks`)

Todos os baralhos possuem **32 cartas** e são carregados automaticamente na inicialização do servidor:

- `animais.json` — Animais
- `cultura_pop_brasil.json` — Cultura Pop Brasil
- `famosos.json` — Famosos
- `filmes.json` — Filmes
- `futebol.json` — Futebol
- `series.json` — Séries
- `videogames.json` — Jogos de Video Game

Para adicionar um novo baralho, basta criar um arquivo `.json` em `decks/` no formato:

```json
{
  "id": "meu_baralho",
  "title": "Meu Baralho",
  "cards": [
    { "id": "carta_1", "label": "Carta 1" }
  ]
}
```

## Como rodar localmente

```bash
npm install
npm start
```

Acesse `http://localhost:3000`.

## Variáveis de ambiente opcionais

- `PORT` (padrão `3000`)
- `ASSIGN_CARDS_DURATION_MS` (padrão `1500`)
- `REVEAL_DURATION_MS` (padrão `2500`)
- `ROOM_CLEANUP_TTL_MS` (padrão `1800000` — 30 min para salas sem jogadores conectados)

## Publicação no Render

Este repositório já inclui o blueprint `render.yaml`.

1. No painel do Render, clique em **New → Blueprint** (ou **Web Service**).
2. Conecte este repositório do GitHub.
3. Confirme as configurações:
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
4. Clique em **Create / Deploy**.
