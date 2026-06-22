const fs = require('fs');
const path = require('path');

// 1. Define the files and their content
const projectFiles = {
    // package.json
    'package.json': JSON.stringify({
        "name": "coin-flip-arena-backend",
        "version": "1.0.0",
        "description": "Provably Fair Multiplayer Coin Flip Arena Backend",
        "main": "server.js",
        "scripts": {
            "start": "node server.js"
        },
        "dependencies": {
            "express": "^4.19.2",
            "ws": "^8.18.0"
        },
        "engines": {
            "node": ">=18.0.0"
        }
    }, null, 2),

    // fairness.js
    'fairness.js': `const crypto = require('crypto');

function generateServerSeed() {
    const serverSeed = crypto.randomBytes(32).toString('hex');
    const publicSeed = crypto.createHash('sha256').update(serverSeed).digest('hex');
    return { serverSeed, publicSeed };
}

function verifyFlip(serverSeed, clientSeed, nonce) {
    const message = \`\${clientSeed}:\${nonce}\`;
    const hash = crypto
        .createHmac('sha256', serverSeed)
        .update(message)
        .digest('hex');
    const decimalValue = parseInt(hash.substring(0, 8), 16);
    return decimalValue % 2;
}

module.exports = {
    generateServerSeed,
    verifyFlip
};`,

    // server.js
    'server.js': `const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const { generateServerSeed, verifyFlip } = require('./fairness');

const PORT = process.env.PORT || 8080;
let system_pool = 1000000;

const rooms = new Map();
let waitingPlayer = null;
let nextRoomId = 1;
let nextPlayerId = 1;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

app.get('/status', (req, res) => {
    res.json({ pool: system_pool, activeRooms: rooms.size, online: true });
});

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

wss.on('connection', (ws) => {
    const playerId = nextPlayerId++;
    ws.id = playerId;
    console.log(\`[Socket] Player \${playerId} connected.\`);

    ws.send(JSON.stringify({
        type: 'INIT',
        systemPoolRemaining: system_pool
    }));

    if (!waitingPlayer) {
        const roomId = nextRoomId++;
        ws.roomId = roomId;
        waitingPlayer = { ws, id: playerId, choice: null, score: 0, roomId };
        ws.send(JSON.stringify({ type: 'WAITING_FOR_OPPONENT', playerId, roomId }));
    } else {
        const opponent = waitingPlayer;
        waitingPlayer = null;
        const roomId = opponent.roomId;
        ws.roomId = roomId;
        const currentPlayer = { ws, id: playerId, choice: null, score: 0, roomId };

        const { serverSeed, publicSeed } = generateServerSeed();
        const roomState = { id: roomId, players: [opponent, currentPlayer], serverSeed, publicSeed, nonce: 1 };
        rooms.set(roomId, roomState);

        roomState.players.forEach((player) => {
            player.ws.send(JSON.stringify({
                type: 'GAME_STARTED',
                roomId,
                playerId: player.id,
                opponentId: roomState.players.find(p => p.id !== player.id).id,
                nonce: roomState.nonce,
                publicSeed: roomState.publicSeed
            }));
        });
        console.log(\`[Arena] Room \${roomId} active.\`);
    }

    ws.on('message', (message) => {
        try {
            const data = JSON.parse(message);
            const room = rooms.get(ws.roomId);
            if (!room) {
                ws.send(JSON.stringify({ type: 'ERROR', message: 'Active session not found.' }));
                return;
            }
            const player = room.players.find(p => p.ws === ws);
            if (!player) return;

            if (data.action === 'submit_choice') {
                const choice = data.choice;
                if (choice !== 'Heads' && choice !== 'Tails') {
                    ws.send(JSON.stringify({ type: 'ERROR', message: 'Invalid choice.' }));
                    return;
                }
                if (player.choice !== null) {
                    ws.send(JSON.stringify({ type: 'ERROR', message: 'Choice already locked.' }));
                    return;
                }
                player.choice = choice;
                const bothSubmitted = room.players.every(p => p.choice !== null);
                if (bothSubmitted) {
                    evaluateRound(room);
                } else {
                    ws.send(JSON.stringify({ type: 'CHOICE_ACKNOWLEDGED', choice }));
                }
            }
        } catch (err) {
            ws.send(JSON.stringify({ type: 'ERROR', message: 'Failed to process.' }));
        }
    });

    ws.on('close', () => {
        if (waitingPlayer && waitingPlayer.id === playerId) {
            waitingPlayer = null;
            return;
        }
        if (ws.roomId) {
            const room = rooms.get(ws.roomId);
            if (room) {
                const opponent = room.players.find(p => p.ws !== ws);
                if (opponent && opponent.ws.readyState === WebSocket.OPEN) {
                    opponent.ws.send(JSON.stringify({ type: 'OPPONENT_DISCONNECTED' }));
                }
                rooms.delete(ws.roomId);
            }
        }
    });
});

function evaluateRound(room) {
    const p1 = room.players[0];
    const p2 = room.players[1];
    const combinedClientSeed = \`p\${p1.id}_p\${p2.id}\`;
    const outcomeCode = verifyFlip(room.serverSeed, combinedClientSeed, room.nonce);
    const outcomeString = outcomeCode === 0 ? 'Heads' : 'Tails';

    let p1Win = 0, p2Win = 0;
    if (p1.choice === outcomeString) { p1Win = 1; p1.score++; system_pool--; }
    if (p2.choice === outcomeString) { p2Win = 1; p2.score++; system_pool--; }
    if (system_pool < 0) system_pool = 0;

    room.players.forEach((player) => {
        const isSelfP1 = (player.id === p1.id);
        player.ws.send(JSON.stringify({
            type: 'RESULT',
            nonce: room.nonce,
            outcome: outcomeString,
            serverSeedRevealed: room.serverSeed,
            clientSeed: combinedClientSeed,
            systemPoolRemaining: system_pool,
            results: {
                self: { id: player.id, choice: player.choice, gained: isSelfP1 ? p1Win : p2Win, score: player.score },
                opponent: { id: isSelfP1 ? p2.id : p1.id, choice: isSelfP1 ? p2.choice : p1.choice, gained: isSelfP1 ? p2Win : p1Win, score: isSelfP1 ? p2.score : p1.score }
            }
        }));
    });

    room.nonce++;
    p1.choice = null;
    p2.choice = null;

    const nextSeeds = generateServerSeed();
    room.serverSeed = nextSeeds.serverSeed;
    room.publicSeed = nextSeeds.publicSeed;

    room.players.forEach((player) => {
        player.ws.send(JSON.stringify({
            type: 'NEXT_ROUND_PREPARED',
            nonce: room.nonce,
            publicSeed: room.publicSeed
        }));
    });
}

server.listen(PORT, () => console.log(\`Server running on port \${PORT}\`));`,

    // public/index.html
    'public/index.html': `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Coin Flip Arena - Provably Fair</title>
    <style>
        :root {
            --bg-color: #080c14;
            --card-bg: rgba(17, 24, 39, 0.7);
            --border-color: rgba(255, 255, 255, 0.08);
            --blue-accent: #2563eb;
            --blue-hover: #1d4ed8;
            --red-accent: #dc2626;
            --red-hover: #b91c1c;
            --text-main: #f3f4f6;
            --text-muted: #9ca3af;
            --gold-accent: #fbbf24;
            --green-glow: #10b981;
            --glass-blur: blur(12px);
        }
        * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
        body {
            background-color: var(--bg-color);
            background-image: radial-gradient(circle at 50% -20%, #1e293b 0%, #080c14 70%);
            color: var(--text-main);
            min-height: 100vh;
            display: flex;
            flex-direction: column;
            align-items: center;
            padding: 1.5rem 1rem;
        }
        .container { width: 100%; max-width: 580px; display: flex; flex-direction: column; gap: 1.25rem; }
        .glass-card {
            background: var(--card-bg);
            backdrop-filter: var(--glass-blur);
            -webkit-backdrop-filter: var(--glass-blur);
            border: 1px solid var(--border-color);
            border-radius: 1.25rem;
            padding: 1.5rem;
            box-shadow: 0 20px 40px -15px rgba(0, 0, 0, 0.5);
        }
        .pool-header { text-align: center; }
        .pool-label { font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.15em; color: var(--text-muted); margin-bottom: 0.35rem; }
        .pool-value { font-size: 1.75rem; font-weight: 900; color: var(--gold-accent); text-shadow: 0 0 15px rgba(251, 191, 36, 0.35); }
        .arena { display: flex; flex-direction: column; align-items: center; gap: 1.75rem; }
        .status-pill {
            display: inline-flex;
            align-items: center;
            gap: 0.5rem;
            background: rgba(30, 41, 59, 0.6);
            padding: 0.4rem 1rem;
            border-radius: 9999px;
            font-size: 0.8rem;
            font-weight: 600;
            border: 1px solid rgba(255, 255, 255, 0.05);
            color: var(--text-muted);
        }
        .status-online {
            color: var(--green-glow);
            border-color: rgba(16, 185, 129, 0.25);
            background: rgba(16, 185, 129, 0.05);
        }
        .coin-viewport { perspective: 800px; width: 120px; height: 120px; }
        .coin { width: 100%; height: 100%; position: relative; transform-style: preserve-3d; transition: transform 0.15s linear; }
        .coin-side {
            width: 100%; height: 100%; border-radius: 50%; position: absolute; backface-visibility: hidden;
            display: flex; align-items: center; justify-content: center; font-size: 2.5rem; font-weight: 800;
            box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6), inset 0 0 12px rgba(255, 255, 255, 0.15); border: 4px solid;
        }
        .side-blue { background: linear-gradient(135deg, #3b82f6, #1d4ed8); color: #fff; border-color: #60a5fa; }
        .side-red { background: linear-gradient(135deg, #ef4444, #b91c1c); color: #fff; border-color: #f87171; transform: rotateY(180deg); }
        .buttons-container { display: flex; gap: 1rem; width: 100%; }
        .btn {
            flex: 1; padding: 1rem 0.5rem; font-size: 0.95rem; font-weight: 700; border-radius: 0.75rem; border: none;
            cursor: pointer; transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1); text-transform: uppercase;
            letter-spacing: 0.05em; display: flex; justify-content: center; align-items: center;
            box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
        }
        .btn-blue { background-color: var(--blue-accent); color: #fff; }
        .btn-blue:hover:not(:disabled) { background-color: var(--blue-hover); transform: translateY(-2px); box-shadow: 0 6px 16px rgba(37, 99, 235, 0.3); }
        .btn-red { background-color: var(--red-accent); color: #fff; }
        .btn-red:hover:not(:disabled) { background-color: var(--red-hover); transform: translateY(-2px); box-shadow: 0 6px 16px rgba(220, 38, 38, 0.3); }
        .btn:disabled { opacity: 0.35; cursor: not-allowed; }
        .btn.active-selection { outline: 3px solid #fff; outline-offset: 3px; }
        .scorecard { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; }
        .score-box { text-align: center; padding: 0.85rem; }
        .score-num { font-size: 1.5rem; font-weight: 800; margin-top: 0.25rem; }
        .score-wins { color: var(--green-glow); }
        .score-losses { color: #f87171; }
        .verification-log { font-size: 0.75rem; display: flex; flex-direction: column; gap: 0.6rem; }
        .log-title { font-weight: 700; color: var(--gold-accent); text-transform: uppercase; letter-spacing: 0.08em; }
        .log-item { display: flex; flex-direction: column; gap: 0.2rem; border-bottom: 1px solid rgba(255, 255, 255, 0.04); padding-bottom: 0.4rem; }
        .log-item:last-child { border-bottom: none; }
        .log-label { color: var(--text-muted); font-weight: 600; }
        .log-value { font-family: monospace; background: rgba(0, 0, 0, 0.3); padding: 0.35rem 0.5rem; border-radius: 0.4rem; word-break: break-all; color: #d1d5db; }
        @keyframes flipHeads { 0% { transform: rotateY(0deg); } 100% { transform: rotateY(1800deg); } }
        @keyframes flipTails { 0% { transform: rotateY(0deg); } 100% { transform: rotateY(1980deg); } }
    </style>
</head>
<body>
    <div class="container">
        <div class="glass-card pool-header">
            <div class="pool-label">Global System Pool</div>
            <div class="pool-value" id="globalPool">1,000,000 COINS</div>
        </div>
        <div class="glass-card arena">
            <div class="status-pill" id="networkStatus">Establishing Connection...</div>
            <div class="coin-viewport">
                <div class="coin" id="gameCoin">
                    <div class="coin-side side-blue">H</div>
                    <div class="coin-side side-red">T</div>
                </div>
            </div>
            <div class="buttons-container">
                <button class="btn btn-blue" id="headsBtn" disabled onclick="chooseSide('Heads')">Heads (Blue)</button>
                <button class="btn btn-red" id="tailsBtn" disabled onclick="chooseSide('Tails')">Tails (Red)</button>
            </div>
        </div>
        <div class="scorecard">
            <div class="glass-card score-box">
                <div class="pool-label">Your Wins</div>
                <div class="score-num score-wins" id="statsWins">0</div>
            </div>
            <div class="glass-card score-box">
                <div class="pool-label">Your Losses</div>
                <div class="score-num score-losses" id="statsLosses">0</div>
            </div>
        </div>
        <div class="glass-card verification-log">
            <div class="log-title">🛡️ Provably Fair Metrics</div>
            <div class="log-item">
                <div class="log-label">Current Round Hash (Public Seed):</div>
                <div class="log-value" id="pubSeedVal">Pending Match...</div>
            </div>
            <div class="log-item">
                <div class="log-label">Last Revealed Secret Seed:</div>
                <div class="log-value" id="secSeedVal">Awaiting Result...</div>
            </div>
            <div class="log-item">
                <div class="log-label">Client Seeds Used:</div>
                <div class="log-value" id="cliSeedVal">Awaiting Result...</div>
            </div>
            <div class="log-item">
                <div class="log-label">Nonce:</div>
                <div class="log-value" id="nonceVal">N/A</div>
            </div>
        </div>
    </div>
    <script>
        let socket;
        let choiceLocked = null;
        let winCounter = 0;
        let lossCounter = 0;

        const networkStatus = document.getElementById('networkStatus');
        const gameCoin = document.getElementById('gameCoin');
        const headsBtn = document.getElementById('headsBtn');
        const tailsBtn = document.getElementById('tailsBtn');
        const globalPool = document.getElementById('globalPool');
        const statsWins = document.getElementById('statsWins');
        const statsLosses = document.getElementById('statsLosses');
        const pubSeedVal = document.getElementById('pubSeedVal');
        const secSeedVal = document.getElementById('secSeedVal');
        const cliSeedVal = document.getElementById('cliSeedVal');
        const nonceVal = document.getElementById('nonceVal');

        const serverUrl = (window.location.protocol === 'https:' ? 'wss://' : 'ws://') + window.location.host;

        function connectToServer() {
            socket = new WebSocket(serverUrl);
            socket.onopen = () => {
                networkStatus.textContent = 'Connected • Searching Arena...';
                networkStatus.className = 'status-pill status-online';
            };
            socket.onmessage = (event) => {
                try {
                    const payload = JSON.parse(event.data);
                    handleIncomingPayload(payload);
                } catch (e) { console.error(e); }
            };
            socket.onclose = () => {
                networkStatus.textContent = 'Disconnected • Reconnecting...';
                networkStatus.className = 'status-pill';
                disableInterface();
                setTimeout(connectToServer, 3500);
            };
        }

        function handleIncomingPayload(payload) {
            if (payload.type === 'INIT') {
                updateSystemPool(payload.pool || payload.systemPoolRemaining);
                return;
            }
            switch(payload.type) {
                case 'WAITING_FOR_OPPONENT':
                    networkStatus.textContent = 'Waiting for Opponent...';
                    disableInterface();
                    break;
                case 'GAME_STARTED':
                    networkStatus.textContent = \`Arena Active • Round \${payload.nonce}\`;
                    nonceVal.textContent = payload.nonce;
                    pubSeedVal.textContent = payload.publicSeed;
                    resetRoundView();
                    enableInterface();
                    break;
                case 'CHOICE_ACKNOWLEDGED':
                    networkStatus.textContent = 'Selection Saved • Waiting for Opponent...';
                    disableInterface();
                    break;
                case 'RESULT':
                    disableInterface();
                    trigger3DSpin(payload.outcome, () => {
                        updateSystemPool(payload.systemPoolRemaining);
                        const outcomeDetails = payload.results ? payload.results.self : null;
                        if (outcomeDetails) {
                            if (outcomeDetails.gained === 1) {
                                winCounter++;
                                statsWins.textContent = winCounter;
                                networkStatus.textContent = \`Victory! Landed on \${payload.outcome}\`;
                            } else {
                                lossCounter++;
                                statsLosses.textContent = lossCounter;
                                networkStatus.textContent = \`Defeat! Landed on \${payload.outcome}\`;
                            }
                        }
                        secSeedVal.textContent = payload.serverSeedRevealed || 'N/A';
                        cliSeedVal.textContent = payload.clientSeed || 'N/A';
                        nonceVal.textContent = payload.nonce;
                    });
                    break;
                case 'NEXT_ROUND_PREPARED':
                    setTimeout(() => {
                        networkStatus.textContent = \`Arena Active • Round \${payload.nonce}\`;
                        nonceVal.textContent = payload.nonce;
                        pubSeedVal.textContent = payload.publicSeed;
                        resetRoundView();
                        enableInterface();
                    }, 3500);
                    break;
                case 'OPPONENT_DISCONNECTED':
                    networkStatus.textContent = 'Opponent Left • Rematching...';
                    disableInterface();
                    break;
                case 'ERROR':
                    alert(payload.message);
                    enableInterface();
                    break;
            }
        }

        function chooseSide(side) {
            choiceLocked = side;
            if (side === 'Heads') {
                headsBtn.classList.add('active-selection');
                tailsBtn.classList.remove('active-selection');
            } else {
                tailsBtn.classList.add('active-selection');
                headsBtn.classList.remove('active-selection');
            }
            socket.send(JSON.stringify({ action: 'submit_choice', choice: side }));
        }

        function trigger3DSpin(targetOutcome, callback) {
            gameCoin.style.animation = 'none';
            gameCoin.offsetHeight;
            if (targetOutcome === 'Heads') {
                gameCoin.style.animation = 'flipHeads 2s cubic-bezier(0.2, 0.85, 0.4, 1.05) forwards';
            } else {
                gameCoin.style.animation = 'flipTails 2s cubic-bezier(0.2, 0.85, 0.4, 1.05) forwards';
            }
            setTimeout(callback, 2000);
        }

        function resetRoundView() {
            choiceLocked = null;
            headsBtn.classList.remove('active-selection');
            tailsBtn.classList.remove('active-selection');
        }

        function updateSystemPool(newValue) {
            if (newValue !== undefined && newValue !== null) {
                globalPool.textContent = \`\${newValue.toLocaleString()} COINS\`;
            }
        }

        function enableInterface() { headsBtn.disabled = false; tailsBtn.disabled = false; }
        function disableInterface() { headsBtn.disabled = true; tailsBtn.disabled = true; }

        connectToServer();
    </script>
</body>
</html>`
};

// 2. Logic to write directories and files
console.log("Generating your Coin Flip Arena workspace...\n");

Object.entries(projectFiles).forEach(([filePath, content]) => {
    const dir = path.dirname(filePath);
    
    // Create folders recursively if they don't exist
    if (dir !== '.' && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        console.log(`Created directory: /${dir}`);
    }

    // Write file
    fs.writeFileSync(filePath, content, 'utf8');
    console.log(`Created file:      /${filePath}`);
});

console.log("\nSetup complete! You can delete 'setup.js' now.");
console.log("To run: \n1. Run: npm install\n2. Run: npm start");