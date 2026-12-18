//serwer.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const WebSocket = require('ws');

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '0.0.0.0';
const root = __dirname;
const rooms = new Map();
const activeSocketsByNick = new Map();
const sessionTokens = new Map();
const activeSessionsByNick = new Map();
const ownerLoginChallenges = new Map();
const ownerLoginChallengesByNick = new Map();
const groups = new Map();
const tradeSessions = new Map();
const randomQueues = new Map([['1v1', []], ['2v2', []], ['1v2', []], ['1v3', []]]);
const rankedQueues = new Map([['3v3', []]]);
const rankedLeagues = ['DREWNO', 'KAMIEŃ', 'BRĄZ', 'ŻELAZO', 'WODA', 'LAWA', 'OBSYDIAN'];
const arenaIds = new Set(['sanctum', 'crystal', 'ruins']);
function normalizeArenaId(value) { return arenaIds.has(value) ? value : 'sanctum'; }
const contentTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const dataDirectory = process.env.DATA_DIR || path.join(os.homedir(), '.walka-czarodziejow');
const accountFile = path.join(dataDirectory, 'accounts.json');
const careerFile = path.join(dataDirectory, 'career.json');
const restrictedOwnerNick = 'szymon';
const superOwnerNick = '???';
const ownerNicks = ['adam', 'szymon', superOwnerNick];
const ownerChallengeQuestions = ['PODAJ LICZBĘ', 'KIEDY?', 'JAK?'];
const ownerChallengeAnswers = ['3685', ['wresien', 'wrzesien'], 'normalnie'];
const hiddenOwnerKey = superOwnerNick.toLowerCase();
const progressMapNames = [
  'arcanaBalances', 'arcanaOwned', 'arcanaSelectedWizards', 'arcanaKeychains',
  'arcanaEquipped', 'arcanaKeychainLevels', 'arcanaDropEnabled', 'arcanaDropCharm',
  'arcanaAvatars', 'arcanaMatchBlocked', 'arcanaHats', 'arcanaHatLevels',
  'arcanaEquippedHat', 'arcanaWizardWins', 'arcanaSelectedTitle', 'arcanaFriends',
  'arcanaFriendRequests', 'arcanaRejectFriendRequests', 'arcanaBans', 'arcanaPlayerData', 'arcanaSkins', 'arcanaEquippedSkin'
];
function readAccounts() {
  let contents;
  try { contents = fs.readFileSync(accountFile, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const accounts = JSON.parse(contents);
  if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) {
    throw new Error('NIEPRAWIDŁOWY PLIK KONT');
  }
  return accounts;
}

function normalizeNick(value) {
  return String(value || '').trim();
}

function findAccountEntry(accounts, nick) {
  const normalizedNick = normalizeNick(nick).toLowerCase();
  if (accounts[normalizedNick]) return [normalizedNick, accounts[normalizedNick]];
  return Object.entries(accounts).find(([key, account]) =>
    normalizeNick(account?.nick || key).toLowerCase() === normalizedNick
  ) || null;
}

function getAccountProgressValue(account, mapName) {
  const entry = account?.progress?.maps?.[mapName];
  if (entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, '__arcanaValue')) return entry.__arcanaValue;
  return entry;
}

function setAccountProgressValue(account, mapName, value) {
  account.progress ||= { account: { coins: 0 }, maps: {} };
  account.progress.maps ||= {};
  account.progress.maps[mapName] = { __arcanaValue: value };
}

function accountFriends(account) {
  const friends = getAccountProgressValue(account, 'arcanaFriends');
  return Array.isArray(friends) ? friends.map(nick => String(nick).toLowerCase()) : [];
}

function accountFriendRequests(account) {
  const requests = getAccountProgressValue(account, 'arcanaFriendRequests');
  return Array.isArray(requests) ? requests : [];
}

function areAccountFriends(account, nick) {
  return accountFriends(account).includes(normalizeNick(nick).toLowerCase());
}

function verifyAccountPassword(account, password) {
  if (!account?.salt || !account.hash) return false;
  const actual = Buffer.from(hashPassword(String(password || ''), account.salt).hash, 'hex');
  const expected = Buffer.from(account.hash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function issueSessionToken(account) {
  const token = crypto.randomBytes(32).toString('hex');
  sessionTokens.set(token, { accountHash: account.hash, accountKey: account.nick.toLowerCase(), expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
  return token;
}

function hasActiveSession(accountKey) {
  const token = activeSessionsByNick.get(accountKey);
  if (!token) return false;
  const session = sessionTokens.get(token);
  if (session && session.expiresAt > Date.now()) return true;
  activeSessionsByNick.delete(accountKey);
  sessionTokens.delete(token);
  const socket = activeSocketsByNick.get(accountKey);
  if (socket?.sessionToken === token) {
    activeSocketsByNick.delete(accountKey);
    socket.close(1008, 'Session expired');
  }
  return false;
}

function releaseSession(token) {
  const session = sessionTokens.get(token);
  if (!session) return;
  sessionTokens.delete(token);
  if (activeSessionsByNick.get(session.accountKey) === token) activeSessionsByNick.delete(session.accountKey);
  const socket = activeSocketsByNick.get(session.accountKey);
  if (socket?.sessionToken === token) socket.close(1000, 'Logged out');
}

function writeAccounts(accounts) {
  fs.mkdirSync(dataDirectory, { recursive: true });
  fs.writeFileSync(accountFile, JSON.stringify(accounts, null, 2));
}

function migrateOwnerAccount() {
  const accounts = readAccounts();
  const superOwnerPassword = String(process.env.GAME_OVERLORD_PASSWORD || '');
  if (superOwnerPassword && (superOwnerPassword.length < 4 || superOwnerPassword.length > 128)) {
    throw new Error('GAME_OVERLORD_PASSWORD MUSI MIEĆ 4-128 ZNAKÓW');
  }
  for (const nick of ownerNicks) {
    const ownerKey = nick.toLowerCase();
    let ownerEntry = findAccountEntry(accounts, nick);
    if (nick === superOwnerNick && !superOwnerPassword) {
      if (ownerEntry?.[1].provisionedByEnvironment !== true) {
        if (ownerEntry) ownerEntry[1].role = 'user';
        continue;
      }
      ownerEntry[1].role = 'owner';
    }
    if (nick === superOwnerNick && superOwnerPassword) {
      if (!ownerEntry) {
        accounts[ownerKey] = { nick, ...hashPassword(superOwnerPassword), role: 'owner', provisionedByEnvironment: true };
        ownerEntry = [ownerKey, accounts[ownerKey]];
      } else if (ownerEntry[1].provisionedByEnvironment !== true) {
        Object.assign(ownerEntry[1], hashPassword(superOwnerPassword), { provisionedByEnvironment: true });
      }
    }
    if (!ownerEntry) {
      if (nick === superOwnerNick) continue;
      throw new Error(`KONTO "${nick}" MUSI ISTNIEĆ PRZED NADANIEM ROLI WŁAŚCICIELA`);
    }
    const [storedOwnerKey, owner] = ownerEntry;
    if (storedOwnerKey !== ownerKey) delete accounts[storedOwnerKey];
    owner.nick = normalizeNick(owner.nick) || nick;
    owner.role = 'owner';
    accounts[ownerKey] = owner;
  }
  const ownerKeys = new Set(ownerNicks);
  for (const [key, account] of Object.entries(accounts)) {
    if (!ownerKeys.has(key) && account?.role === 'owner') account.role = 'user';
  }
  writeAccounts(accounts);
}

migrateOwnerAccount();

function readCareer() {
  let contents;
  try {
    contents = fs.readFileSync(careerFile, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { players: {}, months: {} };
    throw error;
  }
  const career = JSON.parse(contents);
  if (!career || typeof career !== 'object' || Array.isArray(career)) {
    throw new Error('NIEPRAWIDŁOWY PLIK POSTĘPÓW');
  }
  const players = career.players ?? {};
  const months = career.months ?? {};
  if (typeof players !== 'object' || Array.isArray(players) || typeof months !== 'object' || Array.isArray(months)) {
    throw new Error('NIEPRAWIDŁOWY PLIK POSTĘPÓW');
  }
  return { players, months };
}

function writeCareer(career) {
  fs.mkdirSync(dataDirectory, { recursive: true });
  fs.writeFileSync(careerFile, JSON.stringify(career, null, 2));
}

function warsawParts(date = new Date()) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
  }).formatToParts(date).map(part => [part.type, part.value]));
}

function warsawMonthKey(date = new Date()) {
  const parts = warsawParts(date);
  return `${parts.year}-${parts.month}`;
}

function warsawDailyKey(date = new Date()) {
  const parts = warsawParts(date);
  const day = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
  if (Number(parts.hour) < 7) day.setUTCDate(day.getUTCDate() - 1);
  return `${day.getUTCFullYear()}-${String(day.getUTCMonth() + 1).padStart(2, '0')}-${String(day.getUTCDate()).padStart(2, '0')}`;
}

function limitedWizardForMonth(month) {
  const designs = [
    ['ASTRALNY FENIKS', 130, 17], ['LODOWY TYTAN', 155, 13], ['BURZOWA ORAKULA', 110, 20],
    ['KAMIENNY STRAŻNIK', 180, 12], ['SŁONECZNY RYCERZ', 140, 18], ['WIDMOWY ŁOWCA', 105, 22],
    ['KSIĘŻYCOWA CZARODZIEJKA', 125, 19], ['MORSKI WŁADCA', 165, 14], ['ŻELAZNY GOLEM', 200, 11],
    ['KOSMICZNY WĘDROWIEC', 120, 21], ['SMOCZY CZEMPION', 175, 15], ['LEŚNY ALCHIMIK', 115, 18]
  ];
  const [name, hp, damage] = designs[(Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7))) % designs.length];
  return { id: `limited-${month}`, name: `${name} ${month}`, hp, damage, cooldown: .3, cost: 999999999, limited: true, month };
}

function finalizeCareerMonths(career, currentMonth) {
  for (const [month, record] of Object.entries(career.months)) {
    if (month >= currentMonth || record.finalized) continue;
    const leaders = Object.entries(record.scores || {}).filter(([key]) => key !== hiddenOwnerKey).sort((left, right) => right[1].wins - left[1].wins || left[1].nick.localeCompare(right[1].nick)).slice(0, 5);
    const wizard = limitedWizardForMonth(month);
    record.rewards = Object.fromEntries(leaders.map(([key]) => [key, wizard]));
    record.finalized = true;
  }
}

function careerState(career, playerKey) {
  const month = warsawMonthKey();
  const dailyKey = warsawDailyKey();
  const player = career.players[playerKey] || { nick: playerKey, dailyKey, dailyWins: 0, dailyBoxes: 0 };
  if (player.dailyKey !== dailyKey) Object.assign(player, { dailyKey, dailyWins: 0, dailyBoxes: 0 });
  career.players[playerKey] = player;
  const standings = Object.entries(career.months[month]?.scores || {}).filter(([key]) => key !== hiddenOwnerKey).sort((left, right) => right[1].wins - left[1].wins || left[1].nick.localeCompare(right[1].nick)).slice(0, 10).map(([key, score], index) => ({ place: index + 1, nick: score.nick || career.players[key]?.nick || key, wins: score.wins }));
  const limitedRewards = Object.values(career.months).filter(record => record.finalized && record.rewards?.[playerKey]).map(record => record.rewards[playerKey]);
  const rankPoints = Math.max(0, Number(player.rankPoints) || 0);
  const rankStep = Math.min(rankedLeagues.length * 3 - 1, Math.floor(rankPoints / 100));
  const league = rankedLeagues[Math.floor(rankStep / 3)];
  const division = rankStep % 3 + 1;
  return { type: 'career-state', month, dailyWins: player.dailyWins, dailyBoxes: player.dailyBoxes, standings, limitedRewards, rank: `${league} ${division}`, rankPoints };
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}

function publicAccount(account) {
  return { nick: account.nick, role: account.role || 'user', wizards: Array.isArray(account.wizards) ? account.wizards : [] };
}

function sanitizeAccountProgress(progress) {
  if (!progress || typeof progress !== 'object' || Array.isArray(progress) ||
      !progress.maps || typeof progress.maps !== 'object' || Array.isArray(progress.maps)) return null;
  const serialized = JSON.stringify(progress);
  if (Buffer.byteLength(serialized, 'utf8') > 512 * 1024) return null;
  const maps = {};
  for (const name of progressMapNames) {
    const map = progress.maps[name];
    if (map === undefined) continue;
    if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
    maps[name] = map;
  }
  const coins = Number(progress.account?.coins);
  return { account: { coins: Number.isFinite(coins) ? Math.max(0, coins) : 0 }, maps };
}

function verifyOwnerCredentials(nick, password, accounts) {
  const ownerKey = String(nick || '').trim().toLowerCase();
  if (!ownerNicks.includes(ownerKey)) return false;
  const account = accounts[ownerKey];
  if (account?.role !== 'owner' || account.banned === true) return false;
  if (!account?.salt || !account?.hash) return false;
  const actual = Buffer.from(hashPassword(String(password || ''), account.salt).hash, 'hex');
  const expected = Buffer.from(account.hash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function removeOwnerLoginChallenge(token) {
  const challenge = ownerLoginChallenges.get(token);
  if (!challenge) return;
  ownerLoginChallenges.delete(token);
  if (ownerLoginChallengesByNick.get(challenge.accountKey) === token) ownerLoginChallengesByNick.delete(challenge.accountKey);
}

function createLoginSession(account) {
  const sessionToken = issueSessionToken(account);
  activeSessionsByNick.set(account.nick.toLowerCase(), sessionToken);
  return sessionToken;
}

async function handleAuthRequest(request, response) {
  if (!request.url.startsWith('/api/auth/')) return false;
  if (request.method !== 'POST') { sendJson(response, 405, { error: 'NIEDOZWOLONA METODA' }); return true; }
  let body = '';
  for await (const chunk of request) body += chunk;
  let input;
  try { input = JSON.parse(body); } catch { sendJson(response, 400, { error: 'NIEPRAWIDŁOWE DANE' }); return true; }
  const pathname = new URL(request.url, `http://${request.headers.host || 'localhost'}`).pathname.replace(/\/+$/, '');
  const action = pathname.slice('/api/auth/'.length);
  const nick = normalizeNick(input.nick);
  const key = nick.toLowerCase();
  const password = String(input.password || '');
  const accounts = readAccounts();

  if (action === 'register' || action === 'login') {
    if (nick.length < 1 || nick.length > 16 || /[\u0000-\u001f]/.test(nick) || password.length < 4 || password.length > 128) {
      sendJson(response, 400, { error: 'NICK MUSI MIEĆ 1-16 ZNAKÓW, HASŁO 4-128 ZNAKÓW' }); return true;
    }
    const accountEntry = findAccountEntry(accounts, nick);
    let account = accountEntry?.[1];
    if (action === 'register') {
      if (ownerNicks.includes(key)) { sendJson(response, 403, { error: 'TA NAZWA JEST ZAREZERWOWANA' }); return true; }
      if (accountEntry) { sendJson(response, 409, { error: 'TAKIE KONTO JUŻ ISTNIEJE' }); return true; }
      if (activeSocketsByNick.get(key)?.readyState === WebSocket.OPEN) { sendJson(response, 409, { error: 'KTOŚ MA JUŻ TAKI NICK' }); return true; }
      const credentials = hashPassword(password);
      account = { nick, ...credentials, role: 'user' };
      accounts[key] = account;
    } else if (!account) { sendJson(response, 404, { error: 'KONTO O PODANYM NICKU NIE ISTNIEJE NA SERWERZE' }); return true; }
    else {
      const actual = Buffer.from(hashPassword(password, account.salt).hash, 'hex');
      const expected = Buffer.from(account.hash, 'hex');
      if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) { sendJson(response, 401, { error: 'NIEPRAWIDŁOWY NICK LUB HASŁO' }); return true; }
      if (account.banned === true) { sendJson(response, 403, { error: 'TO KONTO ZOSTAŁO ZABANOWANE' }); return true; }
    }
    if (action === 'login') {
      const sessionKey = account.nick.toLowerCase();
      if (hasActiveSession(sessionKey) || activeSocketsByNick.get(sessionKey)?.readyState === WebSocket.OPEN) {
        sendJson(response, 409, { error: 'TO KONTO JEST JUŻ UŻYWANE NA INNYM URZĄDZENIU' }); return true;
      }
      if (sessionKey === hiddenOwnerKey && account.role === 'owner') {
        const pendingToken = ownerLoginChallengesByNick.get(sessionKey);
        const pendingChallenge = pendingToken && ownerLoginChallenges.get(pendingToken);
        if (pendingChallenge && pendingChallenge.expiresAt > Date.now()) {
          sendJson(response, 409, { error: 'DOKOŃCZ TRWAŁE LOGOWANIE DO KONTA' }); return true;
        }
        if (pendingToken) removeOwnerLoginChallenge(pendingToken);
        const challengeToken = crypto.randomBytes(32).toString('hex');
        ownerLoginChallenges.set(challengeToken, {
          accountKey: sessionKey,
          accountHash: account.hash,
          expiresAt: Date.now() + 5 * 60 * 1000,
          step: 0
        });
        ownerLoginChallengesByNick.set(sessionKey, challengeToken);
        sendJson(response, 200, { challengeRequired: true, challengeToken, question: ownerChallengeQuestions[0] });
        return true;
      }
    }
    writeAccounts(accounts);
    const sessionToken = createLoginSession(account);
    sendJson(response, action === 'register' ? 201 : 200, {
      account: publicAccount(account),
      progress: action === 'login' ? account.progress || null : null,
      sessionToken
    });
    return true;
  }

  if (action === 'owner-challenge') {
    const challengeToken = String(input.challengeToken || '');
    const challenge = ownerLoginChallenges.get(challengeToken);
    if (!challenge || challenge.expiresAt <= Date.now()) {
      if (challenge) removeOwnerLoginChallenge(challengeToken);
      sendJson(response, 401, { error: 'PYTANIE WYGASŁO // ZALOGUJ SIĘ PONOWNIE' }); return true;
    }
    const answer = String(input.answer || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const expectedAnswers = ownerChallengeAnswers[challenge.step];
    if (Array.isArray(expectedAnswers) ? !expectedAnswers.includes(answer) : answer !== expectedAnswers) {
      removeOwnerLoginChallenge(challengeToken);
      sendJson(response, 401, { error: 'NIEPRAWIDŁOWA ODPOWIEDŹ // ZALOGUJ SIĘ PONOWNIE' }); return true;
    }
    challenge.step += 1;
    if (challenge.step < ownerChallengeQuestions.length) {
      sendJson(response, 200, { complete: false, question: ownerChallengeQuestions[challenge.step] });
      return true;
    }
    removeOwnerLoginChallenge(challengeToken);
    const accountEntry = findAccountEntry(accounts, superOwnerNick);
    const account = accountEntry?.[1];
    if (!account || account.hash !== challenge.accountHash || account.banned === true ||
        hasActiveSession(challenge.accountKey) || activeSocketsByNick.get(challenge.accountKey)?.readyState === WebSocket.OPEN) {
      sendJson(response, 401, { error: 'NIE MOŻNA ZAKOŃCZYĆ LOGOWANIA // SPRÓBUJ PONOWNIE' }); return true;
    }
    const sessionToken = createLoginSession(account);
    sendJson(response, 200, {
      complete: true,
      account: publicAccount(account),
      progress: account.progress || null,
      sessionToken
    });
    return true;
  }

  if (action === 'logout') {
    const token = String(input.sessionToken || '');
    const session = sessionTokens.get(token);
    if (!session || session.expiresAt <= Date.now()) {
      sendJson(response, 401, { error: 'SESJA WYGASŁA' }); return true;
    }
    releaseSession(token);
    sendJson(response, 200, { loggedOut: true });
    return true;
  }

  if (action === 'sync-progress') {
    const accountEntry = findAccountEntry(accounts, nick);
    const account = accountEntry?.[1];
    if (!account) { sendJson(response, 404, { error: 'KONTO O PODANYM NICKU NIE ISTNIEJE NA SERWERZE' }); return true; }
    if (account.banned === true) { sendJson(response, 403, { error: 'TO KONTO ZOSTAŁO ZABANOWANE' }); return true; }
    if (password.length < 4 || password.length > 128 || !account.salt || !account.hash) {
      sendJson(response, 401, { error: 'NIEPRAWIDŁOWY NICK LUB HASŁO' }); return true;
    }
    const actual = Buffer.from(hashPassword(password, account.salt).hash, 'hex');
    const expected = Buffer.from(account.hash, 'hex');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      sendJson(response, 401, { error: 'NIEPRAWIDŁOWY NICK LUB HASŁO' }); return true;
    }
    const progress = sanitizeAccountProgress(input.progress);
    if (!progress) { sendJson(response, 400, { error: 'NIEPRAWIDŁOWE LUB ZBYT DUŻE DANE POSTĘPÓW' }); return true; }
    account.progress = progress;
    writeAccounts(accounts);
    sendJson(response, 200, { account: publicAccount(account), progress });
    return true;
  }

  if (action === 'check-account') {
    const requester = findAccountEntry(accounts, nick)?.[1];
    if (!requester || requester.banned === true || !verifyAccountPassword(requester, password)) {
      sendJson(response, 401, { error: 'NIEPRAWIDŁOWY NICK LUB HASŁO' }); return true;
    }
    const target = findAccountEntry(accounts, input.targetNick);
    if (!target || target[0] === hiddenOwnerKey) { sendJson(response, 404, { error: 'NIE ISTNIEJE TAKIE KONTO' }); return true; }
    sendJson(response, 200, { account: publicAccount(target[1]) });
    return true;
  }

  if (action === 'change-nick' || action === 'change-password') {
    const accountEntry = findAccountEntry(accounts, input.currentNick);
    const account = accountEntry?.[1];
    if (!account) { sendJson(response, 404, { error: 'NIE ZNALEZIONO KONTA' }); return true; }
    if (account.banned === true) { sendJson(response, 403, { error: 'TO KONTO ZOSTAŁO ZABANOWANE' }); return true; }
    if (action === 'change-nick' && account.role === 'owner') {
      sendJson(response, 403, { error: 'WŁAŚCICIEL NIE MOŻE ZMIENIĆ NICKU KONTA' }); return true;
    }
    const actual = Buffer.from(hashPassword(String(input.currentPassword || ''), account.salt).hash, 'hex');
    const expected = Buffer.from(account.hash, 'hex');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) { sendJson(response, 401, { error: 'NIEPRAWIDŁOWE OBECNE HASŁO' }); return true; }
    if (action === 'change-nick') {
      const nextNick = String(input.newNick || '').trim();
      const nextKey = nextNick.toLowerCase();
      if (nextNick.length < 1 || nextNick.length > 16 || /[\u0000-\u001f]/.test(nextNick)) { sendJson(response, 400, { error: 'NICK MUSI MIEĆ 1-16 ZNAKÓW' }); return true; }
      if (nextKey !== account.nick.toLowerCase() && (findAccountEntry(accounts, nextNick) || activeSocketsByNick.get(nextKey)?.readyState === WebSocket.OPEN)) { sendJson(response, 409, { error: 'KTOŚ MA JUŻ TAKI NICK' }); return true; }
      delete accounts[accountEntry[0]];
      account.nick = nextNick;
      accounts[nextKey] = account;
      const activeToken = activeSessionsByNick.get(accountEntry[0]);
      if (activeToken) {
        activeSessionsByNick.delete(accountEntry[0]);
        activeSessionsByNick.set(nextKey, activeToken);
        const activeSession = sessionTokens.get(activeToken);
        if (activeSession) activeSession.accountKey = nextKey;
      }
      const activeSocket = activeSocketsByNick.get(accountEntry[0]);
      if (activeSocket) {
        activeSocketsByNick.delete(accountEntry[0]);
        activeSocket.nick = nextNick;
        activeSocketsByNick.set(nextKey, activeSocket);
      }
    } else {
      const newPassword = String(input.newPassword || '');
      if (newPassword.length < 4 || newPassword.length > 128 || newPassword !== input.confirmPassword) { sendJson(response, 400, { error: 'NOWE HASŁA MUSZĄ BYĆ TAKIE SAME I MIEĆ 4-128 ZNAKÓW' }); return true; }
      Object.assign(account, hashPassword(newPassword));
    }
    writeAccounts(accounts);
    if (action === 'change-password') {
      const oldToken = activeSessionsByNick.get(account.nick.toLowerCase());
      const newToken = issueSessionToken(account);
      if (oldToken) {
        const oldSession = sessionTokens.get(oldToken);
        if (oldSession) {
          sessionTokens.delete(oldToken);
          const socket = activeSocketsByNick.get(account.nick.toLowerCase());
          if (socket?.sessionToken === oldToken) socket.sessionToken = newToken;
        }
      }
      activeSessionsByNick.set(account.nick.toLowerCase(), newToken);
    }
    sendJson(response, 200, {
      account: publicAccount(account),
      ...(action === 'change-password' ? { sessionToken: activeSessionsByNick.get(account.nick.toLowerCase()) } : {})
    });
    return true;
  }

  sendJson(response, 404, { error: 'NIEZNANA OPERACJA' });
  return true;
}

async function handleOwnerRequest(request, response) {
  if (request.method !== 'POST') { sendJson(response, 405, { error: 'NIEDOZWOLONA METODA' }); return; }
  let input;
  try { input = JSON.parse(await new Promise((resolve, reject) => { let body = ''; request.on('data', chunk => body += chunk); request.on('end', () => resolve(body)); request.on('error', reject); })); }
  catch { sendJson(response, 400, { error: 'NIEPRAWIDŁOWE DANE' }); return; }
  const action = request.url.split('?')[0].slice('/api/owner/'.length);
  const accounts = readAccounts();
  const requesterEntry = findAccountEntry(accounts, input.ownerNick);
  const requester = requesterEntry?.[1];
  const ownerPasswordAuthenticated = verifyOwnerCredentials(input.ownerNick, input.password, accounts);
  const requesterSessionToken = String(input.sessionToken || '');
  const requesterSession = sessionTokens.get(requesterSessionToken);
  const ownerSessionAuthenticated = action === 'grant-wizard' &&
    String(input.wizardId || '') === 'napoleon' &&
    requesterEntry?.[0] === String(input.ownerNick || '').trim().toLowerCase() &&
    ownerNicks.includes(requesterEntry[0]) &&
    requester?.role === 'owner' &&
    requester?.banned !== true &&
    requesterSession?.accountKey === requesterEntry[0] &&
    requesterSession.accountHash === requester.hash &&
    requesterSession.expiresAt > Date.now() &&
    activeSessionsByNick.get(requesterEntry[0]) === requesterSessionToken;
  const ownerAuthenticated = ownerPasswordAuthenticated || ownerSessionAuthenticated;
  const adminBanAuthenticated = action === 'set-ban' && requester?.role === 'admin' &&
    requester.banned !== true && verifyAccountPassword(requester, input.password);
  if (!ownerAuthenticated && !adminBanAuthenticated) { sendJson(response, 401, { error: 'NIEPRAWIDŁOWE HASŁO WŁAŚCICIELA' }); return; }
  if (action !== 'set-ban' && !ownerAuthenticated) { sendJson(response, 403, { error: 'BRAK UPRAWNIEŃ' }); return; }
  const requesterKey = normalizeNick(requester?.nick || input.ownerNick).toLowerCase();
  if (action === 'verify-password') { sendJson(response, 200, { verified: true }); return; }
  if (action === 'set-role') {
    const target = findAccountEntry(accounts, input.targetNick);
    const role = String(input.role || '');
    if (!target) { sendJson(response, 404, { error: 'NIE ISTNIEJE TAKIE KONTO' }); return; }
    if (!['admin', 'half-admin', 'user'].includes(role)) { sendJson(response, 400, { error: 'NIEPRAWIDŁOWA ROLA' }); return; }
    if (ownerNicks.includes(normalizeNick(target[1].nick || target[0]).toLowerCase()) && role !== 'owner') { sendJson(response, 403, { error: 'NIE MOŻNA ZMIENIĆ ROLI WŁAŚCICIELA' }); return; }
    target[1].role = role;
    writeAccounts(accounts);
    sendJson(response, 200, { account: publicAccount(target[1]) });
    return;
  }
  if (action === 'set-ban') {
    const target = findAccountEntry(accounts, input.targetNick);
    if (!target) { sendJson(response, 404, { error: 'NIE ISTNIEJE TAKIE KONTO' }); return; }
    const targetKey = target[0];
    const banned = input.banned === true;
    if (targetKey === hiddenOwnerKey) { sendJson(response, 403, { error: 'TEGO KONTA NIE MOŻNA ZABANOWAĆ' }); return; }
    if (ownerNicks.includes(targetKey) && requesterKey !== hiddenOwnerKey) {
      sendJson(response, 403, { error: 'TYLKO WŁAŚCICIEL GRY MOŻE ZBANOWAĆ INNEGO WŁAŚCICIELA' }); return;
    }
    target[1].banned = banned;
    writeAccounts(accounts);
    if (banned) {
      const activeToken = activeSessionsByNick.get(targetKey);
      if (activeToken) releaseSession(activeToken);
      const activeSocket = activeSocketsByNick.get(targetKey);
      if (activeSocket) activeSocket.close(1008, 'Account banned');
    }
    sendJson(response, 200, { account: publicAccount(target[1]), banned });
    return;
  }
  if (action === 'reset-ranking') {
    if (String(input.ownerNick || '').trim().toLowerCase() === restrictedOwnerNick) {
      sendJson(response, 403, { error: 'TA OPERACJA JEST NIEDOSTĘPNA DLA TEGO WŁAŚCICIELA' }); return;
    }
    const career = readCareer();
    for (const player of Object.values(career.players)) player.rankPoints = 0;
    writeCareer(career);
    sendJson(response, 200, { resetPlayers: Object.keys(career.players).length });
    return;
  }
  if (action !== 'grant-wizard') { sendJson(response, 404, { error: 'NIEZNANA OPERACJA' }); return; }
  if (String(input.ownerNick || '').trim().toLowerCase() === restrictedOwnerNick) {
    sendJson(response, 403, { error: 'TA OPERACJA JEST NIEDOSTĘPNA DLA TEGO WŁAŚCICIELA' }); return;
  }
  const wizardId = String(input.wizardId || 'october');
  if (!['october', 'napoleon'].includes(wizardId)) {
    sendJson(response, 400, { error: 'NIEPRAWIDŁOWY CZARODZIEJ' }); return;
  }
  const targetEntry = findAccountEntry(accounts, input.targetNick);
  if (!targetEntry) { sendJson(response, 404, { error: 'NIE ISTNIEJE TAKIE KONTO' }); return; }
  const target = targetEntry[1];
  target.wizards = Array.from(new Set([...(Array.isArray(target.wizards) ? target.wizards : []), wizardId]));
  writeAccounts(accounts);
  const activeSocket = activeSocketsByNick.get(target.nick.toLowerCase());
  if (activeSocket) {
    activeSocket.grantedWizards = target.wizards;
    send(activeSocket, { type: 'wizard-granted', wizardId });
  }
  sendJson(response, 200, { account: publicAccount(target) });
}

function handleRankingRequest(request, response) {
  if (request.method !== 'GET') { sendJson(response, 405, { error: 'NIEDOZWOLONA METODA' }); return; }
  const mode = request.url.split('?')[0].slice('/api/ranking/'.length);
  if (!['ranked', 'kills', 'wins'].includes(mode)) { sendJson(response, 404, { error: 'NIEZNANY RANKING' }); return; }
  const career = readCareer();
  let players;
  if (mode === 'wins') {
    players = Object.values(career.months[warsawMonthKey()]?.scores || {})
      .map(player => ({ nick: String(player.nick || 'GRACZ'), wins: Math.max(0, Number(player.wins) || 0) }))
      .filter(player => player.nick.toLowerCase() !== hiddenOwnerKey)
      .sort((left, right) => right.wins - left.wins || left.nick.localeCompare(right.nick))
      .slice(0, 10);
  } else {
    players = Object.values(career.players)
      .map(player => ({ nick: String(player.nick || 'GRACZ'), [mode === 'ranked' ? 'rankPoints' : 'kills']: Math.max(0, Number(player[mode === 'ranked' ? 'rankPoints' : 'kills']) || 0) }))
      .filter(player => player.nick.toLowerCase() !== hiddenOwnerKey)
      .filter(player => mode !== 'kills' || player.kills > 0)
      .sort((left, right) => (mode === 'ranked' ? right.rankPoints - left.rankPoints : right.kills - left.kills) || left.nick.localeCompare(right.nick))
      .slice(0, mode === 'ranked' ? 10 : 20);
  }
  sendJson(response, 200, players);
}

const server = http.createServer((request, response) => {
  if (request.url.startsWith('/api/auth/')) { handleAuthRequest(request, response).catch(() => sendJson(response, 500, { error: 'BŁĄD SERWERA' })); return; }
  if (request.url.startsWith('/api/owner/')) { handleOwnerRequest(request, response).catch(() => sendJson(response, 500, { error: 'BŁĄD SERWERA' })); return; }
  if (request.url.startsWith('/api/ranking/')) { handleRankingRequest(request, response); return; }
  const requestedPath = request.url === '/' ? '/index.html' : request.url.split('?')[0];
  const filePath = path.join(root, path.normalize(requestedPath));
  if (!filePath.startsWith(root) || path.resolve(filePath) === path.resolve(accountFile) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    response.writeHead(404);
    response.end('Not found');
    return;
  }
  response.writeHead(200, { 'Content-Type': contentTypes[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(response);
});

const webSocketServer = new WebSocket.Server({ server });
function send(socket, message) { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); }
function broadcast(room, sender, message) {
  room.forEach(socket => { if (socket !== sender) send(socket, message); });
  (room?.spectators || new Set()).forEach(socket => { if (socket !== sender) send(socket, message); });
}
function sendSocialError(socket, context, message) { send(socket, { type: 'social-error', context, message }); }
function sendFriendState(account, notice = '') {
  const nick = normalizeNick(account?.nick).toLowerCase();
  const socket = activeSocketsByNick.get(nick);
  if (!socket) return;
  const friends = getAccountProgressValue(account, 'arcanaFriends');
  send(socket, {
    type: 'friend-state',
    friends: Array.isArray(friends) ? friends : [],
    onlineFriends: getOnlineFriends(account),
    requests: accountFriendRequests(account),
    notice
  });
}
function getOnlineFriends(account) {
  return accountFriends(account)
    .map(nick => activeSocketsByNick.get(nick))
    .filter(socket => socket?.readyState === WebSocket.OPEN)
    .map(socket => socket.nick);
}
function sendFriendPresence(account) {
  const nick = normalizeNick(account?.nick).toLowerCase();
  const socket = activeSocketsByNick.get(nick);
  if (socket) send(socket, { type: 'friend-presence', onlineFriends: getOnlineFriends(account) });
}
function notifyFriendsPresenceChanged(nick) {
  const accounts = readAccounts();
  const accountEntry = findAccountEntry(accounts, nick);
  if (!accountEntry) return;
  for (const friendNick of accountFriends(accountEntry[1])) {
    const friendEntry = findAccountEntry(accounts, friendNick);
    if (friendEntry) sendFriendPresence(friendEntry[1]);
  }
}
function safeTradeOffer(offer = {}) { return { items: Array.isArray(offer.items) ? offer.items.slice(0, 100).map(item => ({ id: String(item.id || '').slice(0, 64), label: String(item.label || '').slice(0, 80) })).filter(item => /^(keychain|hat|wizard):[a-z0-9-]+$/i.test(item.id)) : [], coins: Math.max(0, Math.min(1e9, Number(offer.coins) || 0)) }; }
function groupState(group) { return { type: 'group-state', groupId: group.id, members: [...group.members].map(player => player.nick) }; }
function removeFromQueue(socket) { for (const queues of [randomQueues, rankedQueues]) for (const queue of queues.values()) { const index = queue.findIndex(party => party.members.has(socket)); if (index >= 0) queue.splice(index, 1); } }
function leaveRoom(socket, disconnected = false) { removeFromQueue(socket); if (disconnected && socket.nick && activeSocketsByNick.get(socket.nick.toLowerCase()) === socket) { activeSocketsByNick.delete(socket.nick.toLowerCase()); notifyFriendsPresenceChanged(socket.nick); } if (socket.groupId) { const group = groups.get(socket.groupId); if (group) { group.members.delete(socket); if (group.members.size < 2) { groups.delete(group.id); group.members.forEach(member => { member.groupId = ''; send(member, { type: 'group-state', groupId: '', members: [] }); }); } else group.members.forEach(member => send(member, groupState(group))); } } if (!socket.room) return; const room = rooms.get(socket.room); if (room) { if (socket.spectator) room.spectators?.delete(socket); else room.delete(socket); if (!room.size) { room.spectators?.forEach(spectator => send(spectator, { type: 'opponent-left' })); rooms.delete(socket.room); } else if (!socket.spectator) broadcast(room, socket, { type: 'opponent-left' }); } socket.room = ''; socket.spectator = false; }
function finishRoom(socket, message) {
  if (!socket.room) return;
  const code = socket.room;
  const room = rooms.get(code);
  if (!room) { socket.room = ''; return; }
  const winnerNick = String(message.winnerNick || socket.nick || '');
  const winner = [...room].find(player => player.nick?.toLowerCase() === winnerNick.toLowerCase());
  const winnerTeamId = message.winnerTeamId || winner?.teamId || socket.teamId || '';
  if (!winner || winner.teamId !== socket.teamId || winner.teamId !== winnerTeamId) return;
  const career = readCareer();
  for (const [victim, killer] of room.killClaims || []) {
    if (!room.has(victim) || !room.has(killer) || victim.teamId === winnerTeamId || killer.teamId !== winnerTeamId) continue;
    const key = killer.nick.toLowerCase();
    const record = career.players[key] || { nick: killer.nick, dailyKey: warsawDailyKey(), dailyWins: 0, dailyBoxes: 0 };
    record.kills = Math.max(0, Number(record.kills) || 0) + 1;
    career.players[key] = record;
  }
  if ([...room].every(player => player.rankedMatch)) {
    for (const player of room) {
      const key = player.nick.toLowerCase();
      const record = career.players[key] || { nick: player.nick, dailyKey: warsawDailyKey(), dailyWins: 0, dailyBoxes: 0 };
      record.rankPoints = Math.max(0, (Number(record.rankPoints) || 0) + (player.teamId === winnerTeamId ? 100 : -50));
      career.players[key] = record;
      player.rankedMatch = false;
      send(player, careerState(career, key));
    }
  }
  writeCareer(career);
  room.forEach(player => { send(player, { type: 'round-ended', winnerNick, winnerTeamId }); player.room = ''; });
  room.spectators?.forEach(spectator => { send(spectator, { type: 'round-ended', winnerNick, winnerTeamId }); spectator.room = ''; spectator.spectator = false; });
  rooms.delete(code);
}
function safeProfile(profile = {}, grantedWizards = []) {
  let wizardId = /^(?:[a-z]+|limited-\d{4}-\d{2})$/.test(String(profile.wizardId || '')) ? String(profile.wizardId) : 'apprentice';
  if (wizardId === 'napoleon' && !grantedWizards.includes('napoleon')) wizardId = 'apprentice';
  return { role: ['owner', 'admin'].includes(profile.role) ? profile.role : 'user', dropEnabled: profile.dropEnabled === true, dropCharm: String(profile.dropCharm || ''), damageReduction: Math.max(0, Math.min(.8, Number(profile.damageReduction) || 0)), damageMultiplier: Math.max(.5, Math.min(4, Number(profile.damageMultiplier) || 1)), hatId: ['strength-hat', 'guard-hat', 'light-hat'].includes(profile.hatId) ? profile.hatId : '', skinId: ['gold', 'spark', 'spring', 'monochrome'].includes(profile.skinId) ? profile.skinId : '', wizardId, title: String(profile.title || '').slice(0, 48) };
}
function createMatch(firstParty, secondParty, code, matchType = '1v1', ranked = false) { const room = new Set([...firstParty.members, ...secondParty.members]); room.publicMatch = true; room.matchType = matchType; room.ranked = ranked; room.started = false; room.arenaId = normalizeArenaId([...firstParty.members][0]?.arenaId); rooms.set(code, room); for (const party of [firstParty, secondParty]) for (const player of party.members) { player.room = code; player.teamId = party.id; player.rankedMatch = ranked; player.rankedQueueActive = false; } const participants = [...room].map(player => ({ nick: player.nick, teamId: player.teamId, ...player.profile })); for (const party of [firstParty, secondParty]) { const team = [...party.members]; const opponents = [...(party === firstParty ? secondParty : firstParty).members].map(player => ({ nick: player.nick, ...player.profile })); team.forEach(player => send(player, { type: 'matched', matchType, ranked, arenaId: room.arenaId, teamId: party.id, team: team.map(member => member.nick), opponents, opponent: opponents[0], players: participants })); } }
function enqueueRandom(socket, requestedType = '1v1', ranked = false) { const queues = ranked ? rankedQueues : randomQueues; const matchType = ranked ? '3v3' : queues.has(requestedType) ? requestedType : '1v1'; if (socket.room || !socket.nick) { send(socket, { type: 'queue-error', message: 'NIE MOŻNA DOŁĄCZYĆ DO KOLEJKI' }); return; } removeFromQueue(socket); let party = socket.groupId ? groups.get(socket.groupId) : null; if (!party) party = { id: `solo:${socket.nick.toLowerCase()}`, members: new Set([socket]) }; const maxPartySize = matchType === '3v3' || matchType === '1v3' ? 3 : 2; if (party.members.size > maxPartySize || [...party.members].some(member => member.room)) { send(socket, { type: 'queue-error', message: 'GRUPA JEST ZA DUŻA LUB JEST JUŻ W MECZU' }); return; } if (ranked && party.members.size !== 3) { send(socket, { type: 'queue-error', message: 'RANKING 3 NA 3 WYMAGA PEŁNEJ DRUŻYNY TRZECH GRACZY' }); return; } if ([...party.members][0] !== socket) { send(socket, { type: 'queue-error', message: 'LIDER GRUPY URUCHAMIA DOPASOWYWANIE' }); return; } party.ranked = ranked; socket.rankedQueueActive = ranked; const queue = queues.get(matchType); const opponentIndex = queue.findIndex(candidate => { if (candidate.id === party.id || [...candidate.members].some(member => member.room)) return false; const sizes = [party.members.size, candidate.members.size].sort((left, right) => left - right); return matchType === '3v3' ? sizes[0] === 3 && sizes[1] === 3 : matchType === '2v2' ? sizes[0] === 2 && sizes[1] === 2 : matchType === '1v2' ? sizes[0] === 1 && sizes[1] === 2 : matchType === '1v3' ? sizes[0] === 1 && sizes[1] === 3 : sizes[0] === 1 && sizes[1] === 1; }); send(socket, { type: 'queue-waiting', matchType, teamSize: party.members.size, ranked }); if (opponentIndex < 0) { queue.push(party); return; } const [opponentParty] = queue.splice(opponentIndex, 1); createMatch(party, opponentParty, `random-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, matchType, ranked); }

webSocketServer.on('connection', socket => {
  socket.on('message', rawMessage => {
    let message;
    try { message = JSON.parse(rawMessage); } catch { return; }
    if (message.type === 'hello') {
      const token = String(message.sessionToken || '');
      const session = sessionTokens.get(token);
      const accounts = readAccounts();
      const accountEntry = findAccountEntry(accounts, message.nick);
      if (!session || session.expiresAt <= Date.now() || !accountEntry ||
          accountEntry[1].banned === true ||
          session.accountHash !== accountEntry[1].hash ||
          activeSessionsByNick.get(accountEntry[0]) !== token) {
        sendSocialError(socket, 'account', 'SESJA WYGASŁA // ZALOGUJ SIĘ PONOWNIE');
        socket.close(1008, 'Invalid session');
        return;
      }
      const existingSocket = activeSocketsByNick.get(accountEntry[0]);
      if (existingSocket && existingSocket !== socket && existingSocket.readyState === WebSocket.OPEN) {
        sendSocialError(socket, 'account', 'TO KONTO JEST JUŻ POŁĄCZONE');
        socket.close(1008, 'Account already connected');
        return;
      }
      socket.sessionToken = token;
      socket.nick = accountEntry[1].nick;
      socket.grantedWizards = Array.isArray(accountEntry[1].wizards) ? accountEntry[1].wizards : [];
      socket.profile = safeProfile(message.profile, socket.grantedWizards);
      activeSocketsByNick.set(socket.nick.toLowerCase(), socket);
      send(socket, { type: 'hello', nick: socket.nick });
      sendFriendState(accountEntry[1]);
      notifyFriendsPresenceChanged(socket.nick);
      return;
    }
    if (message.type === 'logout') {
      if (socket.sessionToken) releaseSession(socket.sessionToken);
      socket.close(1000, 'Logged out');
      return;
    }
    const activeSession = sessionTokens.get(socket.sessionToken);
    if (!socket.nick) return;
    if (!activeSession || activeSession.expiresAt <= Date.now() ||
        activeSessionsByNick.get(socket.nick.toLowerCase()) !== socket.sessionToken) {
      sendSocialError(socket, 'account', 'SESJA WYGASŁA // ZALOGUJ SIĘ PONOWNIE');
      socket.close(1008, 'Session expired');
      return;
    }
    if (message.type === 'active-matches') {
      const matches = [...rooms.entries()]
        .filter(([, room]) => room.publicMatch && room.started && room.size >= 2 && !room.has(socket))
        .map(([id, room]) => ({
          id,
          matchType: room.matchType || '1v1',
          arenaId: room.arenaId || 'sanctum',
          ranked: room.ranked === true,
          players: [...room].map(player => player.nick).filter(Boolean),
          spectators: room.spectators?.size || 0
        }));
      send(socket, { type: 'active-matches', matches });
      return;
    }
    if (message.type === 'friends-presence') {
      const accounts = readAccounts();
      const accountEntry = findAccountEntry(accounts, socket.nick);
      if (accountEntry) sendFriendPresence(accountEntry[1]);
      return;
    }
    if (message.type === 'friend-privacy') {
      const accounts = readAccounts();
      const accountEntry = findAccountEntry(accounts, socket.nick);
      if (!accountEntry) { sendSocialError(socket, 'friend', 'NIE ISTNIEJE TAKIE KONTO'); return; }
      const rejectRequests = message.rejectRequests === true;
      setAccountProgressValue(accountEntry[1], 'arcanaRejectFriendRequests', rejectRequests);
      if (rejectRequests) {
        setAccountProgressValue(accountEntry[1], 'arcanaFriendRequests', []);
      }
      writeAccounts(accounts);
      sendFriendState(accountEntry[1]);
      return;
    }
    if (message.type === 'friend-request') {
      const accounts = readAccounts();
      const senderEntry = findAccountEntry(accounts, socket.nick);
      const targetEntry = findAccountEntry(accounts, message.targetNick);
      if (!senderEntry) { sendSocialError(socket, 'friend', 'NIE ISTNIEJE TAKIE KONTO'); return; }
      if (!targetEntry || targetEntry[0] === hiddenOwnerKey) { sendSocialError(socket, 'friend', 'NIE ISTNIEJE TAKIE KONTO'); return; }
      if (senderEntry[0] === targetEntry[0]) { sendSocialError(socket, 'friend', 'NIE MOŻESZ DODAĆ SIEBIE DO ZNAJOMYCH'); return; }
      if (areAccountFriends(senderEntry[1], targetEntry[1].nick)) { sendSocialError(socket, 'friend', 'TEN GRACZ JUŻ JEST ZNAJOMYM'); return; }
      if (getAccountProgressValue(targetEntry[1], 'arcanaRejectFriendRequests') === true) {
        send(socket, { type: 'friend-request-rejected', targetNick: targetEntry[1].nick });
        return;
      }
      const requests = accountFriendRequests(targetEntry[1]);
      if (requests.some(nick => String(nick).toLowerCase() === senderEntry[1].nick.toLowerCase())) {
        sendSocialError(socket, 'friend', 'ZAPROSZENIE JUŻ WYSŁANE');
        return;
      }
      requests.push(senderEntry[1].nick);
      setAccountProgressValue(targetEntry[1], 'arcanaFriendRequests', requests);
      writeAccounts(accounts);
      send(socket, { type: 'friend-request-sent', targetNick: targetEntry[1].nick });
      sendFriendState(targetEntry[1]);
      return;
    }
    if (message.type === 'friend-response') {
      const accounts = readAccounts();
      const recipientEntry = findAccountEntry(accounts, socket.nick);
      const senderEntry = findAccountEntry(accounts, message.targetNick);
      if (!recipientEntry || !senderEntry) { sendSocialError(socket, 'friend', 'NIE ISTNIEJE TAKIE KONTO'); return; }
      const requests = accountFriendRequests(recipientEntry[1]);
      const requestIndex = requests.findIndex(nick => String(nick).toLowerCase() === senderEntry[1].nick.toLowerCase());
      if (requestIndex < 0) { sendSocialError(socket, 'friend', 'ZAPROSZENIE JUŻ NIE JEST AKTUALNE'); return; }
      requests.splice(requestIndex, 1);
      setAccountProgressValue(recipientEntry[1], 'arcanaFriendRequests', requests);
      if (message.accepted === true) {
        const recipientFriends = getAccountProgressValue(recipientEntry[1], 'arcanaFriends');
        const senderFriends = getAccountProgressValue(senderEntry[1], 'arcanaFriends');
        const updatedRecipientFriends = Array.isArray(recipientFriends) ? recipientFriends : [];
        const updatedSenderFriends = Array.isArray(senderFriends) ? senderFriends : [];
        if (!updatedRecipientFriends.some(nick => String(nick).toLowerCase() === senderEntry[1].nick.toLowerCase())) updatedRecipientFriends.push(senderEntry[1].nick);
        if (!updatedSenderFriends.some(nick => String(nick).toLowerCase() === recipientEntry[1].nick.toLowerCase())) updatedSenderFriends.push(recipientEntry[1].nick);
        setAccountProgressValue(recipientEntry[1], 'arcanaFriends', updatedRecipientFriends);
        setAccountProgressValue(senderEntry[1], 'arcanaFriends', updatedSenderFriends);
      }
      writeAccounts(accounts);
      sendFriendState(recipientEntry[1], message.accepted === true ? `DODANO DO ZNAJOMYCH: ${senderEntry[1].nick}` : `ODRZUCONO ZAPROSZENIE: ${senderEntry[1].nick}`);
      sendFriendState(senderEntry[1], message.accepted === true ? `${recipientEntry[1].nick} AKCEPTUJE ZAPROSZENIE` : `${recipientEntry[1].nick} ODRZUCA ZAPROSZENIE`);
      return;
    }
    if (message.type === 'group-invite') {
      if (!socket.nick || socket.room) return;
      const accounts = readAccounts();
      const senderEntry = findAccountEntry(accounts, socket.nick);
      const targetEntry = findAccountEntry(accounts, message.targetNick);
      if (!senderEntry || !targetEntry) { sendSocialError(socket, 'group', 'NIE ISTNIEJE TAKIE KONTO'); return; }
      if (targetEntry[0] === hiddenOwnerKey) { sendSocialError(socket, 'group', 'ZNAJOMY JEST NIEDOSTĘPNY'); return; }
      if (!areAccountFriends(senderEntry[1], targetEntry[1].nick)) { sendSocialError(socket, 'group', 'MOŻESZ ZAPROSIĆ DO GRUPY TYLKO ZNAJOMEGO'); return; }
      let group = socket.groupId && groups.get(socket.groupId);
      if (!group) { group = { id: `group-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, members: new Set([socket]), pendingInvites: new Set() }; groups.set(group.id, group); socket.groupId = group.id; }
      const target = activeSocketsByNick.get(targetEntry[0]);
      if (!target || target === socket || target.room || target.groupId || group.members.size >= 3) { sendSocialError(socket, 'group', 'ZNAJOMY JEST NIEDOSTĘPNY LUB GRUPA JEST PEŁNA'); return; }
      group.pendingInvites.add(target);
      send(target, { type: 'group-invite', groupId: group.id, from: socket.nick });
      group.members.forEach(member => send(member, groupState(group)));
      return;
    }
    if (message.type === 'group-accept') {
      const group = groups.get(String(message.groupId || ''));
      const accounts = readAccounts();
      const inviteeEntry = findAccountEntry(accounts, socket.nick);
      const invitedByFriend = group && [...group.members].some(member => {
        const memberEntry = findAccountEntry(accounts, member.nick);
        return memberEntry && inviteeEntry && areAccountFriends(memberEntry[1], inviteeEntry[1].nick);
      });
      if (!group || !group.pendingInvites?.has(socket) || !invitedByFriend || group.members.size >= 3 || socket.groupId || socket.room) { sendSocialError(socket, 'group', 'ZAPROSZENIE WYGASŁO LUB NIE JESTEŚ ZNAJOMYM'); return; }
      group.pendingInvites.delete(socket);
      group.members.add(socket); socket.groupId = group.id;
      group.members.forEach(member => send(member, groupState(group)));
      return;
    }
    if (message.type === 'group-reject') { const group = groups.get(String(message.groupId || '')); group?.pendingInvites?.delete(socket); const inviter = activeSocketsByNick.get(String(message.from || '').toLowerCase()); if (inviter) send(inviter, { type: 'group-error', message: `${socket.nick || 'GRACZ'} ODRZUCIŁ ZAPROSZENIE` }); return; }
    if (message.type === 'group-leave') { const group = socket.groupId && groups.get(socket.groupId); if (group) { group.members.delete(socket); socket.groupId = ''; if (group.members.size < 2) { groups.delete(group.id); group.members.forEach(member => { member.groupId = ''; send(member, { type: 'group-state', groupId: '', members: [] }); }); } else group.members.forEach(member => send(member, groupState(group))); } return; }
    if (message.type === 'profile-update') { socket.profile = safeProfile(message.profile, socket.grantedWizards); if (socket.room) broadcast(rooms.get(socket.room), socket, { type: 'profile-update', nick: socket.nick, profile: socket.profile }); return; }
    if (message.type === 'chat' && socket.room) { const text = String(message.text || '').trim().slice(0, 120); if (text) broadcast(rooms.get(socket.room), null, { type: 'chat', nick: socket.nick, text }); return; }
    if (['career-get', 'career-win', 'daily-box-open'].includes(message.type)) {
      if (!socket.nick) return;
      const career = readCareer();
      const playerKey = socket.nick.toLowerCase();
      const month = warsawMonthKey();
      finalizeCareerMonths(career, month);
      const state = careerState(career, playerKey);
      const player = career.players[playerKey];
      player.nick = socket.nick;
      let reward = null;
      if (message.type === 'career-win') {
        player.dailyWins = Math.min(5, player.dailyWins + 1);
        player.dailyBoxes = Math.min(5, player.dailyBoxes + 1);
        career.months[month] ||= { scores: {}, finalized: false };
        const scores = career.months[month].scores;
        scores[playerKey] ||= { nick: socket.nick, wins: 0 };
        scores[playerKey].nick = socket.nick;
        scores[playerKey].wins += 1;
      } else if (message.type === 'daily-box-open' && player.dailyBoxes > 0) {
        player.dailyBoxes -= 1;
        const kind = Math.random() < .5 ? 'keychain' : 'hat';
        const items = kind === 'keychain'
          ? ['strength-charm', 'damage-charm', 'vitality-charm', 'life-charm', 'ward-charm']
          : ['strength-hat', 'guard-hat', 'light-hat'];
        reward = { coins: Math.floor(Math.random() * 901) + 100, kind, itemId: items[Math.floor(Math.random() * items.length)] };
      }
      writeCareer(career);
      if (reward) send(socket, { type: 'daily-box-reward', reward });
      send(socket, careerState(career, playerKey));
      return;
    }
    if (message.type === 'trade-request' || message.type === 'trade-response') {
      const accounts = readAccounts();
      const senderEntry = findAccountEntry(accounts, socket.nick);
      const targetEntry = findAccountEntry(accounts, message.targetNick || message.toNick);
      if (!senderEntry || !targetEntry) { sendSocialError(socket, 'trade', 'NIE ISTNIEJE TAKIE KONTO'); return; }
      if (senderEntry[0] === targetEntry[0] || !areAccountFriends(senderEntry[1], targetEntry[1].nick)) {
        sendSocialError(socket, 'trade', 'MOŻESZ WYMIENIAĆ SIĘ TYLKO ZE ZNAJOMYM');
        return;
      }
      const target = activeSocketsByNick.get(targetEntry[0]);
      if (!target || target === socket) { sendSocialError(socket, 'trade', 'ZNAJOMY JEST NIEDOSTĘPNY'); return; }
      send(target, { ...message, fromNick: socket.nick, targetNick: targetEntry[1].nick });
      return;
    }
    if (message.type === 'trade-offer') {
      const accounts = readAccounts();
      const senderEntry = findAccountEntry(accounts, socket.nick);
      const targetEntry = findAccountEntry(accounts, message.targetNick);
      if (!senderEntry || !targetEntry) { sendSocialError(socket, 'trade', 'NIE ISTNIEJE TAKIE KONTO'); return; }
      if (!areAccountFriends(senderEntry[1], targetEntry[1].nick)) { sendSocialError(socket, 'trade', 'MOŻESZ WYMIENIAĆ SIĘ TYLKO ZE ZNAJOMYM'); return; }
      const targetNick = targetEntry[0];
      const target = activeSocketsByNick.get(targetNick);
      if (!target || target === socket) { sendSocialError(socket, 'trade', 'ZNAJOMY JEST NIEDOSTĘPNY'); return; }
      const tradeKey = [socket.nick.toLowerCase(), targetNick].sort().join('|');
      const session = tradeSessions.get(tradeKey) || { members: new Map(), offers: new Map() };
      if (!session.offers) session.offers = new Map();
      const offer = safeTradeOffer(message.offer);
      const senderKey = socket.nick.toLowerCase();
      const changed = JSON.stringify(session.offers.get(senderKey)) !== JSON.stringify(offer);
      if (changed) session.members.clear();
      session.offers.set(senderKey, offer);
      tradeSessions.set(tradeKey, session);
      send(target, { type: 'trade-offer', fromNick: socket.nick, offer, changed });
      return;
    }
    if (message.type === 'trade-commit') {
      const accounts = readAccounts();
      const senderEntry = findAccountEntry(accounts, socket.nick);
      const targetEntry = findAccountEntry(accounts, message.targetNick);
      if (!senderEntry || !targetEntry) { sendSocialError(socket, 'trade', 'NIE ISTNIEJE TAKIE KONTO'); return; }
      if (!areAccountFriends(senderEntry[1], targetEntry[1].nick)) { sendSocialError(socket, 'trade', 'MOŻESZ WYMIENIAĆ SIĘ TYLKO ZE ZNAJOMYM'); return; }
      const targetNick = targetEntry[0];
      const target = activeSocketsByNick.get(targetNick);
      if (!target || target === socket) { sendSocialError(socket, 'trade', 'ZNAJOMY JEST NIEDOSTĘPNY'); return; }
      const tradeKey = [socket.nick.toLowerCase(), targetNick].sort().join('|');
      const session = tradeSessions.get(tradeKey) || { members: new Map(), offers: new Map() };
      const offer = safeTradeOffer(message.offer);
      session.offers.set(socket.nick.toLowerCase(), offer);
      session.members.set(socket.nick.toLowerCase(), { socket, offer });
      tradeSessions.set(tradeKey, session);
      if (session.members.size === 2) {
        const [first, second] = [...session.members.values()];
        send(first.socket, { type: 'trade-complete', ownOffer: first.offer, receivedOffer: second.offer, partnerNick: second.socket.nick });
        send(second.socket, { type: 'trade-complete', ownOffer: second.offer, receivedOffer: first.offer, partnerNick: first.socket.nick });
        tradeSessions.delete(tradeKey);
      }
      return;
    }
    if (message.type === 'queue-random') { socket.profile = safeProfile(message.profile || socket.profile, socket.grantedWizards); socket.arenaId = normalizeArenaId(message.arenaId); enqueueRandom(socket, String(message.matchType || '1v1'), message.ranked === true); return; }
    if (message.type === 'queue-cancel') { socket.rankedQueueActive = false; removeFromQueue(socket); send(socket, { type: 'queue-cancelled' }); return; }
    if (message.type === 'bot-match-start') {
      const botMatchLimits = { bot: 1, 'bot-one-two': 2, 'bot-one-three': 3, 'bot-two-two': 2 };
      const mode = String(message.mode || '');
      if (!socket.nick || socket.room || !botMatchLimits[mode]) return;
      if (socket.botMatch?.active && Date.now() - socket.botMatch.startedAt < 10 * 60 * 1000) return;
      socket.botMatch = { mode, maxKills: botMatchLimits[mode], targets: new Set(), startedAt: Date.now(), active: true };
      return;
    }
    if (message.type === 'bot-match-end') { if (socket.botMatch) socket.botMatch.active = false; return; }
    if (message.type === 'career-bot-kill') {
      const match = socket.botMatch;
      const targetMatch = String(message.targetId || '').match(/^bot-([1-3])$/);
      if (!socket.nick || socket.room || !match?.active || Date.now() - match.startedAt > 10 * 60 * 1000 || !targetMatch) return;
      const targetId = `bot-${targetMatch[1]}`;
      if (Number(targetMatch[1]) > match.maxKills || match.targets.has(targetId)) return;
      const career = readCareer();
      const key = socket.nick.toLowerCase();
      const player = career.players[key] || { nick: socket.nick, dailyKey: warsawDailyKey(), dailyWins: 0, dailyBoxes: 0 };
      player.nick = socket.nick;
      player.kills = Math.max(0, Number(player.kills) || 0) + 1;
      career.players[key] = player;
      const state = careerState(career, key);
      writeCareer(career);
      match.targets.add(targetId);
      send(socket, state);
      return;
    }
    if (message.type === 'spectate') {
      const code = String(message.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!code || socket.room || !socket.nick) return;
      const room = rooms.get(code);
      if (!room || room.size !== 2) { send(socket, { type: 'spectate-error', message: 'POJEDYNEK NIE ISTNIEJE LUB JESZCZE SIĘ NIE ROZPOCZĄŁ' }); return; }
      room.spectators ||= new Set();
      room.spectators.add(socket);
      socket.room = code;
      socket.spectator = true;
      const players = [...room].map(player => ({ nick: player.nick, teamId: player.teamId, ...player.profile }));
      send(socket, { type: 'spectate-started', code, players, teamId: players[0]?.teamId || '', arenaId: room.arenaId || 'sanctum', ranked: room.ranked === true });
      return;
    }
    if (message.type === 'spectate-match') {
      const matchId = String(message.matchId || '');
      const room = rooms.get(matchId);
      if (!matchId || socket.room || !socket.nick || !room?.publicMatch || !room.started || room.size < 2 || room.has(socket)) {
        send(socket, { type: 'spectate-error', message: 'TEN MECZ NIE JEST JUŻ DOSTĘPNY DO OGLĄDANIA' });
        return;
      }
      room.spectators ||= new Set();
      room.spectators.add(socket);
      socket.room = matchId;
      socket.spectator = true;
      const players = [...room].map(player => ({ nick: player.nick, teamId: player.teamId, ...player.profile }));
      send(socket, { type: 'spectate-started', code: matchId, players, teamId: players[0]?.teamId || '', arenaId: room.arenaId || 'sanctum', ranked: room.ranked === true });
      return;
    }
    if (message.type === 'join') {
      const code = String(message.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!code || socket.room || !socket.nick) return;
      const room = rooms.get(code) || new Set();
      if (room.size >= 2) { send(socket, { type: 'room-full' }); return; }
      room.arenaId ||= normalizeArenaId(message.arenaId);
      room.add(socket);
      rooms.set(code, room);
      socket.room = code;
      socket.profile = safeProfile(message.profile || socket.profile, socket.grantedWizards);
      send(socket, { type: 'waiting', code });
      if (room.size === 2) { const players = [...room]; players.forEach((player, index) => { player.teamId = `${code}:${index}`; }); const participants = players.map(player => ({ nick: player.nick, teamId: player.teamId, ...player.profile })); players.forEach((player, index) => { const opponent = { nick: players[1 - index].nick, ...players[1 - index].profile }; send(player, { type: 'matched', arenaId: room.arenaId, teamId: player.teamId, team: [player.nick], opponents: [opponent], opponent, players: participants }); }); }
      return;
    }
    if (!socket.room) return;
    if (socket.spectator) {
      if (message.type === 'leave-room') leaveRoom(socket);
      return;
    }
    if (message.type === 'game-over') { finishRoom(socket, message); return; }
    if (message.type === 'kill' && message.targetNick) {
      const room = rooms.get(socket.room);
      const target = [...(room || [])].find(player => player.nick?.toLowerCase() === String(message.targetNick).toLowerCase());
      if (!room || !target || target === socket || target.teamId === socket.teamId) return;
      room.killClaims ||= new Map();
      if (!room.killClaims.has(target)) room.killClaims.set(target, socket);
      return;
    }
    if (message.type === 'damage' && message.targetNick) {
      const target = [...(rooms.get(socket.room) || [])].find(player => player.nick?.toLowerCase() === String(message.targetNick).toLowerCase());
      if (target) send(target, { ...message, fromNick: socket.nick });
      return;
    }
    if (message.type === 'leave-room') { leaveRoom(socket); return; }
    if (['state', 'spell', 'damage', 'reflect', 'leaf-gust'].includes(message.type)) {
      const room = rooms.get(socket.room);
      if (message.type === 'state' && room?.publicMatch) room.started = true;
      broadcast(room, socket, message);
    }
  });
  socket.on('close', () => leaveRoom(socket, true));
  socket.on('error', () => leaveRoom(socket, true));
});

server.listen(port, host, () => console.log(`Walka Czarodziejow: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
