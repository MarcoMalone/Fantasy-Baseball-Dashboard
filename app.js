// Fantasy Draft Assistant 2026 - Main Application Logic

// ==================== STATE ====================
let state = {
    mode: 'roto',           // 'roto' or 'points'
    numTeams: 12,
    myPosition: 1,
    totalRounds: 23,
    currentOverallPick: 1,
    myTeam: [],
    draftLog: [],           // {pick, round, pickInRound, player, isMyPick}
    availablePlayers: [],
    activePositionFilter: 'ALL',
    activeTagFilter: null,
    draftedNames: new Set(), // Redundant tracking: guarantees drafted players are filtered
};

// ==================== SCORING SETTINGS ====================
const POINTS_SCORING = {
    // Batting
    r: 1, singles: 1, doubles: 2, triples: 3, hr: 5,
    rbi: 1, sb: 1, bb: 1, ibb: 0.5, hbp: 1, k: -1,
    cycle: 7, grandSlam: 4, sh: 0.5,
    // Pitching
    ip: 3, w: 2.5, l: -2.5, cg: 3, sho: 3, sv: 5,
    h_allowed: -1, er: -2, bb_allowed: -1, hbp_allowed: -1,
    k_pitch: 1, hld: 3, nh: 4, pg: 5, qs: 2.5
};

// Roto SGP denominators (12-team 5x5, NFBC/SFBB blended)
const SGP_DENOMS = {
    r: 21, hr: 9, rbi: 21, sb: 8.5, avg: 0.0022,
    w: 3.1, sv: 7.5, k_pitch: 35, era: -0.080, whip: -0.014
};

// Team baselines for IP/AB-weighted ratio stats
const TEAM_BASELINES = {
    // Pitching: rest of staff (~8 pitchers) at league-average ratios
    leagueERA: 3.70,
    leagueWHIP: 1.23,
    teamIP: 1200,
    get teamER() { return (this.leagueERA / 9) * this.teamIP; },
    get teamHBB() { return this.leagueWHIP * this.teamIP; },
    // Hitting: rest of roster (~13 hitters) at league-average ratios
    leagueAVG: 0.267,
    teamAB: 6600,
    get teamH() { return this.leagueAVG * this.teamAB; },
};

// Roto category targets (approximate 3rd-place finishes in 12-team)
const ROTO_TARGETS = {
    r: 870, hr: 230, rbi: 850, sb: 130, avg: 0.265,
    w: 80, sv: 75, k_pitch: 1250, era: 3.60, whip: 1.18
};

// Roster slot templates
const ROSTER_ROTO = [
    'C','1B','2B','3B','SS','OF','OF','OF','UTIL','UTIL',
    'SP','SP','RP','RP','P','P','P','P','BN','BN','BN','BN','BN','BN'
];
const ROSTER_POINTS = [
    'C','1B','2B','3B','SS','IF','OF','OF','OF','OF','UTIL','UTIL',
    'SP','SP','RP','RP','P','P','P','P','P','BN','BN','BN','BN','BN'
];

// Personal targets: draft earlier than ADP suggests
const PERSONAL_TARGETS = ["Trevor Rogers", "Kris Bubic"];

// SParks (Starting Pitcher As Relief Pitcher): RP-only guys who actually START games
// The cheat code: starter production (high IP, QS, Ws) slotted into an RP roster spot
// Dual SP/RP eligible pitchers are automatically included in the SP/RP tab
// Add RP-only guys here ONLY if they're confirmed moving to the rotation
const SPARKS_RP_STARTERS = [
    // Add names here as RP-only starters are confirmed — e.g. "Garrett Whitlock"
];

// Players gaining position eligibility (Yahoo doesn't have it yet, but they will)
// These should be included in rankings at the pending position
const PENDING_ELIGIBILITY = {
    "Bo Bichette": ["3B"],       // Playing 3B for Mets, currently SS only
    "Isaac Paredes": ["2B"],     // Playing 2B in spring for Astros
    "Nick Castellanos": ["1B"],  // Moving to 1B for Padres
    "Brett Baty": ["OF"],        // Moving to LF for Mets
    "Jordan Lawlar": ["OF"],     // Playing CF in spring
    "Matt Shaw": ["OF"],         // Playing RF vs lefties
    "Brendan Donovan": ["3B"],   // Has 2B/SS already, will gain 3B quickly with Mariners
};

// ==================== POINTS ABOVE REPLACEMENT ====================
// Replacement level = best player available at each position after draft-worthy players are gone
// For a 12-team league with standard rosters, replacement level is roughly the Nth-best player
// where N = (roster slots at position) * numTeams
function calcReplacementLevels(players, numTeams) {
    const posSlots = { C: 1, '1B': 1, '2B': 1, '3B': 1, SS: 1, OF: 4, SP: 5, RP: 2 };
    const replacement = {};
    for (const [pos, slots] of Object.entries(posSlots)) {
        const eligible = players
            .filter(p => p.pos && p.pos.includes(pos))
            .sort((a, b) => (b.projPoints || b.value || 0) - (a.projPoints || a.value || 0));
        const repIdx = Math.min(slots * numTeams, eligible.length - 1);
        replacement[pos] = eligible[repIdx] ? (eligible[repIdx].projPoints || eligible[repIdx].value || 0) : 0;
    }
    return replacement;
}

function getPlayerPAR(player, replacementLevels) {
    const pts = player.projPoints || player.value || 0;
    // Use the position with the HIGHEST replacement level (worst positional advantage)
    // This gives the most conservative PAR estimate
    let bestRep = 0;
    const positions = player.type === 'pit'
        ? (player.pos.includes('RP') || (player.sv || 0) > 10 ? ['RP'] : ['SP'])
        : player.pos.filter(p => !['UTIL', 'DH', 'P', 'IF'].includes(p));
    for (const pos of positions) {
        if (replacementLevels[pos] !== undefined && replacementLevels[pos] > bestRep) {
            bestRep = replacementLevels[pos];
        }
    }
    return Math.round((pts - bestRep) * 10) / 10;
}

// Value gap: difference between projected points rank and ADP rank
function calcValueGap(player, allPlayers) {
    if (!player.projPoints || !player.adp) return 0;
    // Rank by projPoints among all available
    const sorted = allPlayers
        .filter(p => !p.drafted && p.projPoints)
        .sort((a, b) => b.projPoints - a.projPoints);
    const ptsRank = sorted.findIndex(p => p.name === player.name) + 1;
    if (ptsRank === 0) return 0;
    // ADP rank = position in ADP ordering
    const adpSorted = allPlayers
        .filter(p => !p.drafted && p.adp)
        .sort((a, b) => a.adp - b.adp);
    const adpRank = adpSorted.findIndex(p => p.name === player.name) + 1;
    if (adpRank === 0) return 0;
    return adpRank - ptsRank; // positive = undervalued (points rank better than ADP)
}

// ==================== INITIALIZATION ====================
function startDraft() {
    state.mode = document.getElementById('setup-mode').value;
    state.numTeams = parseInt(document.getElementById('setup-teams').value);
    state.myPosition = parseInt(document.getElementById('setup-position').value);
    state.totalRounds = parseInt(document.getElementById('setup-rounds').value);
    state.currentOverallPick = 1;
    state.myTeam = [];
    state.draftLog = [];
    state.draftedNames = new Set();
    state.availablePlayers = JSON.parse(JSON.stringify(PLAYERS));

    // Swap to points-specific ranks/ADP when in points mode
    if (state.mode === 'points') {
        state.availablePlayers.forEach(p => {
            p.rotoYahooRank = p.yahooRank;
            p.rotoAdp = p.adp;
            if (p.pointsYahooRank) p.yahooRank = p.pointsYahooRank;
            if (p.pointsAdp) p.adp = p.pointsAdp;
        });
    }

    // Calculate values for each player
    state.availablePlayers.forEach(p => {
        p.drafted = false;
        if (state.mode === 'points') {
            // Use Yahoo projected points (Rotowire w/ league scoring) when available, else calculate
            if (p.yahooPoints) {
                p.projPoints = p.yahooPoints;
                p.estGames = p.yahooGP || (p.type === 'bat'
                    ? ((p.yahooProj && p.yahooProj.gp) ? p.yahooProj.gp : Math.round(p.pa / 4.3))
                    : (p.pos.includes('RP') ? Math.round(p.ip / 0.95) : Math.round(p.ip / 5.8)));
                p.ppg = p.yahooPPG || (p.estGames > 0 ? Math.round((p.projPoints / p.estGames) * 100) / 100 : 0);
            } else {
                p.projPoints = calcPointsValue(p);
                if (p.type === 'bat') {
                    p.estGames = (p.yahooProj && p.yahooProj.gp) ? p.yahooProj.gp : Math.round(p.pa / 4.3);
                } else {
                    p.estGames = p.pos.includes('RP') ? Math.round(p.ip / 0.95) : Math.round(p.ip / 5.8);
                }
                p.ppg = p.estGames > 0 ? Math.round((p.projPoints / p.estGames) * 10) / 10 : 0;
            }
            // Points value with FORMAT boost
            let boost = 0;
            if (p.formatNote && p.formatNote.includes('H2H')) boost = p.projPoints * 0.03;
            // Personal targets get a small boost
            if (PERSONAL_TARGETS.includes(p.name)) boost += p.projPoints * 0.02;
            p.value = p.projPoints + boost;
        } else {
            p.sgpValue = calcSGPValue(p);
            p.value = p.sgpValue;
        }
    });

    // Calculate PAR and value gap for points mode
    if (state.mode === 'points') {
        state.replacementLevels = calcReplacementLevels(state.availablePlayers, state.numTeams);
        state.availablePlayers.forEach(p => {
            p.par = getPlayerPAR(p, state.replacementLevels);
            p.valueGap = calcValueGap(p, state.availablePlayers);
        });
    }

    document.getElementById('setup-modal').classList.add('hidden');
    document.getElementById('draft-header').classList.remove('hidden');
    document.getElementById('dashboard').classList.remove('hidden');
    document.getElementById('draft-log-toggle').classList.remove('hidden');

    const badge = document.getElementById('league-badge');
    badge.textContent = state.mode === 'roto' ? 'ROTO 5x5' : 'H2H PTS';
    badge.style.background = state.mode === 'roto' ? '#e17055' : '#4361ee';

    document.getElementById('cat-header').textContent =
        state.mode === 'roto' ? 'Category Tracker' : 'Points Tracker';
    document.getElementById('needs-header').textContent =
        state.mode === 'roto' ? 'Category Needs' : 'Roster Needs';

    buildPositionTabs();
    updateDraftStatus();
    renderPlayers();
    renderMyTeam();
    renderRecommendations();
    renderPositionScarcity();
    renderCategoryTracker();
    renderDraftScript();
    renderNotes();
}

// ==================== SNAKE DRAFT LOGIC ====================
function getPickInfo(overallPick) {
    const round = Math.ceil(overallPick / state.numTeams);
    const pickInRound = ((overallPick - 1) % state.numTeams) + 1;
    const isOddRound = round % 2 === 1;
    const teamPicking = isOddRound ? pickInRound : (state.numTeams - pickInRound + 1);
    return { round, pickInRound, teamPicking, isMyPick: teamPicking === state.myPosition };
}

function getMyPicks() {
    const picks = [];
    const totalPicks = state.numTeams * state.totalRounds;
    for (let i = 1; i <= totalPicks; i++) {
        const info = getPickInfo(i);
        if (info.isMyPick) picks.push(i);
    }
    return picks;
}

function getNextMyPicks(count = 3) {
    const myPicks = getMyPicks();
    return myPicks.filter(p => p >= state.currentOverallPick).slice(0, count);
}

function picksUntilMyTurn() {
    const nextPicks = getNextMyPicks(1);
    if (nextPicks.length === 0) return -1;
    return nextPicks[0] - state.currentOverallPick;
}

function isMyCurrentPick() {
    return getPickInfo(state.currentOverallPick).isMyPick;
}

// ==================== VALUE CALCULATIONS ====================
function calcPointsValue(player) {
    if (player.type === 'bat') {
        const singles = player.h - (player.d || 0) - (player.t3 || 0) - player.hr;
        const pts = (player.r * POINTS_SCORING.r)
            + (singles * POINTS_SCORING.singles)
            + ((player.d || 0) * POINTS_SCORING.doubles)
            + ((player.t3 || 0) * POINTS_SCORING.triples)
            + (player.hr * POINTS_SCORING.hr)
            + (player.rbi * POINTS_SCORING.rbi)
            + (player.sb * POINTS_SCORING.sb)
            + (player.bb * POINTS_SCORING.bb)
            + ((player.hbp || 0) * POINTS_SCORING.hbp)
            + (player.k * POINTS_SCORING.k);
        return Math.round(pts * 10) / 10;
    } else {
        const pts = (player.ip * POINTS_SCORING.ip)
            + ((player.w || 0) * POINTS_SCORING.w)
            + ((player.l || 0) * POINTS_SCORING.l)
            + ((player.sv || 0) * POINTS_SCORING.sv)
            + ((player.hld || 0) * POINTS_SCORING.hld)
            + (player.k * POINTS_SCORING.k_pitch)
            + ((player.ha || 0) * POINTS_SCORING.h_allowed)
            + ((player.er || 0) * POINTS_SCORING.er)
            + ((player.bba || 0) * POINTS_SCORING.bb_allowed)
            + ((player.qs || 0) * POINTS_SCORING.qs);
        return Math.round(pts * 10) / 10;
    }
}

function calcSGPValue(player) {
    if (player.type === 'bat') {
        const bl = TEAM_BASELINES;
        // Counting stats
        const sgpCounting = (player.r / SGP_DENOMS.r)
            + (player.hr / SGP_DENOMS.hr)
            + (player.rbi / SGP_DENOMS.rbi)
            + (player.sb / SGP_DENOMS.sb);
        // AVG: AB-weighted marginal contribution
        const playerAB = player.pa - player.bb - (player.hbp || 0);
        const newTeamAVG = (bl.teamH + player.h) / (bl.teamAB + playerAB);
        const avgSGP = (newTeamAVG - bl.leagueAVG) / SGP_DENOMS.avg;
        return Math.round((sgpCounting + avgSGP) * 100) / 100;
    } else {
        const bl = TEAM_BASELINES;
        // Counting stats
        const sgpCounting = ((player.w || 0) / SGP_DENOMS.w)
            + ((player.sv || 0) / SGP_DENOMS.sv)
            + (player.k / SGP_DENOMS.k_pitch);
        // ERA: IP-weighted marginal contribution
        const playerER = (player.era * player.ip) / 9;
        const newTeamERA = ((bl.teamER + playerER) * 9) / (bl.teamIP + player.ip);
        const eraSGP = (bl.leagueERA - newTeamERA) / Math.abs(SGP_DENOMS.era);
        // WHIP: IP-weighted marginal contribution
        const playerHBB = (player.ha || 0) + (player.bba || 0);
        const newTeamWHIP = (bl.teamHBB + playerHBB) / (bl.teamIP + player.ip);
        const whipSGP = (bl.leagueWHIP - newTeamWHIP) / Math.abs(SGP_DENOMS.whip);
        return Math.round((sgpCounting + eraSGP + whipSGP) * 100) / 100;
    }
}

// ==================== DRAFT ACTIONS ====================
function draftPlayer(playerName, toMyTeam = false) {
    const player = state.availablePlayers.find(p => p.name === playerName && !p.drafted);
    if (!player) {
        console.warn('Player not found or already drafted:', playerName);
        return;
    }

    // Check tier alert BEFORE marking as drafted
    checkTierAlert(player);

    player.drafted = true;
    state.draftedNames.add(player.name);
    const pickInfo = getPickInfo(state.currentOverallPick);
    const isMyPick = toMyTeam || pickInfo.isMyPick;

    if (isMyPick) {
        state.myTeam.push(player);
        console.log('[DRAFT] Added to MY TEAM:', player.name, '| Team size:', state.myTeam.length, '| Positions:', player.pos);
    }

    state.draftLog.push({
        pick: state.currentOverallPick,
        round: pickInfo.round,
        pickInRound: pickInfo.pickInRound,
        player: player,
        isMyPick: isMyPick
    });

    // Visual confirmation
    showPickConfirmation(player, isMyPick, state.currentOverallPick);

    state.currentOverallPick++;
    updateAll();
}

function showPickConfirmation(player, isMyPick, pickNum) {
    const el = document.getElementById('pick-confirmation');
    if (!el) return;
    if (isMyPick) {
        el.innerHTML = `<strong>YOUR PICK #${pickNum}:</strong> ${player.name} (${player.team} - ${player.pos.join('/')})`;
        el.className = 'pick-confirm my-pick-confirm';
    } else {
        el.innerHTML = `<span class="muted">Pick #${pickNum}:</span> ${player.name} <span class="muted">(${player.team})</span>`;
        el.className = 'pick-confirm other-pick-confirm';
    }
    el.classList.remove('hidden');
    clearTimeout(el._timeout);
    el._timeout = setTimeout(() => el.classList.add('hidden'), 4000);
}

function skipPick() {
    const pickInfo = getPickInfo(state.currentOverallPick);
    state.draftLog.push({
        pick: state.currentOverallPick,
        round: pickInfo.round,
        pickInRound: pickInfo.pickInRound,
        player: null,
        isMyPick: false
    });
    state.currentOverallPick++;
    updateAll();
}

function undoLastPick() {
    if (state.draftLog.length === 0) return;
    const last = state.draftLog.pop();
    state.currentOverallPick--;

    if (last.player) {
        last.player.drafted = false;
        state.draftedNames.delete(last.player.name);
        if (last.isMyPick) {
            state.myTeam = state.myTeam.filter(p => p.name !== last.player.name);
        }
    }
    updateAll();
}

function updateAll() {
    // Recalculate PAR and value gap after each pick (points mode)
    if (state.mode === 'points') {
        const avail = state.availablePlayers.filter(p => !p.drafted);
        state.replacementLevels = calcReplacementLevels(avail, state.numTeams);
        avail.forEach(p => {
            p.par = getPlayerPAR(p, state.replacementLevels);
            p.valueGap = calcValueGap(p, state.availablePlayers);
        });
    }
    const fns = [updateDraftStatus, renderPlayers, renderMyTeam, renderRecommendations, renderPositionScarcity, renderCategoryTracker, renderDraftLog, renderCategoryNeeds];
    for (const fn of fns) {
        try { fn(); } catch (e) { console.error('[updateAll] ' + fn.name + ' threw:', e); }
    }
}

// ==================== UI UPDATES ====================
function updateDraftStatus() {
    const pickInfo = getPickInfo(state.currentOverallPick);
    document.getElementById('current-round').textContent = pickInfo.round;
    document.getElementById('current-pick').textContent = pickInfo.pickInRound;
    document.getElementById('overall-pick').textContent = `(#${state.currentOverallPick} overall)`;

    const remaining = picksUntilMyTurn();
    const banner = document.getElementById('my-turn-banner');
    const remainingText = document.getElementById('picks-remaining-text');

    if (remaining === 0) {
        banner.classList.remove('hidden');
        remainingText.innerHTML = '<span style="color:var(--my-turn);font-weight:700">YOU ARE ON THE CLOCK!</span>';
    } else if (remaining > 0) {
        banner.classList.add('hidden');
        remainingText.innerHTML = `<span id="picks-remaining">${remaining}</span> pick${remaining !== 1 ? 's' : ''} until your turn`;
    } else {
        banner.classList.add('hidden');
        remainingText.textContent = 'Draft complete';
    }

    const nextPicks = getNextMyPicks(3);
    const upcomingEl = document.getElementById('upcoming-picks');
    if (nextPicks.length > 0) {
        upcomingEl.textContent = nextPicks.map(p => {
            const info = getPickInfo(p);
            return `Rd${info.round}/#${p}`;
        }).join(', ');
    } else {
        upcomingEl.textContent = 'None remaining';
    }
}

// ==================== TIER LOOKUP ====================
// Returns the best (lowest number = best) tier a player belongs to across their positions
function getPlayerTier(player) {
    if (!player || player.drafted) return null;
    const available = state.availablePlayers.filter(p => !p.drafted);
    let bestTier = 99;
    let bestPos = '';

    const positions = player.type === 'pit'
        ? (player.pos.includes('SP') ? ['SP'] : player.pos.includes('RP') ? ['RP'] : ['SP'])
        : player.pos.filter(p => !['UTIL','DH','P'].includes(p));

    // If player only has UTIL (like Ohtani), treat them as a universal hitter
    if (positions.length === 0 && player.type === 'bat') {
        // Rank among all hitters by value
        const allBat = available.filter(p => p.type === 'bat').sort((a,b) => b.value - a.value);
        const rank = allBat.findIndex(p => p.name === player.name);
        if (rank < 5) return { tier: 1, pos: 'UTIL' };
        if (rank < 15) return { tier: 2, pos: 'UTIL' };
        if (rank < 30) return { tier: 3, pos: 'UTIL' };
        return { tier: 4, pos: 'UTIL' };
    }

    for (const pos of positions) {
        const tiers = getPositionTiers(pos, available);
        for (const t of tiers) {
            if (t.players.some(p => p.name === player.name) && t.tier < bestTier) {
                bestTier = t.tier;
                bestPos = pos;
            }
        }
    }
    return bestTier < 99 ? { tier: bestTier, pos: bestPos } : null;
}

// Check if player is the LAST remaining in their tier at any position
function isLastOfTier(player) {
    if (!player || player.drafted) return null;
    const available = state.availablePlayers.filter(p => !p.drafted);
    const positions = player.type === 'pit'
        ? (player.pos.includes('SP') ? ['SP'] : player.pos.includes('RP') ? ['RP'] : [])
        : player.pos.filter(p => !['UTIL','DH','P'].includes(p));

    for (const pos of positions) {
        const tiers = getPositionTiers(pos, available);
        for (const t of tiers) {
            if (t.players.some(p => p.name === player.name) && t.players.length === 1 && t.tier <= 3) {
                return { tier: t.tier, pos };
            }
        }
    }
    return null;
}

// ==================== TIER ALERT ON DRAFT ====================
let tierAlert = null;
let tierAlertTimeout = null;

function checkTierAlert(draftedPlayer) {
    // After a player is drafted, check if a tier just emptied
    const available = state.availablePlayers.filter(p => !p.drafted);
    const positions = draftedPlayer.type === 'pit'
        ? (draftedPlayer.pos.includes('SP') ? ['SP'] : draftedPlayer.pos.includes('RP') ? ['RP'] : [])
        : draftedPlayer.pos.filter(p => !['UTIL','DH','P'].includes(p));

    for (const pos of positions) {
        // Recalculate tiers and check if any are newly empty
        // Compare with pre-draft tier counts (we use a simple heuristic:
        // if the player was last of their tier, alert)
        const tiers = getPositionTiers(pos, state.availablePlayers.filter(p => !p.drafted && p.name !== draftedPlayer.name));
        // Check if the tier that contained the drafted player is now empty
        const allIncluding = state.availablePlayers.filter(p => !p.drafted || p.name === draftedPlayer.name);
        const tiersWithPlayer = getPositionTiers(pos, allIncluding);
        for (const tw of tiersWithPlayer) {
            if (tw.players.some(p => p.name === draftedPlayer.name) && tw.players.length === 1 && tw.tier <= 3) {
                showTierAlert(tw.tier, pos, draftedPlayer.name);
            }
        }
    }
}

function showTierAlert(tier, pos, playerName) {
    const alertEl = document.getElementById('tier-alert');
    if (!alertEl) return;
    alertEl.innerHTML = `<strong>TIER ${tier} ${pos} GONE!</strong> ${playerName} was the last. Tier ${tier + 1} starts now.`;
    alertEl.classList.remove('hidden');
    alertEl.classList.add('flash');
    clearTimeout(tierAlertTimeout);
    tierAlertTimeout = setTimeout(() => {
        alertEl.classList.add('hidden');
        alertEl.classList.remove('flash');
    }, 8000);
}

// ==================== POSITION TABS ====================
function buildPositionTabs() {
    const positions = ['ALL', 'C', '1B', '2B', 'SS', '3B', 'OF', 'UTIL', 'SP', 'RP', 'SP/RP'];
    const container = document.getElementById('position-tabs');
    container.innerHTML = '';
    positions.forEach(pos => {
        const btn = document.createElement('button');
        btn.className = `pos-tab${pos === 'ALL' ? ' active' : ''}`;
        btn.dataset.pos = pos;
        btn.textContent = pos;
        btn.onclick = () => {
            document.querySelectorAll('.pos-tab').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            state.activePositionFilter = pos;
            state.activeTagFilter = null;
            document.querySelectorAll('.tag-tab').forEach(b => b.classList.remove('active'));
            renderPlayers();
        };
        container.appendChild(btn);
    });

    // Badge/tag filter buttons
    const tags = [
        {key:'flyer', label:'FLYER', color:'#a29bfe', field:'lateRoundFlyer'},
        {key:'roto', label:'+ROTO', color:'var(--accent)', field:'formatNote', match:'Roto'},
        {key:'sleeper', label:'SLEEPER', color:'var(--great-value)', field:'cbsSleeper'},
        {key:'breakout', label:'BREAKOUT', color:'var(--good-value)', field:'cbsBreakout'},
        {key:'bust', label:'BUST', color:'var(--bad-value)', field:'cbsBust'},
        {key:'rookie', label:'ROOKIE', color:'#fdcb6e', field:'isRookie'},
    ];
    const tagContainer = document.createElement('div');
    tagContainer.style.cssText = 'display:flex;gap:4px;margin-top:4px;flex-wrap:wrap';
    tags.forEach(tag => {
        const btn = document.createElement('button');
        btn.className = 'tag-tab';
        btn.textContent = tag.label;
        btn.style.cssText = `padding:2px 8px;border-radius:10px;font-size:0.7em;font-weight:800;cursor:pointer;border:1px solid ${tag.color};background:transparent;color:${tag.color};letter-spacing:0.5px`;
        btn.onclick = () => {
            const wasActive = state.activeTagFilter === tag.key;
            state.activeTagFilter = wasActive ? null : tag.key;
            document.querySelectorAll('.tag-tab').forEach(b => b.style.opacity = '1');
            if (!wasActive) btn.style.opacity = '1';
            document.querySelectorAll('.tag-tab').forEach(b => {
                if (state.activeTagFilter && b !== btn) b.style.opacity = '0.4';
                else b.style.opacity = '1';
            });
            renderPlayers();
        };
        tagContainer.appendChild(btn);
    });
    container.after(tagContainer);
}

// ==================== PLAYER TABLE ====================
function renderPlayers() {
    const search = document.getElementById('player-search').value.toLowerCase();
    const sortBy = document.getElementById('sort-select').value;
    const posFilter = state.activePositionFilter;
    const isMyPick = isMyCurrentPick();

    // Build header
    const thead = document.getElementById('player-thead');
    if (state.mode === 'points') {
        thead.innerHTML = `<tr>
            <th>#</th><th>Player</th><th>ExRk</th><th>ADP</th><th>TotPts</th><th>PAR</th><th>PPG</th><th>Val</th><th>Pos</th><th>Team</th>
            <th>R</th><th>HR</th><th>RBI</th><th>SB</th>
            <th>K</th><th>BB</th>
        </tr>`;
    } else {
        thead.innerHTML = `<tr>
            <th>#</th><th>Player</th><th>ExRk</th><th>Rk</th><th>ADP</th><th>SGP</th><th>Pos</th><th>Team</th>
            <th>R</th><th>HR</th><th>RBI</th><th>SB</th>
            <th>AVG</th><th>W/SV</th><th>K</th><th>ERA</th><th>WHIP</th>
        </tr>`;
    }

    // Filter
    let players = state.availablePlayers.filter(p => {
        if (p.drafted || state.draftedNames.has(p.name)) return false;
        if (search && !p.name.toLowerCase().includes(search) && !p.team.toLowerCase().includes(search)) return false;
        if (posFilter !== 'ALL') {
            if (posFilter === 'SP/RP') {
                // SParks: dual SP/RP eligible OR RP-only guys who will start
                const isDual = p.pos.includes('SP') && p.pos.includes('RP');
                const isSpark = SPARKS_RP_STARTERS.includes(p.name);
                if (!isDual && !isSpark) return false;
            } else if (posFilter === 'SP' || posFilter === 'RP') {
                if (!p.pos.includes(posFilter) && !p.pos.includes('P')) return false;
            } else if (posFilter === 'UTIL') {
                if (p.type !== 'bat') return false;
            } else {
                if (!p.pos.includes(posFilter)) return false;
            }
        }
        // Tag filter
        if (state.activeTagFilter) {
            switch (state.activeTagFilter) {
                case 'flyer': if (!p.lateRoundFlyer) return false; break;
                case 'roto': if (!p.formatNote || !p.formatNote.includes('Roto')) return false; break;
                case 'sleeper': if (!p.cbsSleeper) return false; break;
                case 'breakout': if (!p.cbsBreakout) return false; break;
                case 'bust': if (!p.cbsBust) return false; break;
                case 'rookie': if (!p.isRookie) return false; break;
            }
        }
        return true;
    });

    // Sort
    players.sort((a, b) => {
        switch (sortBy) {
            case 'value': return b.value - a.value;
            case 'expertRank': return (a.expertRank || 999) - (b.expertRank || 999);
            case 'yahooRank': return (a.yahooRank || 999) - (b.yahooRank || 999);
            case 'adp': return (a.adp || 999) - (b.adp || 999);
            case 'points': return (b.projPoints || b.value) - (a.projPoints || a.value);
            case 'par': return (b.par || 0) - (a.par || 0);
            case 'ppg': return (b.ppg || 0) - (a.ppg || 0);
            case 'valueGap': return (b.valueGap || 0) - (a.valueGap || 0);
            case 'hr': return (b.hr || 0) - (a.hr || 0);
            case 'sb': return (b.sb || 0) - (a.sb || 0);
            case 'avg': return (b.avg || 0) - (a.avg || 0);
            case 'r': return (b.r || 0) - (a.r || 0);
            case 'rbi': return (b.rbi || 0) - (a.rbi || 0);
            case 'k_rate': {
                const aRate = a.type === 'bat' ? (a.k / (a.pa || 1)) : 1;
                const bRate = b.type === 'bat' ? (b.k / (b.pa || 1)) : 1;
                return aRate - bRate;
            }
            default: return b.value - a.value;
        }
    });

    // Render rows
    const tbody = document.getElementById('player-tbody');
    let prevTier = null;
    const rows = players.map((p, i) => {
      try {
        const isNoted = PLAYER_NOTES.some(n => p.name.toLowerCase().includes(n.name.toLowerCase()));
        const valueBadge = getValueBadge(p, players);
        const pending = PENDING_ELIGIBILITY[p.name] || [];
        const posHtml = p.pos.map(pos => `<span class="pos-badge">${pos}</span>`).join('')
            + pending.map(pos => `<span class="pos-badge pending-pos" title="Expected to gain ${pos} eligibility">+${pos}</span>`).join('');

        // Tier badge
        const tierInfo = getPlayerTier(p);
        const lastInfo = isLastOfTier(p);
        let tierHtml = '';
        if (tierInfo) {
            const tierColors = { 1: '#e17055', 2: '#fdcb6e', 3: '#74b9ff', 4: '#636e72' };
            const color = tierColors[tierInfo.tier] || tierColors[4];
            tierHtml = `<span class="tier-badge" style="background:${color}" title="Tier ${tierInfo.tier} ${tierInfo.pos}">T${tierInfo.tier}</span>`;
            if (lastInfo) {
                tierHtml += `<span class="last-of-tier" title="Last Tier ${lastInfo.tier} ${lastInfo.pos}!">LAST T${lastInfo.tier} ${lastInfo.pos}</span>`;
            }
        }

        // Tier separator line
        let separatorRow = '';
        if (posFilter !== 'ALL' && tierInfo) {
            if (prevTier !== null && tierInfo.tier > prevTier) {
                separatorRow = `<tr class="tier-separator"><td colspan="18"><span class="tier-sep-label">— Tier ${tierInfo.tier} ${posFilter} —</span></td></tr>`;
            }
            prevTier = tierInfo.tier;
        }

        // CBS flags + rookie + flyer badges
        let cbsHtml = '';
        if (p.isRookie) cbsHtml += `<span class="rookie-badge" title="Rookie — best-case projections applied">R</span>`;
        if (p.lateRoundFlyer) cbsHtml += `<span class="cbs-flyer" title="${p.lateRoundFlyer}">FLYER</span>`;
        if (p.cbsBust) cbsHtml += `<span class="cbs-bust" title="${p.cbsBust}">BUST</span>`;
        if (p.cbsSleeper) cbsHtml += `<span class="cbs-sleeper" title="${p.cbsSleeper}">SLEEPER</span>`;
        if (p.cbsBreakout) cbsHtml += `<span class="cbs-breakout" title="${p.cbsBreakout}">BREAKOUT</span>`;
        if (p.formatNote) {
            const isRotoMode = state.mode === 'roto';
            const isBetterHere = (isRotoMode && p.formatNote.includes('Roto')) || (!isRotoMode && p.formatNote.includes('H2H'));
            if (isBetterHere) cbsHtml += `<span class="format-boost" title="${p.formatNote}">+FORMAT</span>`;
            else cbsHtml += `<span class="format-drop" title="${p.formatNote}">-FORMAT</span>`;
        }
        // SPark badge for dual SP/RP eligible or RP starters
        let sparkHtml = '';
        if (p.type === 'pit' && ((p.pos.includes('SP') && p.pos.includes('RP')) || SPARKS_RP_STARTERS.includes(p.name))) {
            sparkHtml = '<span class="format-boost" title="SP/RP eligible — starter production in RP slot!" style="background:#9b59b630;color:#9b59b6">SPark</span>';
        }
        const nameCell = `<strong>${p.name}</strong>${tierHtml}${sparkHtml}${cbsHtml}${isNoted ? '<span class="sleeper-tag">NOTE</span>' : ''}`;

        let row;
        // Target badge
        const isTarget = PERSONAL_TARGETS.includes(p.name);
        const targetHtml = isTarget ? '<span class="target-badge" title="Personal target — draft earlier than ADP">TARGET</span>' : '';

        if (state.mode === 'points' && p.type === 'bat') {
            const vg = p.valueGap || 0;
            const vgColor = vg >= 30 ? 'var(--great-value)' : vg >= 10 ? '#27ae60' : vg <= -20 ? 'var(--bad-value)' : '';
            const vgText = vg > 0 ? '+' + vg : vg;
            const parColor = p.par >= 200 ? 'var(--great-value)' : p.par >= 100 ? '#27ae60' : p.par < 0 ? 'var(--bad-value)' : '';
            row = `<tr class="${isMyPick ? 'my-pick-row' : ''}${isTarget ? ' target-row' : ''}" onclick="handleRowClick('${escName(p.name)}')">
                <td class="muted">${i + 1}</td>
                <td>${nameCell}${targetHtml}</td>
                <td class="muted">${p.expertRank || '-'}</td>
                <td class="muted">${p.adp || '-'}</td>
                <td>${valueBadge}</td>
                <td style="color:${parColor};font-weight:600">${Math.round(p.par || 0)}</td>
                <td class="ppg-cell">${p.ppg || '-'}</td>
                <td style="color:${vgColor};font-weight:${Math.abs(vg) >= 10 ? '600' : '400'}" title="Points rank minus ADP rank (+ = undervalued)">${vgText}</td>
                <td>${posHtml}</td>
                <td class="muted">${p.team}</td>
                <td>${p.r}</td><td>${p.hr}</td><td>${p.rbi}</td><td>${p.sb}</td>
                <td style="color:${p.k > 140 ? 'var(--bad-value)' : p.k < 80 ? 'var(--great-value)' : ''}">${p.k}</td>
                <td>${p.bb}</td>
            </tr>`;
        } else if (state.mode === 'points' && p.type === 'pit') {
            const vg = p.valueGap || 0;
            const vgColor = vg >= 30 ? 'var(--great-value)' : vg >= 10 ? '#27ae60' : vg <= -20 ? 'var(--bad-value)' : '';
            const vgText = vg > 0 ? '+' + vg : vg;
            const parColor = p.par >= 200 ? 'var(--great-value)' : p.par >= 100 ? '#27ae60' : p.par < 0 ? 'var(--bad-value)' : '';
            row = `<tr class="${isMyPick ? 'my-pick-row' : ''}${isTarget ? ' target-row' : ''}" onclick="handleRowClick('${escName(p.name)}')">
                <td class="muted">${i + 1}</td>
                <td>${nameCell}${targetHtml}</td>
                <td class="muted">${p.expertRank || '-'}</td>
                <td class="muted">${p.adp || '-'}</td>
                <td>${valueBadge}</td>
                <td style="color:${parColor};font-weight:600">${Math.round(p.par || 0)}</td>
                <td class="ppg-cell">${p.ppg || '-'}</td>
                <td style="color:${vgColor};font-weight:${Math.abs(vg) >= 10 ? '600' : '400'}" title="Points rank minus ADP rank (+ = undervalued)">${vgText}</td>
                <td>${posHtml}</td>
                <td class="muted">${p.team}</td>
                <td>${p.ip}</td><td>${p.k}</td><td>${p.era.toFixed(2)}</td><td>${(p.sv || 0) + (p.hld || 0)}</td>
                <td>${p.w || 0}W</td>
                <td>${p.qs || 0}QS</td>
            </tr>`;
        } else if (p.type === 'bat') {
            row = `<tr class="${isMyPick ? 'my-pick-row' : ''}" onclick="handleRowClick('${escName(p.name)}')">
                <td class="muted">${i + 1}</td>
                <td>${nameCell}</td>
                <td class="muted">${p.expertRank || '-'}</td>
                <td class="muted">${p.yahooRank || '-'}</td>
                <td class="muted">${p.adp || '-'}</td>
                <td>${valueBadge}</td>
                <td>${posHtml}</td>
                <td class="muted">${p.team}</td>
                <td>${p.r}</td><td>${p.hr}</td><td>${p.rbi}</td><td>${p.sb}</td>
                <td>${p.avg.toFixed(3)}</td><td>${(p.w||0)}/${(p.sv||0)}</td><td>${p.k||'-'}</td><td>${p.era ? p.era.toFixed(2) : '-'}</td><td>-</td>
            </tr>`;
        } else {
            row = `<tr class="${isMyPick ? 'my-pick-row' : ''}" onclick="handleRowClick('${escName(p.name)}')">
                <td class="muted">${i + 1}</td>
                <td>${nameCell}</td>
                <td class="muted">${p.expertRank || '-'}</td>
                <td class="muted">${p.yahooRank || '-'}</td>
                <td class="muted">${p.adp || '-'}</td>
                <td>${valueBadge}</td>
                <td>${posHtml}</td>
                <td class="muted">${p.team}</td>
                <td>-</td><td>-</td><td>-</td><td>-</td>
                <td>-</td><td>${(p.w||0)}/${(p.sv||0)}</td>
                <td>${p.k}</td><td>${p.era.toFixed(2)}</td><td>${p.whip.toFixed(2)}</td>
            </tr>`;
        }
        return separatorRow + row;
      } catch (e) {
        console.error('[renderPlayers] Error rendering row for', p.name, e);
        return '';
      }
    });
    tbody.innerHTML = rows.join('');
}

function escName(name) {
    return name.replace(/'/g, "\\'");
}

function getValueBadge(player, allAvailable) {
    const val = player.value;
    const values = allAvailable.filter(p => !p.drafted).map(p => p.value).sort((a, b) => b - a);
    const rank = values.indexOf(val);
    const pct = rank / values.length;

    let cls = 'value-fair';
    if (pct < 0.1) cls = 'value-great';
    else if (pct < 0.25) cls = 'value-good';
    else if (pct > 0.6) cls = 'value-bad';

    const display = state.mode === 'points' ? Math.round(player.projPoints || val) : val.toFixed(1);
    return `<span class="value-badge ${cls}">${display}</span>`;
}

function getDraftButtons(player, isMyPick) {
    const name = escName(player.name);
    if (isMyPick) {
        return `<button class="draft-btn my-team" onclick="event.stopPropagation();draftPlayer('${name}', true)" title="Add to my team">MY PICK</button>`;
    }
    return `<button class="draft-btn other-team" onclick="event.stopPropagation();draftPlayer('${name}', false)" title="Mark as drafted">Drafted</button>`;
}

function handleRowClick(playerName) {
    draftPlayer(playerName, isMyCurrentPick());
}

// ==================== MY TEAM ====================
function renderMyTeam() {
    const rosterTemplate = state.mode === 'roto' ? ROSTER_ROTO : ROSTER_POINTS;
    const teamCount = document.getElementById('team-count');
    teamCount.textContent = `(${state.myTeam.length})`;

    // Try to assign players to optimal slots
    const assignments = assignPlayersToSlots(state.myTeam, rosterTemplate);

    const html = rosterTemplate.map((slot, i) => {
        const player = assignments[i];
        if (player) {
            return `<div class="roster-slot filled">
                <span class="pos-label">${slot}</span>
                <span class="player-name">${player.name}</span>
                <span class="muted">${player.team}</span>
            </div>`;
        }
        return `<div class="roster-slot empty">
            <span class="pos-label">${slot}</span>
            <span class="player-name">Empty</span>
        </div>`;
    }).join('');

    document.getElementById('my-roster').innerHTML = html;
}

function assignPlayersToSlots(players, template) {
    const assignments = new Array(template.length).fill(null);
    const used = new Set();

    // First pass: assign to exact position matches (non-flex slots)
    const flexSlots = ['UTIL', 'IF', 'P', 'BN'];
    for (let i = 0; i < template.length; i++) {
        if (flexSlots.includes(template[i])) continue;
        for (const p of players) {
            if (used.has(p.name)) continue;
            if (canPlaySlot(p, template[i])) {
                assignments[i] = p;
                used.add(p.name);
                break;
            }
        }
    }

    // Second pass: IF slots
    for (let i = 0; i < template.length; i++) {
        if (template[i] !== 'IF') continue;
        for (const p of players) {
            if (used.has(p.name)) continue;
            if (p.type === 'bat' && p.pos.some(pos => ['1B','2B','SS','3B'].includes(pos))) {
                assignments[i] = p;
                used.add(p.name);
                break;
            }
        }
    }

    // Third pass: UTIL slots (any hitter)
    for (let i = 0; i < template.length; i++) {
        if (template[i] !== 'UTIL') continue;
        for (const p of players) {
            if (used.has(p.name)) continue;
            if (p.type === 'bat') {
                assignments[i] = p;
                used.add(p.name);
                break;
            }
        }
    }

    // Fourth pass: P slots (any pitcher)
    for (let i = 0; i < template.length; i++) {
        if (template[i] !== 'P') continue;
        for (const p of players) {
            if (used.has(p.name)) continue;
            if (p.type === 'pit') {
                assignments[i] = p;
                used.add(p.name);
                break;
            }
        }
    }

    // Fifth pass: BN slots (anyone remaining)
    for (let i = 0; i < template.length; i++) {
        if (template[i] !== 'BN') continue;
        for (const p of players) {
            if (used.has(p.name)) continue;
            assignments[i] = p;
            used.add(p.name);
            break;
        }
    }

    return assignments;
}

function canPlaySlot(player, slot) {
    if (slot === 'UTIL') return player.type === 'bat';
    if (slot === 'BN') return true;
    if (slot === 'P') return player.type === 'pit';
    if (slot === 'IF') return player.type === 'bat' && player.pos.some(p => ['1B','2B','SS','3B'].includes(p));
    // Don't let batters fill pitcher-only slots or pitchers fill batter-only slots
    if (['SP','RP'].includes(slot) && player.type === 'bat') return false;
    if (['C','1B','2B','3B','SS','OF'].includes(slot) && player.type === 'pit') return false;
    return player.pos.includes(slot);
}

// ==================== SMART RECOMMENDATIONS ====================
function calcSmartScore(player) {
    const nextPicks = getNextMyPicks(2);
    const myNextPick = nextPicks[0] || state.currentOverallPick;
    const mySecondPick = nextPicks[1] || myNextPick + (state.numTeams * 2);
    const adp = player.adp || 999;

    // 1. BASE VALUE
    let score = player.value;

    // 2. ADP URGENCY: Will this player be gone before my next pick?
    // If their ADP is before my next pick, they're likely getting taken = urgent
    // If their ADP is well after my next pick, I can wait = not urgent
    let urgencyTag = '';
    if (adp <= state.currentOverallPick) {
        // Already past their ADP — they're a steal if still available
        score *= 1.4;
        urgencyTag = 'STEAL';
    } else if (adp < myNextPick) {
        // Will likely be gone before my next pick
        score *= 1.25;
        urgencyTag = 'NOW';
    } else if (adp < mySecondPick) {
        // Might survive to my next pick but risky
        score *= 1.0;
        urgencyTag = '';
    } else {
        // ADP well after my next pick — can probably wait
        score *= 0.65;
        urgencyTag = 'WAIT';
    }

    // 3A. POINTS-MODE NEEDS: PAR-based scoring + positional depth awareness
    let catTag = '';
    if (state.mode === 'points' && state.myTeam.length >= 2) {
        const tags = [];
        // Boost by PAR — positional scarcity matters more in points
        if (player.par) {
            // Normalize PAR to a boost: top PAR players get ~50% boost
            const maxPAR = 350; // approximate max PAR for elite players
            const parBoost = Math.min(player.par / maxPAR, 1) * score * 0.5;
            score += parBoost;
        }

        // Value gap boost — undervalued players get extra juice
        if (player.valueGap && player.valueGap >= 40) {
            score *= 1.2;
            tags.push('BIG VALUE');
        } else if (player.valueGap && player.valueGap >= 20) {
            score *= 1.1;
            tags.push('VALUE');
        }

        // Positional depth: check how many points are left at each position
        if (state.replacementLevels) {
            const positions = player.type === 'pit'
                ? (player.pos.includes('RP') || (player.sv || 0) > 10 ? ['RP'] : ['SP'])
                : player.pos.filter(p => !['UTIL', 'DH', 'P', 'IF'].includes(p));
            for (const pos of positions) {
                const avail = state.availablePlayers.filter(p => !p.drafted && p.pos && p.pos.includes(pos));
                const goodOnes = avail.filter(p => (p.projPoints || 0) > (state.replacementLevels[pos] || 0) * 1.2);
                if (goodOnes.length <= 3 && player.par > 50) {
                    score *= 1.2;
                    tags.push(`${pos} drying up`);
                    break;
                }
            }
        }

        // High PPG bonus for H2H (weekly consistency matters)
        if (player.ppg && player.ppg >= 3.0 && player.type === 'bat') {
            score *= 1.05;
        }

        if (tags.length > 0) catTag = tags.join(' + ');
    }

    // 3B. CATEGORY NEEDS (roto only): Boost players who fill weak categories
    if (state.mode === 'roto' && state.myTeam.length >= 3) {
        const myStats = calcTeamRotoStats();
        const gaps = [];

        if (player.type === 'bat') {
            // Check hitting category gaps (weighted by waiver difficulty)
            const sbPct = ROTO_TARGETS.sb > 0 ? myStats.sb / ROTO_TARGETS.sb : 1;
            const avgPct = ROTO_TARGETS.avg > 0 ? myStats.avg / ROTO_TARGETS.avg : 1;
            const hrPct = ROTO_TARGETS.hr > 0 ? myStats.hr / ROTO_TARGETS.hr : 1;
            const rPct = ROTO_TARGETS.r > 0 ? myStats.r / ROTO_TARGETS.r : 1;
            const rbiPct = ROTO_TARGETS.rbi > 0 ? myStats.rbi / ROTO_TARGETS.rbi : 1;

            // SB gap (hardest to find on waivers, weight 5)
            if (sbPct < 0.7 && player.sb >= 15) { score += 2.5; gaps.push('SB'); }
            else if (sbPct < 0.5 && player.sb >= 8) { score += 1.5; gaps.push('SB'); }

            // AVG gap (second hardest, weight 5)
            if (avgPct < 0.95 && player.avg >= 0.280) { score += 2.0; gaps.push('AVG'); }
            else if (avgPct < 0.90 && player.avg >= 0.270) { score += 1.0; gaps.push('AVG'); }

            // HR gap (weight 3)
            if (hrPct < 0.6 && player.hr >= 25) { score += 1.0; gaps.push('HR'); }

            // R/RBI (weight 2, easier to find)
            if (rPct < 0.5 && player.r >= 80) { score += 0.5; gaps.push('R'); }
            if (rbiPct < 0.5 && player.rbi >= 80) { score += 0.5; gaps.push('RBI'); }
        } else {
            // Pitching category gaps
            const svPct = ROTO_TARGETS.sv > 0 ? myStats.sv / ROTO_TARGETS.sv : 1;
            const wPct = ROTO_TARGETS.w > 0 ? myStats.w / ROTO_TARGETS.w : 1;
            const kPct = ROTO_TARGETS.k_pitch > 0 ? myStats.k_pitch / ROTO_TARGETS.k_pitch : 1;
            const eraPct = ROTO_TARGETS.era > 0 ? (myStats.era > 0 ? ROTO_TARGETS.era / myStats.era : 1) : 1;

            // SV gap (weight 3, closers are scarce)
            if (svPct < 0.3 && (player.sv || 0) >= 20) { score += 3.0; gaps.push('SV'); }
            else if (svPct < 0.6 && (player.sv || 0) >= 10) { score += 1.5; gaps.push('SV'); }

            // ERA/WHIP (weight 4, hard to fix)
            if (eraPct < 0.9 && player.era <= 3.30) { score += 1.5; gaps.push('ERA'); }

            // K (weight 1, easy to stream)
            if (kPct < 0.5 && player.k >= 170) { score += 0.5; gaps.push('K'); }
        }
        if (gaps.length > 0) catTag = 'Fills: ' + gaps.join('+');
    }

    // 4. POSITION SCARCITY: Boost if this is last of tier at a scarce position
    let posTag = '';
    const lastInfo = isLastOfTier(player);
    if (lastInfo && lastInfo.tier <= 2) {
        score += 2.0;
        posTag = `Last T${lastInfo.tier} ${lastInfo.pos}`;
    }

    // 5. UNFILLED POSITION NEED: Boost players who fill an empty roster slot
    if (state.myTeam.length >= 2) {
        const rosterTemplate = state.mode === 'roto' ? ROSTER_ROTO : ROSTER_POINTS;
        const filledPositions = {};
        state.myTeam.forEach(p => {
            if (p.type === 'pit') { if (p.pos.includes('SP')) filledPositions['SP'] = (filledPositions['SP']||0)+1; if (p.pos.includes('RP')) filledPositions['RP'] = (filledPositions['RP']||0)+1; }
            else { p.pos.forEach(pos => { filledPositions[pos] = (filledPositions[pos]||0)+1; }); }
        });
        const needed = {};
        rosterTemplate.forEach(slot => { if (!['UTIL','P','BN','IF'].includes(slot)) needed[slot] = (needed[slot]||0)+1; });

        const playerPositions = player.type === 'pit'
            ? (player.pos.includes('SP') ? ['SP'] : player.pos.includes('RP') ? ['RP'] : [])
            : player.pos.filter(p => !['UTIL','DH','P'].includes(p));

        for (const pos of playerPositions) {
            if (needed[pos] && (!filledPositions[pos] || filledPositions[pos] < needed[pos])) {
                score += 1.5; // Boost for filling an empty required slot
                if (!posTag) posTag = `Need ${pos}`;
                break;
            }
        }
    }

    // 6. INJURY DISCOUNT: reduce score for injured players
    if (player.injuryNote) {
        score *= 0.7;
    }

    // 7. PERSONAL TARGETS: extra boost in recommendations
    if (PERSONAL_TARGETS.includes(player.name)) {
        score *= 1.15;
        if (!urgencyTag || urgencyTag === 'WAIT') urgencyTag = 'TARGET';
    }

    return { score, urgencyTag, catTag, posTag };
}

function renderRecommendations() {
    const available = state.availablePlayers.filter(p => !p.drafted && !state.draftedNames.has(p.name));
    const hasCBS = typeof CBS_RANKINGS !== 'undefined';

    // Calculate smart scores for all available
    const scored = available.map(p => ({
        player: p,
        ...calcSmartScore(p)
    }));
    scored.sort((a, b) => b.score - a.score);

    // Top 8 recommendations with position diversity
    // Ensure we show at most 2 players per primary position group
    const top = [];
    const posCounts = {};
    for (const item of scored) {
        if (top.length >= 8) break;
        const p = item.player;
        const posGroup = p.type === 'pit' ? (p.pos.includes('RP') || (p.sv||0) > 10 ? 'RP' : 'SP')
            : (p.pos.includes('OF') ? 'OF' : p.pos[0] || 'UTIL');
        posCounts[posGroup] = (posCounts[posGroup] || 0) + 1;
        if (posCounts[posGroup] <= 2) {
            top.push(item);
        }
    }
    // Fill remaining slots if diversity filter was too strict
    if (top.length < 8) {
        for (const item of scored) {
            if (top.length >= 8) break;
            if (!top.includes(item)) top.push(item);
        }
    }
    const container = document.getElementById('top-recommendations');

    let html = top.map((item, i) => {
        const p = item.player;
        const valDisplay = state.mode === 'points' ? Math.round(p.projPoints || p.value) + ' pts' : p.value.toFixed(1) + ' SGP';
        const posStr = p.pos.join('/');
        const isNoted = PLAYER_NOTES.some(n => p.name.toLowerCase().includes(n.name.toLowerCase()));

        // CBS rank info
        let cbsInfo = '';
        if (hasCBS) {
            const con = CBS_RANKINGS.consensus[p.name];
            const sw = CBS_RANKINGS.scottWhite[p.name];
            if (con) cbsInfo += `<span class="cbs-rank" title="CBS Consensus">CBS#${con.rank}</span>`;
            if (sw) cbsInfo += `<span class="sw-rank" title="Scott White">SW#${sw.rank}</span>`;
        }

        // Build tags
        let tags = '';
        if (item.urgencyTag === 'STEAL') tags += '<span class="rec-tag steal">STEAL</span>';
        else if (item.urgencyTag === 'NOW') tags += '<span class="rec-tag now">GRAB NOW</span>';
        else if (item.urgencyTag === 'TARGET') tags += '<span class="rec-tag" style="background:#ff006e30;color:#ff006e">TARGET</span>';
        else if (item.urgencyTag === 'WAIT') tags += '<span class="rec-tag wait">Can wait</span>';
        if (item.catTag) tags += `<span class="rec-tag fills">${item.catTag}</span>`;
        if (item.posTag) tags += `<span class="rec-tag pos-urgent">${item.posTag}</span>`;

        return `<div class="rec-card${i === 0 ? ' top-pick' : ''}" onclick="draftPlayer('${escName(p.name)}', ${isMyCurrentPick()})" style="cursor:pointer">
            <div style="display:flex;justify-content:space-between;align-items:center">
                <div>
                    <span class="rec-rank">#${i + 1}</span>
                    <span class="rec-name">${p.name}</span>
                    ${isNoted ? '<span class="sleeper-tag">NOTE</span>' : ''}
                </div>
                <span class="rec-value accent">${valDisplay}</span>
            </div>
            <div class="rec-detail">${p.team} &bull; ${posStr} &bull; ADP: ${p.adp || '?'}${state.mode === 'points' && p.par ? ' &bull; <strong>' + Math.round(p.par) + ' PAR</strong>' : ''}${state.mode === 'points' && p.ppg ? ' &bull; ' + p.ppg + ' PPG' : ''}${state.mode === 'points' && p.valueGap >= 15 ? ' &bull; <span style="color:#27ae60">+' + p.valueGap + ' val</span>' : ''}${cbsInfo ? ' &bull; ' + cbsInfo : ''}</div>
            ${tags ? `<div class="rec-tags">${tags}</div>` : ''}
        </div>`;
    }).join('');

    // CBS Top Picks section: show highest-ranked CBS consensus players still available
    if (hasCBS) {
        const cbsAvail = available
            .filter(p => CBS_RANKINGS.consensus[p.name])
            .sort((a, b) => CBS_RANKINGS.consensus[a.name].rank - CBS_RANKINGS.consensus[b.name].rank)
            .slice(0, 5);

        const swAvail = available
            .filter(p => CBS_RANKINGS.scottWhite[p.name])
            .sort((a, b) => CBS_RANKINGS.scottWhite[a.name].rank - CBS_RANKINGS.scottWhite[b.name].rank)
            .slice(0, 5);

        if (cbsAvail.length > 0) {
            html += '<div class="cbs-section"><h3>CBS Consensus Top Available</h3>';
            html += cbsAvail.map(p => {
                const con = CBS_RANKINGS.consensus[p.name];
                return `<div class="cbs-pick" onclick="handleRowClick('${escName(p.name)}')">
                    <span class="cbs-rank-num">#${con.rank}</span> ${p.name}
                    <span class="muted">${p.pos.join('/')} $${con.dollarValue}</span>
                </div>`;
            }).join('');
            html += '</div>';
        }

        if (swAvail.length > 0) {
            html += '<div class="cbs-section sw"><h3>Scott White Top Available</h3>';
            html += swAvail.map(p => {
                const sw = CBS_RANKINGS.scottWhite[p.name];
                return `<div class="cbs-pick" onclick="handleRowClick('${escName(p.name)}')">
                    <span class="sw-rank-num">#${sw.rank}</span> ${p.name}
                    <span class="muted">${p.pos.join('/')} $${sw.dollarValue}</span>
                </div>`;
            }).join('');
            html += '</div>';
        }
    }

    container.innerHTML = html;
}

// ==================== POSITION TIERS & SCARCITY ====================
function getPositionTiers(pos, allAvailable) {
    // Get players at this position sorted by value
    let players = allAvailable.filter(p => p.pos.includes(pos));
    players.sort((a, b) => b.value - a.value);

    // Define tier sizes based on position (for 12-team league)
    const tierSizes = {
        C: [3, 5, 6],      // Tier1: top3, Tier2: 4-8, Tier3: 9-14
        '1B': [4, 6, 6],
        '2B': [3, 5, 6],
        SS: [5, 6, 6],
        '3B': [3, 5, 6],
        OF: [10, 15, 15],   // 3 OF slots = larger tiers
        SP: [8, 12, 15],
        RP: [5, 8, 10]
    };
    const sizes = tierSizes[pos] || [4, 6, 8];
    const tiers = [];
    let idx = 0;
    for (let t = 0; t < sizes.length; t++) {
        const tierPlayers = players.slice(idx, idx + sizes[t]);
        if (tierPlayers.length > 0) {
            tiers.push({
                tier: t + 1,
                players: tierPlayers,
                minValue: tierPlayers.length > 0 ? tierPlayers[tierPlayers.length - 1].value : 0,
                maxValue: tierPlayers.length > 0 ? tierPlayers[0].value : 0,
            });
        }
        idx += sizes[t];
    }
    // Tier 4: everyone else
    if (idx < players.length) {
        const rest = players.slice(idx);
        tiers.push({ tier: tiers.length + 1, players: rest, minValue: rest[rest.length-1].value, maxValue: rest[0].value });
    }
    return tiers;
}

function renderPositionScarcity() {
    const positions = ['C', '1B', '2B', 'SS', '3B', 'OF', 'SP', 'RP'];
    const available = state.availablePlayers.filter(p => !p.drafted);

    const container = document.getElementById('position-scarcity');
    container.innerHTML = positions.map(pos => {
        const tiers = getPositionTiers(pos, available);
        const tierHtml = tiers.map(t => {
            const left = t.players.length;
            let cls = 'plenty';
            let urgency = '';
            if (left === 0) { cls = 'scarce'; urgency = 'GONE'; }
            else if (left <= 2) { cls = 'scarce'; urgency = 'NOW!'; }
            else if (left <= 4) { cls = 'ok'; urgency = 'soon'; }
            const barPct = Math.min(100, (left / (t.players.length + 2)) * 100);
            const topName = t.players.length > 0 ? t.players[0].name.split(' ').pop() : '';

            return `<div style="display:flex;align-items:center;gap:4px;font-size:0.75em;padding:1px 0">
                <span style="min-width:18px;color:var(--text-dim)">T${t.tier}</span>
                <div class="scarcity-bar-bg" style="height:8px">
                    <div class="scarcity-bar ${cls}" style="width:${barPct}%"></div>
                </div>
                <span style="min-width:18px;text-align:right;font-family:monospace;color:${cls === 'scarce' ? 'var(--bad-value)' : cls === 'ok' ? 'var(--fair-value)' : 'var(--text-muted)'}">${left}</span>
                ${urgency ? `<span style="font-weight:700;color:var(--bad-value);font-size:0.85em">${urgency}</span>` : ''}
            </div>`;
        }).join('');

        const totalLeft = tiers.reduce((s, t) => s + t.players.length, 0);
        return `<div style="margin-bottom:8px">
            <div style="display:flex;justify-content:space-between;align-items:center">
                <span class="scarcity-pos">${pos}</span>
                <span class="muted" style="font-size:0.7em">${totalLeft} avail</span>
            </div>
            ${tierHtml}
        </div>`;
    }).join('');
}

// ==================== CATEGORY TRACKER ====================
function renderCategoryTracker() {
    const container = document.getElementById('category-tracker');

    if (state.mode === 'roto') {
        const myStats = calcTeamRotoStats();
        const cats = [
            { label: 'R', val: myStats.r, target: ROTO_TARGETS.r },
            { label: 'HR', val: myStats.hr, target: ROTO_TARGETS.hr },
            { label: 'RBI', val: myStats.rbi, target: ROTO_TARGETS.rbi },
            { label: 'SB', val: myStats.sb, target: ROTO_TARGETS.sb },
            { label: 'AVG', val: myStats.avg, target: ROTO_TARGETS.avg, isAvg: true },
            { label: 'W', val: myStats.w, target: ROTO_TARGETS.w },
            { label: 'SV', val: myStats.sv, target: ROTO_TARGETS.sv },
            { label: 'K', val: myStats.k_pitch, target: ROTO_TARGETS.k_pitch },
            { label: 'ERA', val: myStats.era, target: ROTO_TARGETS.era, isInverse: true },
            { label: 'WHIP', val: myStats.whip, target: ROTO_TARGETS.whip, isInverse: true },
        ];

        container.innerHTML = cats.map(cat => {
            let pct;
            if (cat.isAvg) {
                pct = cat.target > 0 ? Math.min(100, (cat.val / cat.target) * 100) : 0;
            } else if (cat.isInverse) {
                pct = cat.val > 0 ? Math.min(100, (cat.target / cat.val) * 100) : 0;
            } else {
                pct = cat.target > 0 ? Math.min(100, (cat.val / cat.target) * 100) : 0;
            }
            let barClass = 'bad';
            if (pct >= 80) barClass = 'great';
            else if (pct >= 60) barClass = 'good';
            else if (pct >= 40) barClass = 'fair';

            const display = cat.isAvg ? cat.val.toFixed(3) :
                           (cat.isInverse ? cat.val.toFixed(2) : Math.round(cat.val));

            return `<div class="cat-row">
                <span class="cat-label">${cat.label}</span>
                <div class="cat-bar-bg">
                    <div class="cat-bar ${barClass}" style="width:${pct}%"></div>
                </div>
                <span class="cat-value">${display}</span>
            </div>`;
        }).join('');
    } else {
        // Points mode: show total projected points + weekly estimate + positional points remaining
        const batPts = state.myTeam.filter(p => p.type === 'bat').reduce((s, p) => s + (p.projPoints || 0), 0);
        const pitPts = state.myTeam.filter(p => p.type === 'pit').reduce((s, p) => s + (p.projPoints || 0), 0);
        const total = batPts + pitPts;
        const weeklyEst = total > 0 ? Math.round(total / 23) : 0; // ~23 scoring weeks

        // Positional points remaining on board
        const avail = state.availablePlayers.filter(p => !p.drafted);
        const posPool = ['C','1B','2B','3B','SS','OF','SP','RP'].map(pos => {
            const eligible = avail.filter(p => p.pos && p.pos.includes(pos));
            const topPts = eligible
                .sort((a, b) => (b.projPoints || 0) - (a.projPoints || 0))
                .slice(0, 5)
                .reduce((s, p) => s + (p.projPoints || 0), 0);
            const repLevel = state.replacementLevels ? Math.round(state.replacementLevels[pos] || 0) : 0;
            const aboveRep = eligible.filter(p => (p.projPoints || 0) > repLevel * 1.1).length;
            return { pos, aboveRep, topPts, repLevel };
        });

        container.innerHTML = `
            <div class="cat-row"><span class="cat-label">BAT</span><span class="cat-value accent" style="font-size:1.1em">${Math.round(batPts)} pts</span></div>
            <div class="cat-row"><span class="cat-label">PIT</span><span class="cat-value accent" style="font-size:1.1em">${Math.round(pitPts)} pts</span></div>
            <div class="cat-row" style="border-top:1px solid var(--border);padding-top:6px;margin-top:4px">
                <span class="cat-label" style="font-size:1em;font-weight:800">TOTAL</span>
                <span class="cat-value" style="font-size:1.3em;color:var(--great-value);font-weight:800">${Math.round(total)} pts</span>
            </div>
            <div class="cat-row"><span class="cat-label">~Weekly</span><span class="cat-value" style="font-size:0.95em">${weeklyEst} pts/wk</span></div>
            <div style="margin-top:10px;font-size:0.75em;font-weight:700;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.5px">Positional Depth (above repl)</div>
            ${posPool.map(pp => {
                const urgency = pp.aboveRep <= 3 ? 'color:var(--bad-value);font-weight:700' :
                               pp.aboveRep <= 8 ? 'color:#e67e22;font-weight:600' : 'color:var(--text-muted)';
                return `<div class="cat-row" style="padding:1px 0"><span class="cat-label" style="font-size:0.85em">${pp.pos}</span><span style="font-size:0.85em;${urgency}">${pp.aboveRep} left${pp.aboveRep <= 3 ? ' ⚠' : ''}</span></div>`;
            }).join('')}
        `;
    }
}

function calcTeamRotoStats() {
    const batters = state.myTeam.filter(p => p.type === 'bat');
    const pitchers = state.myTeam.filter(p => p.type === 'pit');

    const stats = {
        r: batters.reduce((s, p) => s + p.r, 0),
        hr: batters.reduce((s, p) => s + p.hr, 0),
        rbi: batters.reduce((s, p) => s + p.rbi, 0),
        sb: batters.reduce((s, p) => s + p.sb, 0),
        avg: batters.length > 0 ?
            batters.reduce((s, p) => s + p.h, 0) / batters.reduce((s, p) => s + (p.pa - p.bb - (p.hbp||0)), 0) || 0 : 0,
        w: pitchers.reduce((s, p) => s + (p.w || 0), 0),
        sv: pitchers.reduce((s, p) => s + (p.sv || 0), 0),
        k_pitch: pitchers.reduce((s, p) => s + p.k, 0),
        era: pitchers.length > 0 ?
            (pitchers.reduce((s, p) => s + (p.er || 0), 0) / pitchers.reduce((s, p) => s + p.ip, 0)) * 9 || 0 : 0,
        whip: pitchers.length > 0 ?
            (pitchers.reduce((s, p) => s + (p.ha || 0) + (p.bba || 0), 0)) / pitchers.reduce((s, p) => s + p.ip, 0) || 0 : 0
    };
    return stats;
}

// ==================== CATEGORY NEEDS ====================
function renderCategoryNeeds() {
    const container = document.getElementById('category-needs');

    if (state.mode === 'roto') {
        const myStats = calcTeamRotoStats();
        // Waiver difficulty: how hard to find this category on waivers (1=easy, 5=impossible)
        const needs = [
            { label: 'SB', val: myStats.sb, target: ROTO_TARGETS.sb, waiver: 5, waiverNote: 'DRAFT!' },
            { label: 'AVG', val: myStats.avg, target: ROTO_TARGETS.avg, isRatio: true, waiver: 5, waiverNote: 'DRAFT!' },
            { label: 'ERA', val: myStats.era, target: ROTO_TARGETS.era, isInverse: true, waiver: 4, waiverNote: 'Draft anchors' },
            { label: 'WHIP', val: myStats.whip, target: ROTO_TARGETS.whip, isInverse: true, waiver: 4, waiverNote: 'Draft anchors' },
            { label: 'HR', val: myStats.hr, target: ROTO_TARGETS.hr, waiver: 3, waiverNote: 'Some on waivers' },
            { label: 'SV', val: myStats.sv, target: ROTO_TARGETS.sv, waiver: 3, waiverNote: 'FAAB wars' },
            { label: 'R', val: myStats.r, target: ROTO_TARGETS.r, waiver: 2, waiverNote: 'Findable' },
            { label: 'RBI', val: myStats.rbi, target: ROTO_TARGETS.rbi, waiver: 2, waiverNote: 'Findable' },
            { label: 'K', val: myStats.k_pitch, target: ROTO_TARGETS.k_pitch, waiver: 1, waiverNote: 'Stream easy' },
            { label: 'W', val: myStats.w, target: ROTO_TARGETS.w, waiver: 1, waiverNote: 'Stream easy' },
        ];

        needs.sort((a, b) => {
            const aPct = a.isInverse ? (a.val > 0 ? a.target/a.val : 0) :
                        (a.isRatio ? a.val/a.target : a.val/a.target);
            const bPct = b.isInverse ? (b.val > 0 ? b.target/b.val : 0) :
                        (b.isRatio ? b.val/b.target : b.val/b.target);
            return aPct - bPct;
        });

        container.innerHTML = needs.map(n => {
            let pct = n.isInverse ? (n.val > 0 ? n.target/n.val : 0) :
                     (n.isRatio ? n.val/n.target : n.val/n.target);
            pct = Math.min(pct, 1);
            let cls = 'weak';
            if (pct >= 0.8) cls = 'strong';
            else if (pct >= 0.5) cls = 'ok';
            const display = n.isRatio ? n.val.toFixed(3) :
                           (n.isInverse ? n.val.toFixed(2) : Math.round(n.val));
            const waiverColor = n.waiver >= 4 ? 'var(--bad-value)' : n.waiver >= 3 ? 'var(--fair-value)' : 'var(--text-dim)';
            return `<div class="need-item">
                <span class="need-label">${n.label}</span>
                <span class="need-status ${cls}">${display} / ${n.isRatio ? n.target.toFixed(3) : n.isInverse ? n.target.toFixed(2) : n.target}</span>
                <span style="font-size:0.7em;color:${waiverColor}" title="Waiver difficulty: ${n.waiver}/5">${n.waiverNote || ''}</span>
            </div>`;
        }).join('');
    } else {
        // Points mode: show roster composition needs
        const batCount = state.myTeam.filter(p => p.type === 'bat').length;
        const pitCount = state.myTeam.filter(p => p.type === 'pit').length;
        const template = ROSTER_POINTS;
        const batSlots = template.filter(s => !['SP','RP','P','BN'].includes(s)).length;
        const pitSlots = template.filter(s => ['SP','RP','P'].includes(s)).length;

        // Check position needs
        const posNeeds = ['C','1B','2B','3B','SS','OF','SP','RP'].map(pos => {
            const have = state.myTeam.filter(p => p.pos.includes(pos)).length;
            const need = template.filter(s => s === pos).length;
            return { pos, have, need };
        });

        container.innerHTML = `
            <div class="need-item">
                <span class="need-label">Hitters</span>
                <span class="need-status ${batCount >= batSlots ? 'strong' : 'ok'}">${batCount}/${batSlots}</span>
            </div>
            <div class="need-item">
                <span class="need-label">Pitchers</span>
                <span class="need-status ${pitCount >= pitSlots ? 'strong' : 'ok'}">${pitCount}/${pitSlots}</span>
            </div>
            ${posNeeds.filter(n => n.need > 0).map(n =>
                `<div class="need-item">
                    <span class="need-label">${n.pos}</span>
                    <span class="need-status ${n.have >= n.need ? 'strong' : n.have > 0 ? 'ok' : 'weak'}">${n.have}/${n.need}</span>
                </div>`
            ).join('')}
        `;
    }
}

// ==================== NOTES ====================
function renderNotes() {
    const container = document.getElementById('player-notes');
    if (!PLAYER_NOTES || PLAYER_NOTES.length === 0) {
        container.innerHTML = '<div class="muted" style="font-size:0.85em">No notes loaded</div>';
        return;
    }

    // Only show notes for available players (drafted ones disappear)
    const activeNotes = PLAYER_NOTES.filter(note => {
        return state.availablePlayers.some(p =>
            p.name.toLowerCase().includes(note.name.toLowerCase()) && !p.drafted
        );
    });

    const draftedNotes = PLAYER_NOTES.filter(note => {
        const player = state.availablePlayers.find(p =>
            p.name.toLowerCase().includes(note.name.toLowerCase())
        );
        return player && player.drafted;
    });

    let html = activeNotes.map(note => {
        return `<div class="note-item">
            <span class="note-player" style="color:var(--good-value)">${note.name}</span>
            <span class="note-text">${note.text}</span>
        </div>`;
    }).join('');

    if (draftedNotes.length > 0) {
        html += `<div style="margin-top:6px;font-size:0.7em;color:var(--text-dim)">${draftedNotes.length} noted player(s) drafted</div>`;
    }

    container.innerHTML = html || '<div class="muted" style="font-size:0.85em">All noted players drafted!</div>';
}

// ==================== DRAFT SCRIPT ====================
const DRAFT_SCRIPT = {
    rounds: [
        {min:1,max:2, label:"FOUNDATION", color:"#e17055",
         text:"Elite bats ONLY. Power-speed combos. Lock AVG anchor (.280+).",
         alert:"If Jose Ramirez is here, TAKE HIM — locks up scarce 3B with Rd1 production."},
        {min:3,max:4, label:"CORE BUILD", color:"#fdcb6e",
         text:"3B by Round 4 or you're in trouble. Scarce 2B (Marte). OF/1B studs.",
         alert:"3B DEADLINE. Remember Bohm. Do not leave Rd4 without a 3B."},
        {min:5,max:7, label:"PIVOT ZONE", color:"#74b9ff",
         text:"First SP (ace ratio anchor). First closer if Tier 1 available. Last safe 3B.",
         alert:"SP run? FADE IT — SP depth is massive. Exception: Skubal/Skenes/Crochet are irreplaceable."},
        {min:8,max:10, label:"ROTATION BUILD", color:"#55efc4",
         text:"2nd-3rd SP. Closer if not taken yet. AVG/SB specialists to balance categories.",
         alert:"Zero closers by Rd10? MUST take one Rd10-12. Only 8-9 safe closers exist."},
        {min:11,max:14, label:"DEPTH + SPECIALISTS", color:"#a29bfe",
         text:"4th SP. Tier 2 closer. Catcher. Category fillers — consult your tracker.",
         alert:"Closer run (5+ in Rds 10-13)? If you have 0 closers, JOIN. If you have 1, stay calm."},
        {min:15,max:17, label:"VALUE HUNTING", color:"#ffeaa7",
         text:"Upside plays (Sal Stewart, prospect arms). Late AVG anchors. Fix weakest category.",
         alert:"Do NOT spend these on redundant categories. If you have 150 HR, you don't need another HR bat."},
        {min:18,max:20, label:"STREAMERS", color:"#636e72",
         text:"Early-season value SP. Committee closer darts. SB cheap shots.",
         alert:"These are 'replace by June 1' picks. Draft for early-season contribution."},
        {min:21,max:23, label:"CLOSING TIME", color:"#2d3436",
         text:"IL stash (injured ace). Prospect lottery ticket. Emergency closer handcuff.",
         alert:"One premium IL stash can win the league. Target best injured pitcher available."},
    ],
    lastCall: {
        '3B': {round:7, severity:'CRITICAL'},
        'RP': {round:12, severity:'HIGH'},
        'SP': {round:10, severity:'HIGH'},
        '2B': {round:16, severity:'MODERATE'},
        'SS': {round:14, severity:'LOW'},
        'C':  {round:20, severity:'LOW'},
        'OF': {round:18, severity:'LOW'},
        '1B': {round:15, severity:'LOW'},
    },
    checkpoints: [
        {round:4, check:"60+ HR committed, 30+ SB, at least one .280+ AVG hitter"},
        {round:10, check:"2-3 SP, 1 closer, 100+ HR, 50+ SB. If AVG < .260, grab high-AVG bat next"},
        {round:14, check:"All starting positions filled. 4+ SP. 1-2 closers. Check every category vs targets"},
    ]
};

const POINTS_DRAFT_SCRIPT = {
    rounds: [
        {min:1,max:2, label:"ELITE VOLUME", color:"#4361ee",
         text:"Best total-point producers. Everyday hitters with power+OBP. Volume is KING in points.",
         alert:"Prioritize GP+HR+BB combos. Schwarber/Olson type > speed-only guys. Points punish empty ABs."},
        {min:3,max:5, label:"INNINGS EATERS", color:"#3a86ff",
         text:"First ace SP (180+ IP projected). High-volume bats. QS machines matter more than ratios.",
         alert:"SP who pitch deep into games = gold. QS + K volume > low ERA with 140 IP."},
        {min:6,max:8, label:"FLOOR BUILDERS", color:"#8338ec",
         text:"Reliable everyday players. Avoid platoon guys. More PA = more points. Add 2nd SP.",
         alert:"AVOID part-time players. A .250/20HR everyday guy > .280/25HR who sits vs LHP."},
        {min:9,max:12, label:"ROTATION DEPTH", color:"#ff006e",
         text:"3rd-4th SP. Holds-eligible RPs (HLD=3pts). Catcher if elite (Raleigh). Fill roster gaps.",
         alert:"Holds are 3pts each — elite hold guys (50+ HLD) are sneaky valuable. Don't ignore them."},
        {min:13,max:16, label:"UPSIDE PLAYS", color:"#fb5607",
         text:"High-K SP. Breakout candidates. Closers (SV=5pts). Fill remaining positions.",
         alert:"Trevor Rogers & Kris Bubic are YOUR TARGETS here. Don't let them slip past."},
        {min:17,max:20, label:"STREAMING SLOTS", color:"#ffbe0b",
         text:"SP streamers (high-K, favorable schedule). Holds specialists. Bench bats with everyday roles.",
         alert:"Draft for Week 1-4 matchups. These are replaceable — maximize early-season points."},
        {min:21,max:26, label:"BENCH DEPTH", color:"#636e72",
         text:"IL stashes. Prospect upside. Emergency depth. Points league rewards volume — fill every slot.",
         alert:"An injured ace returning mid-May can win you the season. Stash the best one available."},
    ]
};

function renderPointsDraftScript(container) {
    const round = Math.ceil(state.currentOverallPick / state.numTeams);
    const phase = POINTS_DRAFT_SCRIPT.rounds.find(r => round >= r.min && round <= r.max) || POINTS_DRAFT_SCRIPT.rounds[POINTS_DRAFT_SCRIPT.rounds.length - 1];

    let html = `<div style="background:${phase.color}20;border-left:3px solid ${phase.color};padding:6px 8px;margin-bottom:8px;border-radius:4px">
        <div style="font-weight:800;color:${phase.color};font-size:0.85em">Rd ${phase.min}-${phase.max}: ${phase.label}</div>
        <div style="font-size:0.8em;margin-top:3px">${phase.text}</div>
        <div style="font-size:0.75em;margin-top:4px;color:var(--bad-value);font-weight:600">${phase.alert}</div>
    </div>`;

    // Personal targets reminder
    const targetsAvail = PERSONAL_TARGETS.filter(name =>
        state.availablePlayers.some(p => p.name === name && !p.drafted)
    );
    if (targetsAvail.length > 0) {
        html += `<div style="font-size:0.75em;padding:4px 6px;background:#ff006e15;border-radius:3px;margin-bottom:6px;border-left:2px solid #ff006e">
            <span style="font-weight:700;color:#ff006e">TARGETS AVAILABLE:</span> ${targetsAvail.join(', ')}
        </div>`;
    }

    // Points-specific tips
    const batCount = state.myTeam.filter(p => p.type === 'bat').length;
    const pitCount = state.myTeam.filter(p => p.type === 'pit').length;
    const totalPts = state.myTeam.reduce((s, p) => s + (p.projPoints || 0), 0);

    if (state.myTeam.length > 0) {
        html += `<div style="font-size:0.75em;padding:4px 6px;background:var(--bg-dark);border-radius:3px;margin-bottom:4px">
            <strong>Team:</strong> ${Math.round(totalPts)} pts projected | ${batCount} bat / ${pitCount} pit
        </div>`;
    }

    // +FORMAT players reminder
    if (state.mode === 'points') {
        const formatPlayers = state.availablePlayers
            .filter(p => !p.drafted && p.formatNote && p.formatNote.includes('H2H'))
            .sort((a, b) => (b.projPoints || 0) - (a.projPoints || 0))
            .slice(0, 3);
        if (formatPlayers.length > 0) {
            html += `<div style="font-size:0.7em;padding:3px 6px;background:#4361ee10;border-radius:3px;margin-bottom:4px">
                <span style="font-weight:700;color:#4361ee">+FORMAT (better in pts):</span> ${formatPlayers.map(p => p.name).join(', ')}
            </div>`;
        }
    }

    container.innerHTML = html;
}

function renderDraftScript() {
    const container = document.getElementById('draft-script');
    if (!container) return;
    if (state.mode !== 'roto') { renderPointsDraftScript(container); return; }

    const round = Math.ceil(state.currentOverallPick / state.numTeams);
    const phase = DRAFT_SCRIPT.rounds.find(r => round >= r.min && round <= r.max) || DRAFT_SCRIPT.rounds[DRAFT_SCRIPT.rounds.length - 1];

    // Current phase
    let html = `<div style="background:${phase.color}20;border-left:3px solid ${phase.color};padding:6px 8px;margin-bottom:8px;border-radius:4px">
        <div style="font-weight:800;color:${phase.color};font-size:0.85em">Rd ${phase.min}-${phase.max}: ${phase.label}</div>
        <div style="font-size:0.8em;margin-top:3px">${phase.text}</div>
        <div style="font-size:0.75em;margin-top:4px;color:var(--bad-value);font-weight:600">${phase.alert}</div>
    </div>`;

    // Position last-call warnings
    const myPositions = new Set();
    state.myTeam.forEach(p => {
        if (p.type === 'pit') { p.pos.forEach(pos => myPositions.add(pos)); }
        else { p.pos.forEach(pos => myPositions.add(pos)); }
    });

    const warnings = [];
    for (const [pos, info] of Object.entries(DRAFT_SCRIPT.lastCall)) {
        const have = state.myTeam.some(p => p.pos.includes(pos));
        if (!have && round >= info.round - 2) {
            const urgency = round >= info.round ? 'OVERDUE' : `${info.round - round} rds left`;
            const color = round >= info.round ? 'var(--bad-value)' : info.severity === 'CRITICAL' ? '#e17055' : info.severity === 'HIGH' ? '#fdcb6e' : 'var(--text-muted)';
            warnings.push(`<span style="color:${color};font-weight:700;font-size:0.75em">${pos}: ${urgency}</span>`);
        }
    }
    if (warnings.length > 0) {
        html += `<div style="margin-bottom:6px;padding:4px 6px;background:var(--bad-value)10;border-radius:3px">
            <div style="font-size:0.7em;font-weight:700;color:var(--bad-value);margin-bottom:2px">POSITION ALERTS</div>
            ${warnings.join(' &bull; ')}
        </div>`;
    }

    // Checkpoint
    const checkpoint = DRAFT_SCRIPT.checkpoints.find(cp => round >= cp.round && round <= cp.round + 2);
    if (checkpoint) {
        html += `<div style="font-size:0.7em;padding:3px 6px;background:#74b9ff15;border-radius:3px;margin-bottom:4px">
            <span style="font-weight:700">Rd${checkpoint.round} checkpoint:</span> ${checkpoint.check}
        </div>`;
    }

    // Run detection: count positions drafted in last round
    if (state.draftLog.length >= state.numTeams) {
        const lastRoundPicks = state.draftLog.slice(-state.numTeams);
        const spCount = lastRoundPicks.filter(e => e.player && e.player.pos.includes('SP')).length;
        const rpCount = lastRoundPicks.filter(e => e.player && e.player.type === 'pit' && (e.player.sv || 0) > 10).length;
        if (spCount >= 4) {
            html += `<div style="font-size:0.75em;padding:3px 6px;background:#e1705520;border-radius:3px;color:#e17055;font-weight:700">SP RUN DETECTED (${spCount} last round) — fade it, grab fallen hitters</div>`;
        }
        if (rpCount >= 3) {
            const hasCloser = state.myTeam.some(p => (p.sv || 0) >= 15);
            html += `<div style="font-size:0.75em;padding:3px 6px;background:#fdcb6e20;border-radius:3px;color:#e17055;font-weight:700">CLOSER RUN (${rpCount} last round) — ${hasCloser ? 'you have one, stay calm' : 'JOIN NOW, you need a closer!'}</div>`;
        }
    }

    container.innerHTML = html;
}

// Add renderDraftScript to updateAll
const _origUpdateAll = updateAll;
updateAll = function() {
    _origUpdateAll();
    try { renderDraftScript(); } catch(e) { console.error('renderDraftScript error:', e); }
};

// ==================== DRAFT LOG ====================
function toggleDraftLog() {
    document.getElementById('draft-log').classList.toggle('hidden');
}

function renderDraftLog() {
    const container = document.getElementById('draft-log-content');
    container.innerHTML = state.draftLog.slice().reverse().map(entry => {
        const playerText = entry.player ? entry.player.name : '(skipped)';
        const posText = entry.player ? entry.player.pos.join('/') : '';
        return `<div class="log-entry ${entry.isMyPick ? 'my-pick' : ''}">
            <span class="log-pick">Rd${entry.round}.${entry.pickInRound}</span>
            <span class="log-team">${entry.isMyPick ? 'MY PICK' : `Team ${getPickInfo(entry.pick).teamPicking}`}</span>
            <span class="log-player">${playerText}</span>
            <span class="muted">${posText}</span>
        </div>`;
    }).join('');
}

// ==================== DRAFT RECAP & ANALYSIS ====================
function generateDraftRecap() {
    if (state.myTeam.length === 0) return;

    const batters = state.myTeam.filter(p => p.type === 'bat');
    const pitchers = state.myTeam.filter(p => p.type === 'pit');
    const myStats = calcTeamRotoStats();
    const totalSGP = state.myTeam.reduce((s, p) => s + (p.value || 0), 0);

    function gradeCategory(val, target, isInverse, isRatio) {
        let pct;
        if (isInverse) pct = target / val;
        else pct = val / target;
        if (pct >= 1.1) return {grade:'A', cls:'A'};
        if (pct >= 0.95) return {grade:'B', cls:'B'};
        if (pct >= 0.8) return {grade:'C', cls:'C'};
        if (pct >= 0.6) return {grade:'D', cls:'D'};
        return {grade:'F', cls:'F'};
    }

    const cats = [
        {label:'R', val:myStats.r, target:ROTO_TARGETS.r},
        {label:'HR', val:myStats.hr, target:ROTO_TARGETS.hr},
        {label:'RBI', val:myStats.rbi, target:ROTO_TARGETS.rbi},
        {label:'SB', val:myStats.sb, target:ROTO_TARGETS.sb},
        {label:'AVG', val:myStats.avg, target:ROTO_TARGETS.avg, isRatio:true},
        {label:'W', val:myStats.w, target:ROTO_TARGETS.w},
        {label:'SV', val:myStats.sv, target:ROTO_TARGETS.sv},
        {label:'K', val:myStats.k_pitch, target:ROTO_TARGETS.k_pitch},
        {label:'ERA', val:myStats.era, target:ROTO_TARGETS.era, isInverse:true},
        {label:'WHIP', val:myStats.whip, target:ROTO_TARGETS.whip, isInverse:true},
    ];

    const grades = cats.map(c => gradeCategory(c.val, c.target, c.isInverse, c.isRatio));
    const gradeMap = {A:4, B:3, C:2, D:1, F:0};
    const avgGrade = grades.reduce((s,g) => s + gradeMap[g.grade], 0) / grades.length;
    const overallGrade = avgGrade >= 3.5 ? 'A' : avgGrade >= 2.5 ? 'B' : avgGrade >= 1.5 ? 'C' : avgGrade >= 0.5 ? 'D' : 'F';

    const myPicks = state.draftLog.filter(e => e.isMyPick && e.player);

    let html = `<div class="recap-title">Draft Recap & Analysis <span class="recap-grade ${overallGrade}">${overallGrade}</span></div>`;

    // Team roster
    html += `<div class="recap-section"><h3>Your Roster (${state.myTeam.length} players)</h3>`;
    myPicks.forEach(entry => {
        const p = entry.player;
        const adp = p.adp || 999;
        const diff = entry.pick - adp;
        let valueTag = '';
        if (diff <= -20) valueTag = `<span class="recap-steal">STEAL (-${Math.abs(Math.round(diff))} vs ADP)</span>`;
        else if (diff >= 20) valueTag = `<span class="recap-reach">REACH (+${Math.round(diff)} vs ADP)</span>`;
        const statLine = p.type === 'bat'
            ? `${p.r}R/${p.hr}HR/${p.rbi}RBI/${p.sb}SB/${p.avg.toFixed(3)}`
            : `${p.ip}IP/${(p.w||0)}W/${(p.sv||0)}SV/${p.k}K/${p.era.toFixed(2)}/${p.whip.toFixed(2)}`;
        const badges = [];
        if (p.isRookie) badges.push('R');
        if (p.cbsSleeper) badges.push('SLP');
        if (p.cbsBreakout) badges.push('BRK');
        if (p.lateRoundFlyer) badges.push('FLY');
        if (p.cbsBust) badges.push('BUST');
        const badgeHtml = badges.map(b => `<span style="font-size:0.7em;color:var(--accent)">[${b}]</span>`).join(' ');
        html += `<div class="recap-pick-row">
            <span class="rd">Rd${entry.round}</span>
            <span class="name">${p.name} ${badgeHtml}</span>
            <span class="pos">${p.pos.join('/')}</span>
            <span class="stats">${statLine}</span>
            ${valueTag}
        </div>`;
    });
    html += '</div>';

    // Category grades
    html += `<div class="recap-section"><h3>Category Grades</h3>`;
    cats.forEach((cat, i) => {
        const g = grades[i];
        const display = cat.isRatio ? cat.val.toFixed(3) : cat.isInverse ? cat.val.toFixed(2) : Math.round(cat.val);
        const tgtDisplay = cat.isRatio ? cat.target.toFixed(3) : cat.isInverse ? cat.target.toFixed(2) : cat.target;
        const pct = cat.isInverse ? Math.min(100, (cat.target / cat.val) * 100) : Math.min(100, (cat.val / cat.target) * 100);
        const barColor = g.grade === 'A' ? 'var(--great-value)' : g.grade === 'B' ? 'var(--good-value)' : g.grade === 'C' ? '#fdcb6e' : 'var(--bad-value)';
        html += `<div class="recap-cat-row">
            <span style="min-width:50px;font-weight:700">${cat.label}</span>
            <span style="min-width:80px">${display} / ${tgtDisplay}</span>
            <div style="flex:1;background:var(--bg-dark);border-radius:5px;margin:0 8px">
                <div class="recap-bar" style="width:${pct}%;background:${barColor}"></div>
            </div>
            <span class="recap-grade ${g.cls}">${g.grade}</span>
        </div>`;
    });
    html += '</div>';

    // Analysis
    const strengths = cats.filter((c,i) => grades[i].grade === 'A').map(c => c.label);
    const weaknesses = cats.filter((c,i) => grades[i].grade === 'D' || grades[i].grade === 'F').map(c => c.label);
    html += `<div class="recap-section"><h3>Analysis</h3>`;
    html += `<div style="font-size:0.85em;margin-bottom:8px"><strong>Total SGP:</strong> ${totalSGP.toFixed(1)}</div>`;
    html += `<div style="font-size:0.85em;margin-bottom:8px"><strong>Composition:</strong> ${batters.length} hitters, ${pitchers.length} pitchers</div>`;
    if (strengths.length > 0) html += `<div style="font-size:0.85em;margin-bottom:6px;color:var(--great-value)"><strong>Strengths:</strong> ${strengths.join(', ')}</div>`;
    if (weaknesses.length > 0) html += `<div style="font-size:0.85em;margin-bottom:6px;color:var(--bad-value)"><strong>Weaknesses:</strong> ${weaknesses.join(', ')} — need waiver attention</div>`;

    const steals = myPicks.filter(e => e.player.adp && (e.pick - e.player.adp) <= -15);
    const reaches = myPicks.filter(e => e.player.adp && (e.pick - e.player.adp) >= 15);
    if (steals.length > 0) html += `<div style="font-size:0.85em;margin-bottom:6px"><strong style="color:var(--great-value)">Best Steals:</strong> ${steals.map(e => `${e.player.name} (Rd${e.round}, ADP ${e.player.adp})`).join(', ')}</div>`;
    if (reaches.length > 0) html += `<div style="font-size:0.85em;margin-bottom:6px"><strong style="color:var(--bad-value)">Reaches:</strong> ${reaches.map(e => `${e.player.name} (Rd${e.round}, ADP ${e.player.adp})`).join(', ')}</div>`;

    const rookieCount = state.myTeam.filter(p => p.isRookie).length;
    if (rookieCount > 0) html += `<div style="font-size:0.85em;margin-bottom:6px"><strong>Rookies:</strong> ${state.myTeam.filter(p=>p.isRookie).map(p=>p.name).join(', ')}</div>`;

    if (weaknesses.length > 0) {
        html += `<div style="font-size:0.85em;margin-top:10px;padding:8px;background:var(--bg-dark);border-radius:6px"><strong>Week 1 Waiver Priorities:</strong><br>`;
        if (weaknesses.includes('SV')) html += `- Target closer handcuffs or committee pitchers<br>`;
        if (weaknesses.includes('SB')) html += `- Target speed specialists (Caballero, Victor Scott, Nunez)<br>`;
        if (weaknesses.includes('AVG')) html += `- Add a .275+ AVG bat, bench low-AVG starters early<br>`;
        if (weaknesses.includes('ERA') || weaknesses.includes('WHIP')) html += `- Stream only favorable matchups, bench risky SP starts early<br>`;
        if (weaknesses.includes('K')) html += `- Stream high-K starters in favorable matchups<br>`;
        if (weaknesses.includes('W')) html += `- Target SP on high-scoring teams for wins<br>`;
        html += `</div>`;
    }
    html += '</div>';

    document.getElementById('draft-recap-body').innerHTML = html;
    document.getElementById('draft-recap-overlay').classList.remove('hidden');
}

// Auto-show recap button when draft completes
const _origUpdateAll2 = updateAll;
updateAll = function() {
    _origUpdateAll2();
    const totalPicks = state.numTeams * state.totalRounds;
    if (state.currentOverallPick > totalPicks && state.myTeam.length > 0) {
        const advBtn = document.getElementById('advance-btn');
        if (advBtn && !advBtn._recapAdded) {
            advBtn.textContent = 'View Draft Recap';
            advBtn.onclick = generateDraftRecap;
            advBtn._recapAdded = true;
        }
    }
};
