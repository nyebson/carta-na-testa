'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const cors = require('cors');
const express = require('express');
const { Server } = require('socket.io');

// ---------------------------------------------------------------------------
// Configurações do servidor (compatível com Render)
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const ASSIGN_CARDS_DURATION_MS = Number(process.env.ASSIGN_CARDS_DURATION_MS) || 1500;
const REVEAL_DURATION_MS = Number(process.env.REVEAL_DURATION_MS) || 2500;
const ROOM_CLEANUP_TTL_MS = Number(process.env.ROOM_CLEANUP_TTL_MS) || 30 * 60 * 1000;
const DECKS_DIR = path.join(__dirname, 'decks');

// ---------------------------------------------------------------------------
// Constantes do jogo e máquina de estados
// ---------------------------------------------------------------------------
const GAME_STATES = Object.freeze({
  LOBBY: 'LOBBY',
  ASSIGN_CARDS: 'ASSIGN_CARDS',
  PLAYING: 'PLAYING',
  REVEAL: 'REVEAL',
  ROUND_END: 'ROUND_END',
});

const MIN_PLAYERS = 2;
const MAX_PLAYERS = 8;
const MAX_PLAYER_NAME_LENGTH = 24;
const MIN_CUSTOM_DECK_WORDS = 24;
const VALID_BOARD_SIZES = new Set([24, 32]);
const VALID_LIVES_MIN = 2;
const VALID_LIVES_MAX = 5;
const ROOM_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const ROOM_CODE_LENGTH = 4;

const DEFAULT_OPTIONS = Object.freeze({
  boardSize: 24,
  livesMode: 'off',
  allowRepeatedCards: false,
});

// ---------------------------------------------------------------------------
// Estado global em memória
// ---------------------------------------------------------------------------
/** @type {Map<string, { id: string, title: string, isCustom: boolean, cards: Array<{ id: string, label: string }> }>} */
const builtInDecks = new Map();
/** @type {Map<string, object>} */
const rooms = new Map();

// ---------------------------------------------------------------------------
// Utilitários gerais
// ---------------------------------------------------------------------------

/**
 * Normaliza texto para comparação tolerante a maiúsculas, acentos e espaços extras.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeText(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
}

/**
 * Sanitiza o nome do jogador.
 * @param {unknown} rawName
 * @returns {{ ok: true, name: string } | { ok: false, code: string, message: string }}
 */
function validatePlayerName(rawName) {
  if (typeof rawName !== 'string') {
    return { ok: false, code: 'INVALID_NAME', message: 'O nome do jogador deve ser um texto válido.' };
  }
  const name = rawName.trim().replace(/\s+/g, ' ');
  if (name.length < 1 || name.length > MAX_PLAYER_NAME_LENGTH) {
    return {
      ok: false,
      code: 'INVALID_NAME',
      message: `O nome do jogador deve ter entre 1 e ${MAX_PLAYER_NAME_LENGTH} caracteres.`,
    };
  }
  return { ok: true, name };
}

/**
 * Normaliza o código da sala para 4 letras maiúsculas.
 * @param {unknown} rawCode
 * @returns {string}
 */
function normalizeRoomCode(rawCode) {
  return typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
}

/**
 * Embaralha uma cópia do array usando Fisher-Yates.
 * @template T
 * @param {T[]} items
 * @returns {T[]}
 */
function shuffleArray(items) {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Gera um código único de sala com 4 letras maiúsculas (A-Z).
 * @returns {string}
 */
function generateRoomCode() {
  for (let attempt = 0; attempt < 10000; attempt += 1) {
    let code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
      code += ROOM_CODE_ALPHABET[crypto.randomInt(0, ROOM_CODE_ALPHABET.length)];
    }
    if (!rooms.has(code)) {
      return code;
    }
  }
  throw new Error('Não foi possível gerar um código de sala único.');
}

// ---------------------------------------------------------------------------
// Carregador dinâmico de baralhos (/decks) e baralho customizado
// ---------------------------------------------------------------------------

/**
 * Valida e carrega todos os arquivos .json da pasta /decks para a memória.
 * Arquivos inválidos geram aviso no log sem derrubar o servidor.
 * @param {string} decksDir
 */
function loadDecksFromDirectory(decksDir) {
  builtInDecks.clear();

  if (!fs.existsSync(decksDir)) {
    console.warn(`[decks] Pasta não encontrada: ${decksDir}`);
    return;
  }

  const files = fs.readdirSync(decksDir).filter((file) => file.toLowerCase().endsWith('.json'));

  for (const file of files) {
    const fullPath = path.join(decksDir, file);
    try {
      const rawContent = fs.readFileSync(fullPath, 'utf8');
      const parsed = JSON.parse(rawContent);

      if (
        !parsed ||
        typeof parsed.id !== 'string' ||
        !parsed.id.trim() ||
        typeof parsed.title !== 'string' ||
        !parsed.title.trim() ||
        !Array.isArray(parsed.cards) ||
        parsed.cards.length === 0
      ) {
        console.warn(`[decks] Arquivo ignorado por formato inválido: ${file}`);
        continue;
      }

      const seenIds = new Set();
      const validCards = [];
      let isValid = true;

      for (const card of parsed.cards) {
        if (
          !card ||
          typeof card.id !== 'string' ||
          !card.id.trim() ||
          typeof card.label !== 'string' ||
          !card.label.trim()
        ) {
          isValid = false;
          break;
        }
        const cardId = card.id.trim();
        if (seenIds.has(cardId)) {
          continue;
        }
        seenIds.add(cardId);
        const cardObj = { id: cardId, label: card.label.trim() };
        if (typeof card.image === 'string' && card.image.trim()) {
          cardObj.image = card.image.trim();
        }
        validCards.push(cardObj);
      }

      if (!isValid || validCards.length === 0) {
        console.warn(`[decks] Arquivo ignorado por cartas inválidas: ${file}`);
        continue;
      }

      const deckId = parsed.id.trim();
      builtInDecks.set(deckId, {
        id: deckId,
        title: parsed.title.trim(),
        isCustom: false,
        cards: validCards,
      });
    } catch (error) {
      console.warn(`[decks] Erro ao carregar "${file}": ${error.message}`);
    }
  }

  console.log(`[decks] ${builtInDecks.size} baralho(s) carregado(s) de ${decksDir}`);
}

/**
 * Retorna um resumo leve dos baralhos nativos disponíveis.
 * @returns {Array<{ id: string, title: string, cardCount: number }>}
 */
function getAvailableDecksSummary() {
  return Array.from(builtInDecks.values()).map((deck) => ({
    id: deck.id,
    title: deck.title,
    cardCount: deck.cards.length,
  }));
}

/**
 * Constrói e valida um baralho customizado enviado pelo host (mínimo de 24 palavras distintas).
 * Aceita array de strings ou objetos com a propriedade `label`.
 * @param {unknown} rawWords
 * @param {unknown} rawTitle
 * @returns {{ ok: true, deck: { id: string, title: string, isCustom: true, cards: Array<{ id: string, label: string }> } } | { ok: false, code: string, message: string }}
 */
function buildCustomDeck(rawWords, rawTitle) {
  if (!Array.isArray(rawWords)) {
    return {
      ok: false,
      code: 'INVALID_CUSTOM_DECK',
      message: 'O baralho customizado deve ser enviado como um array de palavras.',
    };
  }

  const uniqueNormalized = new Set();
  const labels = [];

  for (const item of rawWords) {
    const rawLabel = typeof item === 'string' ? item : item && typeof item.label === 'string' ? item.label : '';
    const label = rawLabel.trim().replace(/\s+/g, ' ');
    if (!label) {
      continue;
    }
    const norm = normalizeText(label);
    if (!norm || uniqueNormalized.has(norm)) {
      continue;
    }
    uniqueNormalized.add(norm);
    labels.push(label);
  }

  if (labels.length < MIN_CUSTOM_DECK_WORDS) {
    return {
      ok: false,
      code: 'INVALID_CUSTOM_DECK',
      message: `O baralho customizado precisa ter no mínimo ${MIN_CUSTOM_DECK_WORDS} palavras válidas e distintas (recebidas: ${labels.length}).`,
    };
  }

  const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : 'Baralho Customizado';

  return {
    ok: true,
    deck: {
      id: 'custom',
      title,
      isCustom: true,
      cards: labels.map((label, index) => ({
        id: `custom_${index + 1}`,
        label,
      })),
    },
  };
}

/**
 * Resolve o baralho solicitado a partir de `customDeck` ou `deckId`.
 * @param {{ deckId?: unknown, customDeck?: unknown, customDeckTitle?: unknown }} input
 * @param {object|null} fallbackDeck
 * @returns {{ ok: true, deck: object } | { ok: false, code: string, message: string }}
 */
function resolveDeck(input, fallbackDeck = null) {
  const { deckId, customDeck, customDeckTitle } = input || {};

  if (customDeck !== undefined && customDeck !== null) {
    // Permite tanto array direto quanto { title, cards/words }
    if (Array.isArray(customDeck)) {
      return buildCustomDeck(customDeck, customDeckTitle);
    }
    if (typeof customDeck === 'object') {
      const words = Array.isArray(customDeck.words)
        ? customDeck.words
        : Array.isArray(customDeck.cards)
          ? customDeck.cards
          : null;
      return buildCustomDeck(words, customDeck.title ?? customDeckTitle);
    }
    return {
      ok: false,
      code: 'INVALID_CUSTOM_DECK',
      message: 'Formato inválido para baralho customizado.',
    };
  }

  if (deckId !== undefined && deckId !== null && deckId !== '') {
    if (typeof deckId !== 'string' || !builtInDecks.has(deckId.trim())) {
      return {
        ok: false,
        code: 'DECK_NOT_FOUND',
        message: 'Baralho solicitado não encontrado.',
      };
    }
    const found = builtInDecks.get(deckId.trim());
    return {
      ok: true,
      deck: {
        id: found.id,
        title: found.title,
        isCustom: false,
        cards: found.cards.slice(),
      },
    };
  }

  if (fallbackDeck) {
    return { ok: true, deck: fallbackDeck };
  }

  const firstDeck = builtInDecks.values().next().value;
  if (!firstDeck) {
    return {
      ok: false,
      code: 'DECK_NOT_FOUND',
      message: 'Nenhum baralho padrão disponível no servidor.',
    };
  }

  return {
    ok: true,
    deck: {
      id: firstDeck.id,
      title: firstDeck.title,
      isCustom: false,
      cards: firstDeck.cards.slice(),
    },
  };
}

// ---------------------------------------------------------------------------
// Normalização e validação de opções da sala
// ---------------------------------------------------------------------------

/**
 * Normaliza e valida as opções da sala.
 * @param {unknown} rawOptions
 * @param {{ boardSize: number, livesMode: 'off'|number, allowRepeatedCards: boolean }} fallback
 * @returns {{ ok: true, options: { boardSize: number, livesMode: 'off'|number, allowRepeatedCards: boolean } } | { ok: false, code: string, message: string }}
 */
function normalizeRoomOptions(rawOptions, fallback = DEFAULT_OPTIONS) {
  const input = rawOptions && typeof rawOptions === 'object' ? rawOptions : {};

  // Tamanho do tabuleiro: 24 ou 32
  let boardSize = fallback.boardSize;
  if (input.boardSize !== undefined) {
    const parsedSize = Number(input.boardSize);
    if (!Number.isInteger(parsedSize) || !VALID_BOARD_SIZES.has(parsedSize)) {
      return {
        ok: false,
        code: 'INVALID_OPTIONS',
        message: 'O tamanho do tabuleiro deve ser 24 ou 32.',
      };
    }
    boardSize = parsedSize;
  }

  // Modo Vidas: 'off' ou inteiro de 2 a 5
  let livesMode = fallback.livesMode;
  if (input.livesMode !== undefined) {
    const rawLives = input.livesMode;
    if (rawLives === 'off' || rawLives === null || rawLives === false || rawLives === 0 || rawLives === '0') {
      livesMode = 'off';
    } else {
      const parsedLives = Number(rawLives);
      if (
        !Number.isInteger(parsedLives) ||
        parsedLives < VALID_LIVES_MIN ||
        parsedLives > VALID_LIVES_MAX
      ) {
        return {
          ok: false,
          code: 'INVALID_OPTIONS',
          message: `O Modo Vidas deve ser "off" ou um número inteiro entre ${VALID_LIVES_MIN} e ${VALID_LIVES_MAX}.`,
        };
      }
      livesMode = parsedLives;
    }
  }

  // Cartas repetidas: on/off ou boolean (aceita alias `repeatedCards`)
  let allowRepeatedCards = fallback.allowRepeatedCards;
  const rawRepeated =
    input.allowRepeatedCards !== undefined ? input.allowRepeatedCards : input.repeatedCards;
  if (rawRepeated !== undefined) {
    if (typeof rawRepeated === 'boolean') {
      allowRepeatedCards = rawRepeated;
    } else if (rawRepeated === 'on' || rawRepeated === 'true') {
      allowRepeatedCards = true;
    } else if (rawRepeated === 'off' || rawRepeated === 'false') {
      allowRepeatedCards = false;
    } else {
      return {
        ok: false,
        code: 'INVALID_OPTIONS',
        message: 'A opção de cartas repetidas deve ser booleana ou "on"/"off".',
      };
    }
  }

  return {
    ok: true,
    options: {
      boardSize,
      livesMode,
      allowRepeatedCards,
    },
  };
}

// ---------------------------------------------------------------------------
// Gerenciamento de timers e helpers da sala
// ---------------------------------------------------------------------------

function clearRoomStateTimer(room) {
  if (room.stateTimer) {
    clearTimeout(room.stateTimer);
    room.stateTimer = null;
  }
}

function clearRoomCleanupTimer(room) {
  if (room.cleanupTimer) {
    clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;
  }
}

function scheduleRoomCleanup(room) {
  clearRoomCleanupTimer(room);
  const allDisconnected = room.players.every((p) => !p.connected);
  if (!allDisconnected) {
    return;
  }
  room.cleanupTimer = setTimeout(() => {
    clearRoomStateTimer(room);
    rooms.delete(room.code);
  }, ROOM_CLEANUP_TTL_MS);
  if (typeof room.cleanupTimer.unref === 'function') {
    room.cleanupTimer.unref();
  }
}

function findPlayerById(room, playerId) {
  return room.players.find((p) => p.id === playerId) || null;
}

function getActivePlayers(room) {
  return room.players.filter((p) => !p.isEliminated && !p.hasGuessedCorrectly);
}

/**
 * Avança para o próximo jogador ativo na ordem de turnos.
 * @param {object} room
 * @returns {string|null}
 */
function advanceToNextActiveTurn(room) {
  if (!Array.isArray(room.turnOrder) || room.turnOrder.length === 0) {
    room.currentTurnIndex = 0;
    room.currentTurnPlayerId = null;
    return null;
  }

  const total = room.turnOrder.length;
  for (let step = 1; step <= total; step += 1) {
    const nextIndex = (room.currentTurnIndex + step) % total;
    const candidateId = room.turnOrder[nextIndex];
    const candidate = findPlayerById(room, candidateId);
    if (candidate && !candidate.isEliminated && !candidate.hasGuessedCorrectly) {
      room.currentTurnIndex = nextIndex;
      room.currentTurnPlayerId = candidate.id;
      return candidate.id;
    }
  }

  room.currentTurnPlayerId = null;
  return null;
}

/**
 * Verifica se a carta de um jogador deve ficar oculta na visão de `viewerPlayerId`.
 * @param {object} room
 * @param {object} targetPlayer
 * @param {string} viewerPlayerId
 * @returns {boolean}
 */
function shouldHideCardForViewer(room, targetPlayer, viewerPlayerId) {
  if (!targetPlayer.card) {
    return true;
  }
  if (targetPlayer.id !== viewerPlayerId) {
    return false;
  }
  // Para o próprio jogador: só revela no fim da rodada ou em REVEAL se acertou/foi eliminado.
  if (room.state === GAME_STATES.ROUND_END) {
    return false;
  }
  if (
    room.state === GAME_STATES.REVEAL &&
    (targetPlayer.hasGuessedCorrectly || targetPlayer.isEliminated)
  ) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Projeção Anti-Cheat Obrigatória
// ---------------------------------------------------------------------------

/**
 * Serializa uma carta preservando o campo opcional `image` quando presente.
 * @param {{ id: string, label: string, image?: string }|null} card
 * @returns {{ id: string, label: string, image?: string }|null}
 */
function serializeCard(card) {
  if (!card) return null;
  const serialized = { id: card.id, label: card.label };
  if (typeof card.image === 'string' && card.image.trim()) {
    serialized.image = card.image.trim();
  }
  return serialized;
}

/**
 * Projeta o estado da sala especificamente para um jogador (anti-cheat):
 * - Nunca expõe `sessionToken` nem `socketId`.
 * - Para o próprio jogador: envia `card: null` e `isCardHidden: true` enquanto sua carta estiver oculta.
 * - Para os demais jogadores: envia a carta real e `isCardHidden: false`.
 * - Em `revealInfo`: oculta `actualCard` caso o alvo seja o próprio jogador e ele continue em jogo.
 *
 * @param {object} room
 * @param {string} playerId
 * @returns {object}
 */
function sanitizeRoomStateForPlayer(room, playerId) {
  const players = room.players.map((p) => {
    const isSelf = p.id === playerId;
    const isCardHidden = shouldHideCardForViewer(room, p, playerId);

    return {
      id: p.id,
      name: p.name,
      isHost: p.isHost,
      isSelf,
      connected: p.connected,
      card: isCardHidden ? null : serializeCard(p.card),
      isCardHidden,
      lives: p.lives,
      hasGuessedCorrectly: p.hasGuessedCorrectly,
      isEliminated: p.isEliminated,
      lastGuess: p.lastGuess ? { ...p.lastGuess } : null,
    };
  });

  let sanitizedRevealInfo = null;
  if (room.revealInfo) {
    const targetPlayer = findPlayerById(room, room.revealInfo.playerId);
    const hideActualCard = targetPlayer
      ? shouldHideCardForViewer(room, targetPlayer, playerId)
      : false;

    sanitizedRevealInfo = {
      ...room.revealInfo,
      actualCard:
        hideActualCard || !room.revealInfo.actualCard
          ? null
          : serializeCard(room.revealInfo.actualCard),
    };
  }

  return {
    code: room.code,
    state: room.state,
    roundNumber: room.roundNumber,
    hostId: room.hostId,
    options: { ...room.options },
    deck: room.deck
      ? {
          id: room.deck.id,
          title: room.deck.title,
          isCustom: Boolean(room.deck.isCustom),
          cardCount: room.deck.cards.length,
        }
      : null,
    boardCards: room.boardCards.map((c) => serializeCard(c)),
    turnOrder: room.turnOrder.slice(),
    currentTurnIndex: room.currentTurnIndex,
    currentTurnPlayerId: room.currentTurnPlayerId,
    winnerId: room.winnerId,
    revealInfo: sanitizedRevealInfo,
    players,
    updatedAt: room.updatedAt,
  };
}

/**
 * Emite o estado sanitizado individualmente para cada jogador conectado na sala.
 * Nunca faz broadcast compartilhado de `room_state` para evitar vazamento de cartas.
 * @param {object} room
 */
function broadcastRoomState(room) {
  room.updatedAt = Date.now();
  for (const player of room.players) {
    if (player.connected && player.socketId) {
      io.to(player.socketId).emit('room_state', sanitizeRoomStateForPlayer(room, player.id));
    }
  }
}

/**
 * Conclui a fase REVEAL indo para ROUND_END (se a rodada acabou) ou de volta para PLAYING.
 * @param {object} room
 */
function finishRevealPhase(room) {
  clearRoomStateTimer(room);
  if (room.state !== GAME_STATES.REVEAL) {
    return;
  }

  const shouldEndRound = Boolean(room.revealInfo && room.revealInfo.endsRound);
  if (shouldEndRound) {
    room.state = GAME_STATES.ROUND_END;
    room.currentTurnPlayerId = null;
  } else {
    room.state = GAME_STATES.PLAYING;
    advanceToNextActiveTurn(room);
    if (!room.currentTurnPlayerId) {
      room.state = GAME_STATES.ROUND_END;
    }
  }

  broadcastRoomState(room);
}

// ---------------------------------------------------------------------------
// Inicialização do Express + HTTP + Socket.io
// ---------------------------------------------------------------------------
loadDecksFromDirectory(DECKS_DIR);

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Rota de saúde para monitoramento no Render
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    status: 'online',
    roomsCount: rooms.size,
    decksCount: builtInDecks.size,
  });
});

// Lista de baralhos carregados dinamicamente da pasta /decks
app.get('/decks', (_req, res) => {
  res.json({
    ok: true,
    decks: getAvailableDecksSummary(),
  });
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

// ---------------------------------------------------------------------------
// Helpers de resposta Socket.io (ack + room_error)
// ---------------------------------------------------------------------------
function replyError(socket, callback, event, code, message) {
  const error = { code, message };
  socket.emit('room_error', { event, ...error });
  if (typeof callback === 'function') {
    callback({ ok: false, error });
  }
}

function replySuccess(callback, data) {
  if (typeof callback === 'function') {
    callback({ ok: true, ...data });
  }
}

function getAuthenticatedSession(socket) {
  const roomCode = socket.data && socket.data.roomCode;
  const playerId = socket.data && socket.data.playerId;
  if (!roomCode || !playerId) {
    return null;
  }
  const room = rooms.get(roomCode);
  if (!room) {
    return null;
  }
  const player = findPlayerById(room, playerId);
  if (!player) {
    return null;
  }
  return { room, player };
}

// ---------------------------------------------------------------------------
// Eventos Socket.io
// ---------------------------------------------------------------------------
io.on('connection', (socket) => {
  // 1. create_room
  socket.on('create_room', (payload, callback) => {
    const data = payload && typeof payload === 'object' ? payload : {};
    const nameResult = validatePlayerName(data.playerName);
    if (!nameResult.ok) {
      return replyError(socket, callback, 'create_room', nameResult.code, nameResult.message);
    }

    const optionsResult = normalizeRoomOptions(data.options, DEFAULT_OPTIONS);
    if (!optionsResult.ok) {
      return replyError(socket, callback, 'create_room', optionsResult.code, optionsResult.message);
    }

    const deckResult = resolveDeck(data, null);
    if (!deckResult.ok) {
      return replyError(socket, callback, 'create_room', deckResult.code, deckResult.message);
    }

    const code = generateRoomCode();
    const playerId = crypto.randomUUID();
    const sessionToken = crypto.randomBytes(24).toString('hex');

    const hostPlayer = {
      id: playerId,
      sessionToken,
      socketId: socket.id,
      name: nameResult.name,
      isHost: true,
      connected: true,
      card: null,
      lives: null,
      hasGuessedCorrectly: false,
      isEliminated: false,
      lastGuess: null,
    };

    const room = {
      code,
      state: GAME_STATES.LOBBY,
      roundNumber: 0,
      hostId: playerId,
      options: optionsResult.options,
      deck: deckResult.deck,
      boardCards: [],
      turnOrder: [],
      currentTurnIndex: 0,
      currentTurnPlayerId: null,
      winnerId: null,
      revealInfo: null,
      players: [hostPlayer],
      stateTimer: null,
      cleanupTimer: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.playerId = playerId;

    const sanitizedRoom = sanitizeRoomStateForPlayer(room, playerId);
    replySuccess(callback, {
      roomCode: code,
      playerId,
      sessionToken,
      room: sanitizedRoom,
      availableDecks: getAvailableDecksSummary(),
    });
    broadcastRoomState(room);
  });

  // 2. join_room
  socket.on('join_room', (payload, callback) => {
    const data = payload && typeof payload === 'object' ? payload : {};
    const code = normalizeRoomCode(data.roomCode);
    const room = rooms.get(code);

    if (!room) {
      return replyError(socket, callback, 'join_room', 'ROOM_NOT_FOUND', 'Sala não encontrada.');
    }
    if (room.state !== GAME_STATES.LOBBY) {
      return replyError(
        socket,
        callback,
        'join_room',
        'INVALID_STATE',
        'Só é possível entrar na sala enquanto ela estiver no LOBBY.'
      );
    }
    if (room.players.length >= MAX_PLAYERS) {
      return replyError(
        socket,
        callback,
        'join_room',
        'ROOM_FULL',
        `A sala atingiu o limite máximo de ${MAX_PLAYERS} jogadores.`
      );
    }

    const nameResult = validatePlayerName(data.playerName);
    if (!nameResult.ok) {
      return replyError(socket, callback, 'join_room', nameResult.code, nameResult.message);
    }

    const normalizedName = normalizeText(nameResult.name);
    const nameAlreadyUsed = room.players.some((p) => normalizeText(p.name) === normalizedName);
    if (nameAlreadyUsed) {
      return replyError(
        socket,
        callback,
        'join_room',
        'NAME_TAKEN',
        'Já existe um jogador com esse nome nesta sala.'
      );
    }

    const playerId = crypto.randomUUID();
    const sessionToken = crypto.randomBytes(24).toString('hex');

    room.players.push({
      id: playerId,
      sessionToken,
      socketId: socket.id,
      name: nameResult.name,
      isHost: false,
      connected: true,
      card: null,
      lives: null,
      hasGuessedCorrectly: false,
      isEliminated: false,
      lastGuess: null,
    });

    clearRoomCleanupTimer(room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.playerId = playerId;

    const sanitizedRoom = sanitizeRoomStateForPlayer(room, playerId);
    replySuccess(callback, {
      roomCode: code,
      playerId,
      sessionToken,
      room: sanitizedRoom,
    });
    broadcastRoomState(room);
  });

  // 3. rejoin_room
  socket.on('rejoin_room', (payload, callback) => {
    const data = payload && typeof payload === 'object' ? payload : {};
    const code = normalizeRoomCode(data.roomCode);
    const token = typeof data.sessionToken === 'string' ? data.sessionToken.trim() : '';

    const room = rooms.get(code);
    if (!room) {
      return replyError(socket, callback, 'rejoin_room', 'ROOM_NOT_FOUND', 'Sala não encontrada.');
    }
    if (!token) {
      return replyError(socket, callback, 'rejoin_room', 'INVALID_TOKEN', 'sessionToken inválido.');
    }

    const player = room.players.find((p) => p.sessionToken === token);
    if (!player) {
      return replyError(
        socket,
        callback,
        'rejoin_room',
        'UNAUTHORIZED',
        'Sessão não encontrada nesta sala.'
      );
    }

    // Se havia outra conexão ativa do mesmo jogador, remove da sala
    if (player.socketId && player.socketId !== socket.id) {
      const oldSocket = io.sockets.sockets.get(player.socketId);
      if (oldSocket) {
        oldSocket.leave(code);
        oldSocket.data.roomCode = null;
        oldSocket.data.playerId = null;
      }
    }

    clearRoomCleanupTimer(room);
    player.socketId = socket.id;
    player.connected = true;

    socket.join(code);
    socket.data.roomCode = code;
    socket.data.playerId = player.id;

    const sanitizedRoom = sanitizeRoomStateForPlayer(room, player.id);
    replySuccess(callback, {
      roomCode: code,
      playerId: player.id,
      sessionToken: player.sessionToken,
      room: sanitizedRoom,
    });
    broadcastRoomState(room);
  });

  // 4. start_round
  socket.on('start_round', (payload, callback) => {
    const session = getAuthenticatedSession(socket);
    if (!session) {
      return replyError(socket, callback, 'start_round', 'UNAUTHORIZED', 'Jogador não autenticado em uma sala.');
    }
    const { room, player } = session;

    if (!player.isHost) {
      return replyError(socket, callback, 'start_round', 'FORBIDDEN', 'Apenas o host pode iniciar a rodada.');
    }
    if (room.state !== GAME_STATES.LOBBY) {
      return replyError(
        socket,
        callback,
        'start_round',
        'INVALID_STATE',
        'A rodada só pode ser iniciada a partir do estado LOBBY.'
      );
    }
    if (room.players.length < MIN_PLAYERS || room.players.length > MAX_PLAYERS) {
      return replyError(
        socket,
        callback,
        'start_round',
        'INVALID_PLAYER_COUNT',
        `É necessário entre ${MIN_PLAYERS} e ${MAX_PLAYERS} jogadores para iniciar.`
      );
    }

    const data = payload && typeof payload === 'object' ? payload : {};

    const optionsResult = normalizeRoomOptions(data.options, room.options);
    if (!optionsResult.ok) {
      return replyError(socket, callback, 'start_round', optionsResult.code, optionsResult.message);
    }

    const deckResult = resolveDeck(data, room.deck);
    if (!deckResult.ok) {
      return replyError(socket, callback, 'start_round', deckResult.code, deckResult.message);
    }

    const nextOptions = optionsResult.options;
    const nextDeck = deckResult.deck;

    if (nextDeck.cards.length < nextOptions.boardSize) {
      return replyError(
        socket,
        callback,
        'start_round',
        'INSUFFICIENT_CARDS',
        `O baralho selecionado possui ${nextDeck.cards.length} carta(s), mas o tabuleiro exige ${nextOptions.boardSize}.`
      );
    }

    clearRoomStateTimer(room);

    room.options = nextOptions;
    room.deck = nextDeck;
    room.roundNumber += 1;
    room.state = GAME_STATES.ASSIGN_CARDS;
    room.winnerId = null;
    room.revealInfo = null;

    // Seleciona as cartas do tabuleiro (24 ou 32)
    room.boardCards = shuffleArray(nextDeck.cards).slice(0, nextOptions.boardSize);

    // Distribui cartas a partir do tabuleiro (com ou sem repetição)
    const shuffledPool = shuffleArray(room.boardCards);
    for (let i = 0; i < room.players.length; i += 1) {
      const p = room.players[i];
      const assignedCard = nextOptions.allowRepeatedCards
        ? room.boardCards[crypto.randomInt(0, room.boardCards.length)]
        : shuffledPool[i];

      p.card = serializeCard(assignedCard);
      p.lives = nextOptions.livesMode === 'off' ? null : nextOptions.livesMode;
      p.hasGuessedCorrectly = false;
      p.isEliminated = false;
      p.lastGuess = null;
    }

    // Define ordem aleatória de turnos
    room.turnOrder = shuffleArray(room.players.map((p) => p.id));
    room.currentTurnIndex = 0;
    room.currentTurnPlayerId = room.turnOrder[0] || null;

    const sanitizedForHost = sanitizeRoomStateForPlayer(room, player.id);
    replySuccess(callback, { room: sanitizedForHost });
    broadcastRoomState(room);

    // Avança automaticamente de ASSIGN_CARDS para PLAYING
    room.stateTimer = setTimeout(() => {
      room.stateTimer = null;
      if (room.state === GAME_STATES.ASSIGN_CARDS) {
        room.state = GAME_STATES.PLAYING;
        broadcastRoomState(room);
      }
    }, ASSIGN_CARDS_DURATION_MS);
  });

  // 5. next_turn
  socket.on('next_turn', (_payload, callback) => {
    const session = getAuthenticatedSession(socket);
    if (!session) {
      return replyError(socket, callback, 'next_turn', 'UNAUTHORIZED', 'Jogador não autenticado em uma sala.');
    }
    const { room, player } = session;

    const isAllowedActor = player.isHost || room.currentTurnPlayerId === player.id;
    if (!isAllowedActor) {
      return replyError(
        socket,
        callback,
        'next_turn',
        'FORBIDDEN',
        'Apenas o jogador da vez ou o host pode avançar o turno.'
      );
    }

    if (room.state === GAME_STATES.REVEAL) {
      finishRevealPhase(room);
      return replySuccess(callback, { room: sanitizeRoomStateForPlayer(room, player.id) });
    }

    if (room.state !== GAME_STATES.PLAYING) {
      return replyError(
        socket,
        callback,
        'next_turn',
        'INVALID_STATE',
        'Só é possível avançar o turno nos estados PLAYING ou REVEAL.'
      );
    }

    advanceToNextActiveTurn(room);
    if (!room.currentTurnPlayerId) {
      room.state = GAME_STATES.ROUND_END;
    }

    const sanitized = sanitizeRoomStateForPlayer(room, player.id);
    replySuccess(callback, { room: sanitized });
    broadcastRoomState(room);
  });

  // 6. submit_guess
  socket.on('submit_guess', (payload, callback) => {
    const session = getAuthenticatedSession(socket);
    if (!session) {
      return replyError(socket, callback, 'submit_guess', 'UNAUTHORIZED', 'Jogador não autenticado em uma sala.');
    }
    const { room, player } = session;

    if (room.state !== GAME_STATES.PLAYING) {
      return replyError(
        socket,
        callback,
        'submit_guess',
        'INVALID_STATE',
        'Só é possível enviar um palpite durante o estado PLAYING.'
      );
    }
    if (room.currentTurnPlayerId !== player.id) {
      return replyError(socket, callback, 'submit_guess', 'NOT_YOUR_TURN', 'Não é o seu turno.');
    }
    if (player.isEliminated || player.hasGuessedCorrectly || !player.card) {
      return replyError(
        socket,
        callback,
        'submit_guess',
        'PLAYER_INACTIVE',
        'Você não pode enviar palpites neste momento.'
      );
    }

    const data = payload && typeof payload === 'object' ? payload : {};
    const cardId = typeof data.cardId === 'string' && data.cardId.trim() ? data.cardId.trim() : null;
    const guessText = typeof data.guess === 'string' && data.guess.trim() ? data.guess.trim() : null;

    if (!cardId && !guessText) {
      return replyError(
        socket,
        callback,
        'submit_guess',
        'INVALID_GUESS',
        'Informe `cardId` ou `guess` para enviar um palpite.'
      );
    }

    const correct = cardId
      ? cardId === player.card.id
      : normalizeText(guessText) === normalizeText(player.card.label);

    const guessedBoardCard = cardId ? room.boardCards.find((c) => c.id === cardId) || null : null;
    const submittedLabel = guessText || (guessedBoardCard ? guessedBoardCard.label : cardId);

    player.lastGuess = {
      cardId,
      guess: submittedLabel,
      correct,
      at: Date.now(),
    };

    let endsRound = false;
    let reason = 'WRONG_GUESS';

    if (correct) {
      player.hasGuessedCorrectly = true;
      room.winnerId = player.id;
      endsRound = true;
      reason = 'PLAYER_GUESSED_CORRECTLY';
    } else if (room.options.livesMode !== 'off' && typeof player.lives === 'number') {
      player.lives = Math.max(0, player.lives - 1);
      if (player.lives === 0) {
        player.isEliminated = true;
        reason = 'PLAYER_ELIMINATED';
      }

      const remainingActive = getActivePlayers(room);
      if (remainingActive.length <= 1) {
        room.winnerId = remainingActive.length === 1 ? remainingActive[0].id : null;
        endsRound = true;
        reason = 'LAST_PLAYER_STANDING';
      }
    }

    room.state = GAME_STATES.REVEAL;
    room.revealInfo = {
      playerId: player.id,
      playerName: player.name,
      guess: submittedLabel,
      guessedCardId: cardId,
      correct,
      livesRemaining: player.lives,
      eliminated: player.isEliminated,
      endsRound,
      reason,
      actualCard: serializeCard(player.card),
    };

    const sanitized = sanitizeRoomStateForPlayer(room, player.id);
    replySuccess(callback, {
      correct,
      endsRound,
      room: sanitized,
    });
    broadcastRoomState(room);

    clearRoomStateTimer(room);
    room.stateTimer = setTimeout(() => {
      finishRevealPhase(room);
    }, REVEAL_DURATION_MS);
  });

  // 7. reset_round
  socket.on('reset_round', (_payload, callback) => {
    const session = getAuthenticatedSession(socket);
    if (!session) {
      return replyError(socket, callback, 'reset_round', 'UNAUTHORIZED', 'Jogador não autenticado em uma sala.');
    }
    const { room, player } = session;

    if (!player.isHost) {
      return replyError(socket, callback, 'reset_round', 'FORBIDDEN', 'Apenas o host pode reiniciar a rodada.');
    }

    clearRoomStateTimer(room);

    room.state = GAME_STATES.LOBBY;
    room.boardCards = [];
    room.turnOrder = [];
    room.currentTurnIndex = 0;
    room.currentTurnPlayerId = null;
    room.winnerId = null;
    room.revealInfo = null;

    for (const p of room.players) {
      p.card = null;
      p.lives = null;
      p.hasGuessedCorrectly = false;
      p.isEliminated = false;
      p.lastGuess = null;
    }

    const sanitized = sanitizeRoomStateForPlayer(room, player.id);
    replySuccess(callback, { room: sanitized });
    broadcastRoomState(room);
  });

  // Desconexão: mantém o jogador na sala para suportar rejoin_room via sessionToken
  socket.on('disconnect', () => {
    const session = getAuthenticatedSession(socket);
    if (!session) {
      return;
    }
    const { room, player } = session;

    // Ignora caso o jogador já tenha reconectado por outro socket
    if (player.socketId !== socket.id) {
      return;
    }

    player.connected = false;
    player.socketId = null;

    broadcastRoomState(room);
    scheduleRoomCleanup(room);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[carta-na-testa] Servidor rodando na porta ${PORT}`);
});
