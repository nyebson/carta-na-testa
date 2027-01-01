'use strict';

(() => {
  // -------------------------------------------------------------------------
  // Constantes de armazenamento local e regras
  // -------------------------------------------------------------------------
  const SESSION_KEY = 'carta_na_testa_session';
  const MUTE_KEY = 'carta_na_testa_muted';
  const ELIM_PREFIX = 'carta_na_testa_elim_';
  const CUSTOM_DECK_VALUE = '__custom__';
  const MIN_CUSTOM_WORDS = 24;

  // -------------------------------------------------------------------------
  // Estado do cliente
  // -------------------------------------------------------------------------
  const state = {
    socket: null,
    availableDecks: [],
    room: null,
    playerId: null,
    sessionToken: null,
    isMuted: loadMutePreference(),
    eliminatedIds: new Set(),
    eliminatedStorageKey: null,
    selectedGuessCardId: null,
    hostFormSyncedForKey: null,
    hasAttemptedRejoin: false,
  };

  // -------------------------------------------------------------------------
  // Utilitários
  // -------------------------------------------------------------------------
  function normalizeText(value) {
    return String(value ?? '')
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ');
  }

  function parseCustomDeckLines(rawText) {
    const seen = new Set();
    const words = [];
    const lines = String(rawText || '').split(/\r?\n/);

    for (const line of lines) {
      const cleaned = line.trim().replace(/\s+/g, ' ');
      if (!cleaned) continue;
      const norm = normalizeText(cleaned);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      words.push(cleaned);
    }

    return words;
  }

  function getSelectedRadioValue(name) {
    const checked = document.querySelector(`input[name="${name}"]:checked`);
    return checked ? checked.value : null;
  }

  function setRadioValue(name, value) {
    const target = document.querySelector(`input[name="${name}"][value="${String(value)}"]`);
    if (target) target.checked = true;
  }

  function saveSession(session) {
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch {
      // Ignora erro caso localStorage esteja indisponível
    }
  }

  function loadSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.roomCode && parsed.sessionToken) {
        return parsed;
      }
    } catch {
      // Ignora JSON inválido
    }
    return null;
  }

  function clearSession() {
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch {
      // Ignora erro
    }
  }

  function loadMutePreference() {
    try {
      return localStorage.getItem(MUTE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function saveMutePreference(muted) {
    try {
      localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
    } catch {
      // Ignora erro
    }
  }

  function loadEliminationsForRoom(room) {
    if (!room || !room.code || room.roundNumber < 1) {
      state.eliminatedIds = new Set();
      state.eliminatedStorageKey = null;
      return;
    }

    const key = `${ELIM_PREFIX}${room.code}_r${room.roundNumber}`;
    if (state.eliminatedStorageKey === key) {
      return;
    }

    state.eliminatedStorageKey = key;
    try {
      const raw = localStorage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : [];
      state.eliminatedIds = new Set(Array.isArray(parsed) ? parsed : []);
    } catch {
      state.eliminatedIds = new Set();
    }
  }

  function saveEliminations() {
    if (!state.eliminatedStorageKey) return;
    try {
      localStorage.setItem(state.eliminatedStorageKey, JSON.stringify(Array.from(state.eliminatedIds)));
    } catch {
      // Ignora erro
    }
  }

  // -------------------------------------------------------------------------
  // Motor de som sintético (Web Audio API)
  // -------------------------------------------------------------------------
  const SoundEngine = {
    ctx: null,

    unlock() {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      if (!this.ctx) {
        this.ctx = new AudioCtx();
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    },

    tone(freq, startOffset, duration, type, volume) {
      if (state.isMuted) return;
      const ctx = this.unlock();
      if (!ctx) return;

      const now = ctx.currentTime + startOffset;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(volume, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now);
      osc.stop(now + duration + 0.02);
    },

    playTurn() {
      this.tone(523.25, 0, 0.14, 'triangle', 0.12);
      this.tone(659.25, 0.11, 0.22, 'triangle', 0.14);
    },

    playSuccess() {
      this.tone(523.25, 0, 0.18, 'triangle', 0.15);
      this.tone(659.25, 0.1, 0.18, 'triangle', 0.15);
      this.tone(783.99, 0.2, 0.22, 'triangle', 0.16);
      this.tone(1046.5, 0.32, 0.42, 'sine', 0.16);
    },

    playError() {
      this.tone(240, 0, 0.18, 'sawtooth', 0.07);
      this.tone(185, 0.12, 0.26, 'sawtooth', 0.08);
    },
  };

  // -------------------------------------------------------------------------
  // Referências do DOM
  // -------------------------------------------------------------------------
  const el = {
    topbarRoomMeta: document.getElementById('topbar-room-meta'),
    topbarCode: document.getElementById('topbar-code'),
    topbarRound: document.getElementById('topbar-round'),
    topbarTurn: document.getElementById('topbar-turn-indicator'),
    btnMute: document.getElementById('btn-mute'),
    iconSoundOn: document.getElementById('icon-sound-on'),
    iconSoundOff: document.getElementById('icon-sound-off'),
    muteLabel: document.getElementById('mute-label'),
    btnLeaveRoom: document.getElementById('btn-leave-room'),

    viewHome: document.getElementById('view-home'),
    viewLobby: document.getElementById('view-lobby'),
    viewGame: document.getElementById('view-game'),

    tabCreate: document.getElementById('tab-create'),
    tabJoin: document.getElementById('tab-join'),
    formCreate: document.getElementById('form-create-room'),
    formJoin: document.getElementById('form-join-room'),
    createName: document.getElementById('create-name'),
    createDeckSelect: document.getElementById('create-deck-select'),
    createCustomBox: document.getElementById('create-custom-deck-box'),
    createCustomTitle: document.getElementById('create-custom-title'),
    createCustomWords: document.getElementById('create-custom-words'),
    createCustomCount: document.getElementById('create-custom-count'),
    createRepeated: document.getElementById('create-repeated-cards'),
    btnCreateSubmit: document.getElementById('btn-create-submit'),

    joinName: document.getElementById('join-name'),
    joinCode: document.getElementById('join-code'),
    btnJoinSubmit: document.getElementById('btn-join-submit'),

    lobbyRoomCode: document.getElementById('lobby-room-code'),
    btnCopyCode: document.getElementById('btn-copy-code'),
    lobbyPlayerCount: document.getElementById('lobby-player-count'),
    lobbyPlayersList: document.getElementById('lobby-players-list'),
    lobbyMinWarning: document.getElementById('lobby-min-warning'),

    lobbyHostControls: document.getElementById('lobby-host-controls'),
    lobbyDeckSelect: document.getElementById('lobby-deck-select'),
    lobbyCustomBox: document.getElementById('lobby-custom-deck-box'),
    lobbyCustomTitle: document.getElementById('lobby-custom-title'),
    lobbyCustomWords: document.getElementById('lobby-custom-words'),
    lobbyCustomCount: document.getElementById('lobby-custom-count'),
    lobbyRepeated: document.getElementById('lobby-repeated-cards'),
    btnStartRound: document.getElementById('btn-start-round'),

    lobbyGuestSummary: document.getElementById('lobby-guest-summary'),
    summaryDeck: document.getElementById('summary-deck'),
    summaryBoardSize: document.getElementById('summary-board-size'),
    summaryLives: document.getElementById('summary-lives'),
    summaryRepeated: document.getElementById('summary-repeated'),

    phaseBanner: document.getElementById('phase-banner'),
    phaseTitle: document.getElementById('phase-title'),
    phaseDescription: document.getElementById('phase-description'),
    btnSkipReveal: document.getElementById('btn-skip-reveal'),
    btnResetRound: document.getElementById('btn-reset-round'),

    playersGrid: document.getElementById('players-grid'),
    turnActions: document.getElementById('turn-actions'),
    btnOpenGuess: document.getElementById('btn-open-guess'),
    btnNextTurn: document.getElementById('btn-next-turn'),

    remainingCounter: document.getElementById('remaining-counter'),
    btnResetEliminations: document.getElementById('btn-reset-eliminations'),
    boardSearch: document.getElementById('board-search'),
    eliminationGrid: document.getElementById('elimination-grid'),
    boardEmptySearch: document.getElementById('board-empty-search'),

    guessModal: document.getElementById('guess-modal'),
    btnCloseGuess: document.getElementById('btn-close-guess'),
    btnCancelGuess: document.getElementById('btn-cancel-guess'),
    guessSearch: document.getElementById('guess-search'),
    guessCardsGrid: document.getElementById('guess-cards-grid'),
    guessEmptySearch: document.getElementById('guess-empty-search'),
    guessSelectedInfo: document.getElementById('guess-selected-info'),
    btnConfirmGuess: document.getElementById('btn-confirm-guess'),

    toastContainer: document.getElementById('toast-container'),
    confettiLayer: document.getElementById('confetti-layer'),
  };

  // -------------------------------------------------------------------------
  // Feedback visual: Toast & Confete
  // -------------------------------------------------------------------------
  function showToast(message, variant = 'info', duration = 3200) {
    const toast = document.createElement('div');
    toast.className = 'toast';
    if (variant === 'error') toast.classList.add('is-error');
    if (variant === 'success') toast.classList.add('is-success');
    toast.textContent = message;

    el.toastContainer.appendChild(toast);
    window.setTimeout(() => {
      toast.remove();
    }, duration);
  }

  function launchConfetti() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }

    const colors = ['#f0b94b', '#34d399', '#f6f1e3', '#fb923c', '#38bdf8'];
    const total = 48;

    for (let i = 0; i < total; i += 1) {
      const piece = document.createElement('span');
      piece.className = 'confetti-piece';
      piece.style.left = `${Math.random() * 100}%`;
      piece.style.backgroundColor = colors[i % colors.length];
      piece.style.setProperty('--fall-duration', `${1900 + Math.random() * 1200}ms`);
      piece.style.setProperty('--drift-x', `${(Math.random() - 0.5) * 180}px`);
      piece.style.setProperty('--spin', `${(Math.random() > 0.5 ? 1 : -1) * (360 + Math.random() * 540)}deg`);
      piece.style.animationDelay = `${Math.random() * 240}ms`;
      el.confettiLayer.appendChild(piece);

      window.setTimeout(() => {
        piece.remove();
      }, 3400);
    }
  }

  // -------------------------------------------------------------------------
  // Controle de Mudo
  // -------------------------------------------------------------------------
  function renderMuteButton() {
    el.btnMute.setAttribute('aria-pressed', state.isMuted ? 'true' : 'false');
    el.btnMute.setAttribute('aria-label', state.isMuted ? 'Ativar sons' : 'Silenciar sons');
    el.iconSoundOn.hidden = state.isMuted;
    el.iconSoundOff.hidden = !state.isMuted;
    el.muteLabel.textContent = state.isMuted ? 'Mudo' : 'Som';
  }

  // -------------------------------------------------------------------------
  // Carregamento e preenchimento de baralhos
  // -------------------------------------------------------------------------
  function populateDeckSelect(selectEl, preserveValue = true) {
    const previous = preserveValue ? selectEl.value : '';
    selectEl.innerHTML = '';

    for (const deck of state.availableDecks) {
      const opt = document.createElement('option');
      opt.value = deck.id;
      opt.textContent = `${deck.title} (${deck.cardCount} cartas)`;
      selectEl.appendChild(opt);
    }

    const customOpt = document.createElement('option');
    customOpt.value = CUSTOM_DECK_VALUE;
    customOpt.textContent = 'Baralho customizado (colar lista)';
    selectEl.appendChild(customOpt);

    if (previous && Array.from(selectEl.options).some((o) => o.value === previous)) {
      selectEl.value = previous;
    }
  }

  async function fetchAvailableDecks() {
    try {
      const res = await fetch('/decks');
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.ok && Array.isArray(data.decks)) {
        state.availableDecks = data.decks;
        populateDeckSelect(el.createDeckSelect);
        populateDeckSelect(el.lobbyDeckSelect);
        syncCustomDeckVisibility(el.createDeckSelect, el.createCustomBox);
        syncCustomDeckVisibility(el.lobbyDeckSelect, el.lobbyCustomBox);
      }
    } catch {
      showToast('Não foi possível carregar a lista de baralhos.', 'error');
    }
  }

  function syncCustomDeckVisibility(selectEl, boxEl) {
    boxEl.hidden = selectEl.value !== CUSTOM_DECK_VALUE;
  }

  function updateCustomDeckCounter(textareaEl, countEl, boardSizeRadioName) {
    const words = parseCustomDeckLines(textareaEl.value);
    const boardSize = Number(getSelectedRadioValue(boardSizeRadioName)) || 24;
    const minNeeded = Math.max(MIN_CUSTOM_WORDS, boardSize);
    countEl.textContent = `${words.length} / ${minNeeded} únicas`;
    countEl.classList.toggle('is-ready', words.length >= minNeeded);
    countEl.classList.toggle('is-insufficient', words.length > 0 && words.length < minNeeded);
  }

  function collectDeckAndOptions(config) {
    const boardSize = Number(getSelectedRadioValue(config.boardSizeName)) || 24;
    const rawLives = getSelectedRadioValue(config.livesModeName);
    const livesMode = rawLives === 'off' ? 'off' : Number(rawLives);
    const allowRepeatedCards = Boolean(config.repeatedEl.checked);
    const deckValue = config.deckSelectEl.value;

    const payload = {
      options: {
        boardSize,
        livesMode,
        allowRepeatedCards,
      },
    };

    if (deckValue === CUSTOM_DECK_VALUE) {
      const words = parseCustomDeckLines(config.customWordsEl.value);
      const minNeeded = Math.max(MIN_CUSTOM_WORDS, boardSize);
      if (words.length < minNeeded) {
        return {
          ok: false,
          message: `Informe pelo menos ${minNeeded} palavras únicas (1 por linha) para um tabuleiro de ${boardSize} cartas.`,
        };
      }
      payload.customDeck = words;
      const title = config.customTitleEl.value.trim();
      if (title) {
        payload.customDeckTitle = title;
      }
    } else if (deckValue) {
      payload.deckId = deckValue;
    }

    return { ok: true, payload };
  }

  // -------------------------------------------------------------------------
  // Renderização das Views
  // -------------------------------------------------------------------------
  function getSelfPlayer(room) {
    if (!room || !Array.isArray(room.players)) return null;
    return room.players.find((p) => p.isSelf || p.id === state.playerId) || null;
  }

  function showView(viewName) {
    el.viewHome.hidden = viewName !== 'home';
    el.viewLobby.hidden = viewName !== 'lobby';
    el.viewGame.hidden = viewName !== 'game';
  }

  function renderTopbar(room) {
    if (!room) {
      el.topbarRoomMeta.hidden = true;
      el.topbarTurn.hidden = true;
      el.btnLeaveRoom.hidden = true;
      return;
    }

    el.topbarRoomMeta.hidden = false;
    el.topbarCode.textContent = room.code;
    el.topbarRound.textContent = room.roundNumber > 0 ? `Rodada ${room.roundNumber}` : 'Lobby';
    el.btnLeaveRoom.hidden = false;

    if (room.state === 'PLAYING') {
      const self = getSelfPlayer(room);
      const isMyTurn = Boolean(self && room.currentTurnPlayerId === self.id);
      const activePlayer = room.players.find((p) => p.id === room.currentTurnPlayerId);
      el.topbarTurn.hidden = false;
      el.topbarTurn.textContent = isMyTurn
        ? 'Sua vez'
        : activePlayer
          ? `Vez de ${activePlayer.name}`
          : '';
    } else {
      el.topbarTurn.hidden = true;
    }
  }

  function renderLobby(room) {
    const self = getSelfPlayer(room);
    const isHost = Boolean(self && self.isHost);

    el.lobbyRoomCode.textContent = room.code;
    el.lobbyPlayerCount.textContent = `${room.players.length} / 8 jogadores`;

    // Lista de jogadores
    el.lobbyPlayersList.innerHTML = '';
    for (const p of room.players) {
      const li = document.createElement('li');
      li.className = 'roster-item';

      const nameGroup = document.createElement('div');
      nameGroup.className = 'roster-name-group';

      const avatar = document.createElement('span');
      avatar.className = 'roster-avatar';
      avatar.textContent = (p.name || '?').slice(0, 1).toUpperCase();
      avatar.setAttribute('aria-hidden', 'true');

      const textWrap = document.createElement('div');
      const nameEl = document.createElement('div');
      nameEl.className = 'roster-name';
      nameEl.textContent = p.isSelf ? `${p.name} (você)` : p.name;

      const roleEl = document.createElement('div');
      roleEl.className = 'roster-role';
      roleEl.textContent = p.isHost ? 'Host da sala' : 'Jogador';

      textWrap.appendChild(nameEl);
      textWrap.appendChild(roleEl);
      nameGroup.appendChild(avatar);
      nameGroup.appendChild(textWrap);

      const statusEl = document.createElement('span');
      statusEl.className = p.connected ? 'roster-status' : 'roster-status is-offline';
      statusEl.textContent = p.connected ? 'Online' : 'Offline';

      li.appendChild(nameGroup);
      li.appendChild(statusEl);
      el.lobbyPlayersList.appendChild(li);
    }

    el.lobbyMinWarning.hidden = room.players.length >= 2;

    if (isHost) {
      el.lobbyHostControls.hidden = false;
      el.lobbyGuestSummary.hidden = true;

      const syncKey = `${room.code}_${room.roundNumber}_${room.state}`;
      if (state.hostFormSyncedForKey !== syncKey) {
        state.hostFormSyncedForKey = syncKey;
        populateDeckSelect(el.lobbyDeckSelect, false);

        if (room.deck && room.deck.isCustom) {
          el.lobbyDeckSelect.value = CUSTOM_DECK_VALUE;
          if (!el.lobbyCustomTitle.value && room.deck.title) {
            el.lobbyCustomTitle.value = room.deck.title;
          }
        } else if (room.deck && room.deck.id) {
          el.lobbyDeckSelect.value = room.deck.id;
        }

        syncCustomDeckVisibility(el.lobbyDeckSelect, el.lobbyCustomBox);
        setRadioValue('lobbyBoardSize', room.options.boardSize);
        setRadioValue('lobbyLivesMode', room.options.livesMode);
        el.lobbyRepeated.checked = Boolean(room.options.allowRepeatedCards);
        updateCustomDeckCounter(el.lobbyCustomWords, el.lobbyCustomCount, 'lobbyBoardSize');
      }

      el.btnStartRound.disabled = room.players.length < 2;
    } else {
      el.lobbyHostControls.hidden = true;
      el.lobbyGuestSummary.hidden = false;

      el.summaryDeck.textContent = room.deck
        ? `${room.deck.title} (${room.deck.cardCount} cartas)`
        : '-';
      el.summaryBoardSize.textContent = `${room.options.boardSize} cartas`;
      el.summaryLives.textContent =
        room.options.livesMode === 'off' ? 'Desligado' : `${room.options.livesMode} vidas`;
      el.summaryRepeated.textContent = room.options.allowRepeatedCards ? 'Permitidas' : 'Sem repetição';
    }
  }

  function renderLives(livesCount, maxLives) {
    const wrap = document.createElement('span');
    wrap.className = 'lives-row';
    wrap.setAttribute('aria-label', `${livesCount} de ${maxLives} vidas`);

    for (let i = 0; i < maxLives; i += 1) {
      const heart = document.createElement('span');
      heart.textContent = '♥';
      if (i >= livesCount) {
        heart.className = 'life-heart-empty';
      }
      wrap.appendChild(heart);
    }
    return wrap;
  }

  function renderPhaseBanner(room) {
    const self = getSelfPlayer(room);
    const isHost = Boolean(self && self.isHost);
    const isMyTurn = Boolean(self && room.currentTurnPlayerId === self.id);
    const activePlayer = room.players.find((p) => p.id === room.currentTurnPlayerId);

    el.phaseBanner.className = 'phase-banner';
    el.btnSkipReveal.hidden = true;
    el.btnResetRound.hidden = true;

    if (room.state === 'ASSIGN_CARDS') {
      el.phaseTitle.textContent = 'Distribuindo cartas na testa';
      el.phaseDescription.textContent = 'Prepare suas perguntas. Cada jogador verá apenas as cartas dos outros.';
      return;
    }

    if (room.state === 'PLAYING') {
      if (isMyTurn) {
        el.phaseBanner.classList.add('is-my-turn');
        el.phaseTitle.textContent = 'É a sua vez';
        el.phaseDescription.textContent = 'Faça uma pergunta de sim ou não, passe a vez ou arrisque seu palpite.';
      } else {
        el.phaseTitle.textContent = activePlayer ? `Vez de ${activePlayer.name}` : 'Partida em andamento';
        el.phaseDescription.textContent = 'Responda às perguntas sem entregar a carta da testa.';
      }
      return;
    }

    if (room.state === 'REVEAL' && room.revealInfo) {
      const info = room.revealInfo;
      if (info.correct) {
        el.phaseBanner.classList.add('is-success');
        el.phaseTitle.textContent = `${info.playerName} acertou a carta`;
        el.phaseDescription.textContent = info.actualCard
          ? `Palpite certo: ${info.actualCard.label}.`
          : `Palpite certo: ${info.guess}.`;
      } else {
        el.phaseBanner.classList.add('is-error');
        el.phaseTitle.textContent = `${info.playerName} errou o palpite`;
        if (info.eliminated) {
          el.phaseDescription.textContent = info.actualCard
            ? `Chutou "${info.guess}", ficou sem vidas e saiu da rodada. A carta era ${info.actualCard.label}.`
            : `Chutou "${info.guess}", ficou sem vidas e saiu da rodada.`;
        } else if (typeof info.livesRemaining === 'number') {
          el.phaseDescription.textContent = `Chutou "${info.guess}". Restam ${info.livesRemaining} vida(s).`;
        } else {
          el.phaseDescription.textContent = `Chutou "${info.guess}". O jogo continua.`;
        }
      }

      if (isHost || (self && info.playerId === self.id)) {
        el.btnSkipReveal.hidden = false;
      }
      return;
    }

    if (room.state === 'ROUND_END') {
      const winner = room.players.find((p) => p.id === room.winnerId);
      el.phaseBanner.classList.add('is-success');
      if (winner) {
        el.phaseTitle.textContent = `${winner.name} venceu a rodada`;
        el.phaseDescription.textContent = winner.card
          ? `Todas as cartas foram reveladas. Carta vencedora: ${winner.card.label}.`
          : 'Todas as cartas foram reveladas.';
      } else {
        el.phaseTitle.textContent = 'Fim da rodada';
        el.phaseDescription.textContent = 'Todas as cartas foram reveladas na mesa.';
      }
      if (isHost) {
        el.btnResetRound.hidden = false;
      }
    }
  }

  // helper para criar imagem com fallback para texto
  function createCardImage(src, alt, className, lazy = false) {
    const img = document.createElement('img');
    img.className = className;
    img.src = src;
    img.alt = alt;
    img.decoding = 'async';
    if (lazy) {
      img.loading = 'lazy';
    }
    return img;
  }

  function renderPlayersGrid(room) {
    el.playersGrid.innerHTML = '';

    // Coloca o próprio jogador por último no mobile? Mantém ordem natural com isSelf destacado.
    const maxLives = room.options && typeof room.options.livesMode === 'number'
      ? room.options.livesMode
      : null;

    for (const p of room.players) {
      const isTurn = room.state === 'PLAYING' && room.currentTurnPlayerId === p.id;
      const isWinner = room.state === 'ROUND_END' && room.winnerId === p.id;

      const article = document.createElement('article');
      article.className = 'player-seat';
      if (isTurn) article.classList.add('is-active-turn');
      if (isWinner) article.classList.add('is-winner');
      if (p.isEliminated) article.classList.add('is-eliminated');
      if (!p.connected) article.classList.add('is-offline');

      // Carta na testa
      const cardBox = document.createElement('div');
      cardBox.className = 'forehead-card';

      const cardLabel = document.createElement('span');
      cardLabel.className = 'forehead-card-label';

      if (p.isCardHidden || !p.card) {
        cardBox.classList.add('is-hidden');
        cardLabel.textContent = '???';
      } else {
        cardLabel.textContent = p.card.label;
        if (p.card.image) {
          cardBox.classList.add('has-image');
          const img = createCardImage(p.card.image, p.card.label, 'forehead-card-img', false);
          img.addEventListener('error', () => {
            img.remove();
            cardBox.classList.remove('has-image');
          });
          cardBox.appendChild(img);
        }
      }

      cardBox.appendChild(cardLabel);
      article.appendChild(cardBox);

      // Metadados do jogador
      const meta = document.createElement('div');
      meta.className = 'player-seat-meta';

      const topRow = document.createElement('div');
      topRow.className = 'player-seat-top';

      const nameEl = document.createElement('span');
      nameEl.className = 'player-seat-name';
      nameEl.textContent = p.isSelf ? `${p.name} (você)` : p.name;
      topRow.appendChild(nameEl);

      if (isTurn) {
        const turnEl = document.createElement('span');
        turnEl.className = 'player-turn-text';
        turnEl.textContent = p.isSelf ? 'Sua vez' : 'No turno';
        topRow.appendChild(turnEl);
      } else if (isWinner) {
        const winEl = document.createElement('span');
        winEl.className = 'player-turn-text';
        winEl.style.color = 'var(--success)';
        winEl.textContent = 'Venceu';
        topRow.appendChild(winEl);
      }

      const bottomRow = document.createElement('div');
      bottomRow.className = 'player-seat-bottom';

      const statusText = document.createElement('span');
      if (!p.connected) {
        statusText.textContent = 'Offline';
      } else if (p.isEliminated) {
        statusText.textContent = 'Eliminado';
      } else if (p.hasGuessedCorrectly) {
        statusText.textContent = 'Acertou';
      } else if (p.isSelf) {
        statusText.textContent = p.isCardHidden ? 'Sua carta está oculta' : 'Carta revelada';
      } else {
        statusText.textContent = 'Carta na testa';
      }
      bottomRow.appendChild(statusText);

      if (maxLives !== null && typeof p.lives === 'number') {
        bottomRow.appendChild(renderLives(p.lives, maxLives));
      }

      meta.appendChild(topRow);
      meta.appendChild(bottomRow);
      article.appendChild(meta);

      el.playersGrid.appendChild(article);
    }
  }

  function renderTurnActions(room) {
    const self = getSelfPlayer(room);
    const isMyTurn = Boolean(
      room.state === 'PLAYING' &&
      self &&
      room.currentTurnPlayerId === self.id &&
      !self.isEliminated &&
      !self.hasGuessedCorrectly
    );

    // Botão "Passar a vez" e "Adivinhar minha carta" apenas para quem está no turno
    el.turnActions.hidden = !isMyTurn;
    el.btnNextTurn.hidden = !isMyTurn;
    el.btnOpenGuess.hidden = !isMyTurn;
  }

  function renderEliminationBoard(room) {
    const boardCards = Array.isArray(room.boardCards) ? room.boardCards : [];
    const total = boardCards.length;
    const validIds = new Set(boardCards.map((c) => c.id));

    // Garante contagem coerente apenas com cartas desta rodada
    let eliminatedCount = 0;
    for (const id of state.eliminatedIds) {
      if (validIds.has(id)) eliminatedCount += 1;
    }
    const remaining = Math.max(0, total - eliminatedCount);
    el.remainingCounter.textContent = `${remaining} / ${total} restantes`;

    const query = normalizeText(el.boardSearch.value);
    el.eliminationGrid.innerHTML = '';

    let visibleCount = 0;
    for (const card of boardCards) {
      if (query && !normalizeText(card.label).includes(query)) {
        continue;
      }
      visibleCount += 1;

      const isEliminated = state.eliminatedIds.has(card.id);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'board-card';
      if (isEliminated) btn.classList.add('is-eliminated');
      btn.setAttribute('aria-pressed', isEliminated ? 'true' : 'false');
      btn.dataset.cardId = card.id;

      const span = document.createElement('span');
      span.className = 'board-card-text';
      span.textContent = card.label;

      if (card.image) {
        btn.classList.add('has-image');
        const img = createCardImage(card.image, card.label, 'board-card-img', true);
        img.addEventListener('error', () => {
          img.remove();
          btn.classList.remove('has-image');
        });
        btn.appendChild(img);
      }
      btn.appendChild(span);

      btn.addEventListener('click', () => {
        if (state.eliminatedIds.has(card.id)) {
          state.eliminatedIds.delete(card.id);
        } else {
          state.eliminatedIds.add(card.id);
        }
        saveEliminations();
        renderEliminationBoard(state.room);
      });

      el.eliminationGrid.appendChild(btn);
    }

    el.boardEmptySearch.hidden = !(total > 0 && visibleCount === 0);
  }

  function renderGuessModal() {
    if (el.guessModal.hidden || !state.room) return;

    const boardCards = Array.isArray(state.room.boardCards) ? state.room.boardCards : [];
    const query = normalizeText(el.guessSearch.value);

    el.guessCardsGrid.innerHTML = '';
    let visibleCount = 0;
    let selectedCard = null;

    for (const card of boardCards) {
      if (card.id === state.selectedGuessCardId) {
        selectedCard = card;
      }
      if (query && !normalizeText(card.label).includes(query)) {
        continue;
      }
      visibleCount += 1;

      const isSelected = card.id === state.selectedGuessCardId;
      const isStruck = state.eliminatedIds.has(card.id);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'guess-option';
      if (isStruck) btn.classList.add('is-locally-struck');
      if (isSelected) btn.classList.add('is-selected');
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');

      const labelSpan = document.createElement('span');
      labelSpan.textContent = card.label;

      if (card.image) {
        btn.classList.add('has-image');
        const img = createCardImage(card.image, card.label, 'guess-option-img', true);
        img.addEventListener('error', () => {
          img.remove();
          btn.classList.remove('has-image');
        });
        btn.appendChild(img);
      }
      btn.appendChild(labelSpan);

      if (isStruck && !isSelected) {
        const note = document.createElement('span');
        note.className = 'guess-struck-note';
        note.textContent = 'riscada';
        btn.appendChild(note);
      }

      btn.addEventListener('click', () => {
        state.selectedGuessCardId = card.id;
        renderGuessModal();
      });

      el.guessCardsGrid.appendChild(btn);
    }

    el.guessEmptySearch.hidden = visibleCount > 0;
    el.guessSelectedInfo.textContent = selectedCard
      ? `Selecionada: ${selectedCard.label}`
      : 'Nenhuma carta selecionada.';
    el.btnConfirmGuess.disabled = !selectedCard;
  }

  function openGuessModal() {
    if (!state.room || state.room.state !== 'PLAYING') return;
    state.selectedGuessCardId = null;
    el.guessSearch.value = '';
    el.guessModal.hidden = false;
    renderGuessModal();
    el.guessSearch.focus();
  }

  function closeGuessModal() {
    el.guessModal.hidden = true;
    state.selectedGuessCardId = null;
  }

  // -------------------------------------------------------------------------
  // Atualização de room_state e transições de áudio/efeitos
  // -------------------------------------------------------------------------
  function applyRoomState(nextRoom) {
    const prevRoom = state.room;
    state.room = nextRoom;

    if (!nextRoom) {
      closeGuessModal();
      renderTopbar(null);
      showView('home');
      return;
    }

    const self = getSelfPlayer(nextRoom);
    if (self) {
      state.playerId = self.id;
    }

    // Sons e confete apenas em transições reais
    if (prevRoom && prevRoom.code === nextRoom.code) {
      const wasMyTurn = Boolean(
        prevRoom.state === 'PLAYING' &&
        prevRoom.currentTurnPlayerId === state.playerId
      );
      const isMyTurnNow = Boolean(
        nextRoom.state === 'PLAYING' &&
        nextRoom.currentTurnPlayerId === state.playerId
      );

      if (!wasMyTurn && isMyTurnNow) {
        SoundEngine.playTurn();
      }

      const prevRevealKey = prevRoom.revealInfo
        ? `${prevRoom.state}_${prevRoom.revealInfo.playerId}_${prevRoom.revealInfo.guess}_${prevRoom.revealInfo.correct}`
        : '';
      const nextRevealKey = nextRoom.revealInfo
        ? `${nextRoom.state}_${nextRoom.revealInfo.playerId}_${nextRoom.revealInfo.guess}_${nextRoom.revealInfo.correct}`
        : '';

      if (nextRoom.state === 'REVEAL' && nextRoom.revealInfo && nextRevealKey !== prevRevealKey) {
        if (nextRoom.revealInfo.correct) {
          SoundEngine.playSuccess();
          launchConfetti();
        } else {
          SoundEngine.playError();
        }
      }
    }

    // Fecha modal caso deixe de ser PLAYING ou deixe de ser o turno do jogador
    if (
      !el.guessModal.hidden &&
      (nextRoom.state !== 'PLAYING' || nextRoom.currentTurnPlayerId !== state.playerId)
    ) {
      closeGuessModal();
    }

    loadEliminationsForRoom(nextRoom);
    renderTopbar(nextRoom);

    if (nextRoom.state === 'LOBBY') {
      showView('lobby');
      renderLobby(nextRoom);
    } else {
      state.hostFormSyncedForKey = null;
      showView('game');
      renderPhaseBanner(nextRoom);
      renderPlayersGrid(nextRoom);
      renderTurnActions(nextRoom);
      renderEliminationBoard(nextRoom);
    }
  }

  // -------------------------------------------------------------------------
  // Socket.io e Reconexão
  // -------------------------------------------------------------------------
  function setupSocket() {
    const socket = io();
    state.socket = socket;

    socket.on('connect', () => {
      const saved = loadSession();
      if (saved && saved.roomCode && saved.sessionToken) {
        state.hasAttemptedRejoin = true;
        socket.emit(
          'rejoin_room',
          { roomCode: saved.roomCode, sessionToken: saved.sessionToken },
          (res) => {
            if (res && res.ok) {
              state.playerId = res.playerId;
              state.sessionToken = res.sessionToken;
              saveSession({
                roomCode: res.roomCode,
                sessionToken: res.sessionToken,
                playerId: res.playerId,
                playerName: saved.playerName || '',
              });
              applyRoomState(res.room);
              showToast(`Reconectado à sala ${res.roomCode}.`, 'success', 2400);
            } else {
              const code = res && res.error ? res.error.code : '';
              if (code === 'ROOM_NOT_FOUND' || code === 'UNAUTHORIZED' || code === 'INVALID_TOKEN') {
                clearSession();
                state.room = null;
                state.playerId = null;
                state.sessionToken = null;
                showView('home');
                renderTopbar(null);
              }
            }
          }
        );
      }
    });

    socket.on('room_state', (room) => {
      applyRoomState(room);
    });

    socket.on('room_error', (err) => {
      if (!err || !err.message) return;
      // Silencia erro de rejoin automático logo no reload caso a sala tenha expirado
      if (err.event === 'rejoin_room' && state.hasAttemptedRejoin && !state.room) {
        return;
      }
      showToast(err.message, 'error');
    });

    socket.on('disconnect', () => {
      if (state.room) {
        showToast('Conexão perdida. Tentando reconectar...', 'error', 2800);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Listeners de Interface
  // -------------------------------------------------------------------------
  function bindEvents() {
    // Desbloqueio suave do AudioContext na primeira interação
    document.addEventListener('pointerdown', () => SoundEngine.unlock(), { once: true });

    // Botão de mudo
    el.btnMute.addEventListener('click', () => {
      state.isMuted = !state.isMuted;
      saveMutePreference(state.isMuted);
      renderMuteButton();
      if (!state.isMuted) {
        SoundEngine.unlock();
        SoundEngine.playTurn();
      }
    });

    // Sair da sala localmente
    el.btnLeaveRoom.addEventListener('click', () => {
      clearSession();
      state.room = null;
      state.playerId = null;
      state.sessionToken = null;
      state.hostFormSyncedForKey = null;
      state.eliminatedIds = new Set();
      state.eliminatedStorageKey = null;
      closeGuessModal();
      renderTopbar(null);
      showView('home');

      // Reconecta o socket limpo para encerrar a sessão no servidor
      if (state.socket) {
        state.socket.disconnect();
        state.socket.connect();
      }
    });

    // Abas Criar / Entrar
    el.tabCreate.addEventListener('click', () => {
      el.tabCreate.classList.add('is-active');
      el.tabJoin.classList.remove('is-active');
      el.tabCreate.setAttribute('aria-selected', 'true');
      el.tabJoin.setAttribute('aria-selected', 'false');
      el.formCreate.hidden = false;
      el.formJoin.hidden = true;
    });

    el.tabJoin.addEventListener('click', () => {
      el.tabJoin.classList.add('is-active');
      el.tabCreate.classList.remove('is-active');
      el.tabJoin.setAttribute('aria-selected', 'true');
      el.tabCreate.setAttribute('aria-selected', 'false');
      el.formJoin.hidden = false;
      el.formCreate.hidden = true;
    });

    // Código em maiúsculas no input de entrada
    el.joinCode.addEventListener('input', () => {
      el.joinCode.value = el.joinCode.value.replace(/[^a-zA-Z]/g, '').toUpperCase().slice(0, 4);
    });

    // Select e lista customizada na criação
    el.createDeckSelect.addEventListener('change', () => {
      syncCustomDeckVisibility(el.createDeckSelect, el.createCustomBox);
    });
    el.createCustomWords.addEventListener('input', () => {
      updateCustomDeckCounter(el.createCustomWords, el.createCustomCount, 'createBoardSize');
    });
    document.querySelectorAll('input[name="createBoardSize"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        updateCustomDeckCounter(el.createCustomWords, el.createCustomCount, 'createBoardSize');
      });
    });

    // Select e lista customizada no lobby do host
    el.lobbyDeckSelect.addEventListener('change', () => {
      syncCustomDeckVisibility(el.lobbyDeckSelect, el.lobbyCustomBox);
    });
    el.lobbyCustomWords.addEventListener('input', () => {
      updateCustomDeckCounter(el.lobbyCustomWords, el.lobbyCustomCount, 'lobbyBoardSize');
    });
    document.querySelectorAll('input[name="lobbyBoardSize"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        updateCustomDeckCounter(el.lobbyCustomWords, el.lobbyCustomCount, 'lobbyBoardSize');
      });
    });

    // Criar sala
    el.formCreate.addEventListener('submit', (e) => {
      e.preventDefault();
      SoundEngine.unlock();

      const playerName = el.createName.value.trim();
      if (!playerName) {
        showToast('Digite seu nome para criar a sala.', 'error');
        el.createName.focus();
        return;
      }

      const collected = collectDeckAndOptions({
        boardSizeName: 'createBoardSize',
        livesModeName: 'createLivesMode',
        repeatedEl: el.createRepeated,
        deckSelectEl: el.createDeckSelect,
        customWordsEl: el.createCustomWords,
        customTitleEl: el.createCustomTitle,
      });

      if (!collected.ok) {
        showToast(collected.message, 'error');
        return;
      }

      el.btnCreateSubmit.disabled = true;
      state.socket.emit(
        'create_room',
        { playerName, ...collected.payload },
        (res) => {
          el.btnCreateSubmit.disabled = false;
          if (!res || !res.ok) return;

          state.playerId = res.playerId;
          state.sessionToken = res.sessionToken;
          state.hostFormSyncedForKey = null;
          saveSession({
            roomCode: res.roomCode,
            sessionToken: res.sessionToken,
            playerId: res.playerId,
            playerName,
          });
          if (Array.isArray(res.availableDecks)) {
            state.availableDecks = res.availableDecks;
          }
          applyRoomState(res.room);
        }
      );
    });

    // Entrar em sala
    el.formJoin.addEventListener('submit', (e) => {
      e.preventDefault();
      SoundEngine.unlock();

      const playerName = el.joinName.value.trim();
      const roomCode = el.joinCode.value.trim().toUpperCase();

      if (!playerName) {
        showToast('Digite seu nome para entrar na sala.', 'error');
        el.joinName.focus();
        return;
      }
      if (roomCode.length !== 4) {
        showToast('Informe o código de 4 letras da sala.', 'error');
        el.joinCode.focus();
        return;
      }

      el.btnJoinSubmit.disabled = true;
      state.socket.emit('join_room', { roomCode, playerName }, (res) => {
        el.btnJoinSubmit.disabled = false;
        if (!res || !res.ok) return;

        state.playerId = res.playerId;
        state.sessionToken = res.sessionToken;
        saveSession({
          roomCode: res.roomCode,
          sessionToken: res.sessionToken,
          playerId: res.playerId,
          playerName,
        });
        applyRoomState(res.room);
      });
    });

    // Copiar código da sala
    el.btnCopyCode.addEventListener('click', async () => {
      if (!state.room) return;
      try {
        await navigator.clipboard.writeText(state.room.code);
        showToast(`Código ${state.room.code} copiado.`, 'success', 2000);
      } catch {
        showToast(`Código da sala: ${state.room.code}`, 'info', 2500);
      }
    });

    // Iniciar rodada (host)
    el.btnStartRound.addEventListener('click', () => {
      SoundEngine.unlock();
      if (!state.room) return;

      const collected = collectDeckAndOptions({
        boardSizeName: 'lobbyBoardSize',
        livesModeName: 'lobbyLivesMode',
        repeatedEl: el.lobbyRepeated,
        deckSelectEl: el.lobbyDeckSelect,
        customWordsEl: el.lobbyCustomWords,
        customTitleEl: el.lobbyCustomTitle,
      });

      if (!collected.ok) {
        showToast(collected.message, 'error');
        return;
      }

      el.btnStartRound.disabled = true;
      state.socket.emit('start_round', collected.payload, (res) => {
        el.btnStartRound.disabled = state.room ? state.room.players.length < 2 : false;
        if (res && res.ok) {
          applyRoomState(res.room);
        }
      });
    });

    // Passar a vez
    el.btnNextTurn.addEventListener('click', () => {
      SoundEngine.unlock();
      el.btnNextTurn.disabled = true;
      state.socket.emit('next_turn', {}, (res) => {
        el.btnNextTurn.disabled = false;
        if (res && res.ok) {
          applyRoomState(res.room);
        }
      });
    });

    // Pular timer de reveal
    el.btnSkipReveal.addEventListener('click', () => {
      state.socket.emit('next_turn', {}, (res) => {
        if (res && res.ok) {
          applyRoomState(res.room);
        }
      });
    });

    // Nova rodada (volta ao lobby)
    el.btnResetRound.addEventListener('click', () => {
      el.btnResetRound.disabled = true;
      state.socket.emit('reset_round', {}, (res) => {
        el.btnResetRound.disabled = false;
        if (res && res.ok) {
          applyRoomState(res.room);
        }
      });
    });

    // Busca no tabuleiro de eliminação e restauração
    el.boardSearch.addEventListener('input', () => {
      if (state.room) renderEliminationBoard(state.room);
    });

    el.btnResetEliminations.addEventListener('click', () => {
      state.eliminatedIds.clear();
      saveEliminations();
      if (state.room) renderEliminationBoard(state.room);
      showToast('Todas as cartas foram restauradas.', 'info', 1800);
    });

    // Modal de palpite secreto
    el.btnOpenGuess.addEventListener('click', () => {
      SoundEngine.unlock();
      openGuessModal();
    });
    el.btnCloseGuess.addEventListener('click', closeGuessModal);
    el.btnCancelGuess.addEventListener('click', closeGuessModal);
    el.guessModal.addEventListener('click', (e) => {
      if (e.target === el.guessModal) closeGuessModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !el.guessModal.hidden) {
        closeGuessModal();
      }
    });
    el.guessSearch.addEventListener('input', renderGuessModal);

    el.btnConfirmGuess.addEventListener('click', () => {
      if (!state.room || !state.selectedGuessCardId) return;
      const chosen = state.room.boardCards.find((c) => c.id === state.selectedGuessCardId);
      if (!chosen) return;

      el.btnConfirmGuess.disabled = true;
      state.socket.emit(
        'submit_guess',
        { cardId: chosen.id, guess: chosen.label },
        (res) => {
          if (res && res.ok) {
            closeGuessModal();
            applyRoomState(res.room);
          } else {
            el.btnConfirmGuess.disabled = false;
          }
        }
      );
    });
  }

  // -------------------------------------------------------------------------
  // Inicialização
  // -------------------------------------------------------------------------
  function init() {
    renderMuteButton();

    const saved = loadSession();
    if (saved && saved.playerName) {
      el.createName.value = saved.playerName;
      el.joinName.value = saved.playerName;
    }

    bindEvents();
    fetchAvailableDecks();
    setupSocket();
  }

  init();
})();
