const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.resolve(process.cwd(), 'data');
const PAPER_FILE = path.join(DATA_DIR, 'paper-trading.json');
const DEFAULT_BALANCE = 100000;

function defaultState() {
  return {
    initialBalance: DEFAULT_BALANCE,
    balance: DEFAULT_BALANCE,
    realizedPnl: 0,
    positions: [],
    history: [],
    updatedAt: new Date().toISOString(),
  };
}

function loadPaperState() {
  try {
    if (!fs.existsSync(PAPER_FILE)) return defaultState();
    const raw = fs.readFileSync(PAPER_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return { ...defaultState(), ...parsed };
  } catch {
    return defaultState();
  }
}

function savePaperState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  state.updatedAt = new Date().toISOString();
  fs.writeFileSync(PAPER_FILE, JSON.stringify(state, null, 2), 'utf8');
  return state;
}

function placePaperOrder({ symbol, strike, optionType, side, qty, price, sl = null, target = null }) {
  const state = loadPaperState();
  const numQty = Number(qty);
  const numPrice = Number(price);
  if (!symbol || !strike || !['CE', 'PE'].includes(optionType) || !['BUY', 'SELL'].includes(side)) {
    throw new Error('Invalid option order parameters');
  }
  if (!Number.isFinite(numQty) || numQty <= 0 || !Number.isFinite(numPrice) || numPrice <= 0) {
    throw new Error('Quantity and price must be positive numbers');
  }

  const cost = numQty * numPrice;
  if (side === 'BUY' && cost > state.balance) {
    throw new Error(`Insufficient virtual balance (need ₹${cost.toFixed(2)}, have ₹${state.balance.toFixed(2)})`);
  }

  const id = `PT-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const position = {
    id,
    symbol: String(symbol).toUpperCase(),
    strike: Number(strike),
    optionType,
    side,
    qty: numQty,
    entryPrice: numPrice,
    ltp: numPrice,
    sl: sl ? Number(sl) : null,
    target: target ? Number(target) : null,
    openedAt: new Date().toISOString(),
  };

  if (side === 'BUY') {
    state.balance = Number((state.balance - cost).toFixed(2));
  } else {
    // Margin block for option selling (simplified 20% or 1x notional)
    const margin = Number((cost * 1.0).toFixed(2));
    if (margin > state.balance) {
      throw new Error(`Insufficient virtual margin for SELL (need ₹${margin.toFixed(2)})`);
    }
    state.balance = Number((state.balance - margin).toFixed(2));
    position.marginBlocked = margin;
  }

  state.positions.unshift(position);
  savePaperState(state);
  return { state, position };
}

function closePaperPosition(id, exitPrice) {
  const state = loadPaperState();
  const idx = state.positions.findIndex((p) => p.id === id);
  if (idx === -1) throw new Error('Position not found');

  const pos = state.positions[idx];
  const numExit = Number(exitPrice);
  if (!Number.isFinite(numExit) || numExit < 0) {
    throw new Error('Invalid exit price');
  }

  const pnl =
    pos.side === 'BUY'
      ? (numExit - pos.entryPrice) * pos.qty
      : (pos.entryPrice - numExit) * pos.qty;

  const roundedPnl = Number(pnl.toFixed(2));
  if (pos.side === 'BUY') {
    state.balance = Number((state.balance + numExit * pos.qty).toFixed(2));
  } else {
    state.balance = Number((state.balance + (pos.marginBlocked || pos.entryPrice * pos.qty) + roundedPnl).toFixed(2));
  }

  state.realizedPnl = Number((state.realizedPnl + roundedPnl).toFixed(2));
  state.positions.splice(idx, 1);
  state.history.unshift({
    ...pos,
    exitPrice: numExit,
    pnl: roundedPnl,
    closedAt: new Date().toISOString(),
  });

  savePaperState(state);
  return state;
}

function resetPaperState(initialBalance = DEFAULT_BALANCE) {
  const bal = Number(initialBalance);
  const state = defaultState();
  if (Number.isFinite(bal) && bal > 0) {
    state.initialBalance = bal;
    state.balance = bal;
  }
  return savePaperState(state);
}

module.exports = {
  loadPaperState,
  savePaperState,
  placePaperOrder,
  closePaperPosition,
  resetPaperState,
};
