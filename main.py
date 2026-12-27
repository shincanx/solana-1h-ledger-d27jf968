"""Cap-Ledger Schedule, Breadth-Armed Washout Rider.

A deterministic, causal paper-trading bot for make.fun's solana-bars-1h
template (agent-fun/bars-replay/v1). It only ever looks at bars that have
already closed: every decision on batch k uses closes/opens up to k, and
the harness fills those orders at the open of bar k+1.

Design, in two sleeves that share one cap ledger:

1. Washout core (the rider). The bot tracks a 24-bar breadth gauge: the
   mean 24h return across the whole seven-asset universe. When breadth
   capitulates (mean 24h return at or below -4%), the core is "armed"
   for a window of bars. While armed it buys the most washed-out assets
   (21-bar return at or below -4%), ranked by washout depth, sizing each
   position to just under the harness weight cap (24.9% of equity versus
   the 2500 bps cap). Buys carry a tight max_slippage_bps, so an order
   only fills if the next open has not already run away from the close
   the decision was based on: the schedule is conditional, never chasing.
   Exits are a take-profit after a minimum holding age, a hard stop, or
   a conditional sell (max_slippage_bps = 0, so it only fills into an
   up-gap) once the position is old.

2. Rotation sleeve (the schedule). Idle cash is not left entirely idle:
   a small ledger sleeve rotates a single near-cap slot into the asset
   with the strongest short-horizon schedule score, combining the
   latest gap (open versus prior close), the intra-bar move, a nine-bar
   washout term and a three-bar return term. It only enters on a strong
   score, takes profit quickly, and otherwise exits through a
   conditional sell that only fills into strength, with a hard age cap.

Cap ledger: before any buy is emitted the bot recomputes, in integer
quote units, the cash already committed by earlier orders in the same
reply and each symbol's remaining room under max_weight_bps (held value
at the latest close plus buys already scheduled in this reply). A buy
is clipped to the smaller of its target room, the uncommitted cash and
the cap room, and dropped if it would fall below a minimum useful size.
Sells are emitted before buys so that, at the shared next open, a sell
walks its pool before any same-symbol buy meets it. Sell proceeds never
fund same-reply buys in this harness, so the ledger never counts them.

Everything is deterministic: no clock, no environment, no randomness.
Ties in every ranking break on the symbol name, so two executions of
the same window produce byte-identical replies.
"""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor"))
import makefun_bars

# --- washout core parameters -------------------------------------------
CORE_LOOKBACK = 21          # bars for an asset's washout depth
BREADTH_LOOKBACK = 24       # bars for the universe breadth gauge
BREADTH_ARM = -0.04         # arm the core at/below this mean return
ARM_WINDOW = 12             # bars the core stays armed after capitulation
WASHOUT_MIN = 0.04          # asset 21-bar fall needed to be bought
CORE_WEIGHT_BPS = 2490      # target weight, just under the 2500 cap
CORE_MAX_POSITIONS = 4
CORE_BUY_SLIPPAGE_BPS = 40  # conditional entry: do not chase a runaway open
CORE_SELL_SLIPPAGE_BPS = 0  # conditional exit: only sell into an up-gap
TAKE_PROFIT = 0.03
TAKE_PROFIT_AGE = 3
STOP_LOSS = 0.05
STOP_LOSS_AGE = 12
CORE_MAX_HOLD = 48
MIN_BUY_FRACTION = 0.02     # drop buys smaller than 2% of equity

# --- rotation sleeve parameters ----------------------------------------
SLEEVE_WEIGHT_BPS = 2490
SLEEVE_BUDGET_BPS = 2500    # total sleeve exposure budget
SLEEVE_MAX_POSITIONS = 1
SLEEVE_SCORE_MIN = 0.03
SLEEVE_BUY_SLIPPAGE_BPS = 10000
SLEEVE_SELL_SLIPPAGE_BPS = 20
SLEEVE_HOLD = 1
SLEEVE_MAX_HOLD = 9
SLEEVE_TAKE_PROFIT = 0.02
SLEEVE_STOP_LOSS = 0.04
# schedule score weights: gap, intra-bar, nine-bar washout, 3-bar return
W_GAP, W_INTRA, W_WASH, W_RET = 3.0, 1.0, 0.3, 0.6
SLEEVE_WASH_LOOKBACK = 9
SLEEVE_RET_LOOKBACK = 3


class Ledger:
    """Per-run state: bar history, position ages, sleeve marks, arming."""

    def __init__(self):
        self.opens = {}       # symbol -> {seq: open price (float)}
        self.closes = {}      # symbol -> {seq: close price (float)}
        self.entry_seq = {}   # symbol -> seq its position was first seen
        self.sleeve = {}      # symbol -> seq the sleeve position was seen
        self.last_sell_seq = {}
        self.armed_until = -1
        self.counter = 0

    def client_id(self, prefix):
        self.counter += 1
        return "%s%d" % (prefix, self.counter)

    def record(self, state, batch):
        seq = batch["seq"]
        for bar in batch["bars"]:
            sym = bar["symbol"]
            scale = 10 ** state.symbols[sym]["price_scale"]
            self.opens.setdefault(sym, {})[seq] = int(bar["o"]) / scale
            self.closes.setdefault(sym, {})[seq] = int(bar["c"]) / scale
        # Fills tell us which sleeve buys actually landed.
        for fill in batch["fills"]:
            if fill["status"] == "filled" and fill["side"] == "buy":
                if fill["client_id"].startswith("sb"):
                    self.sleeve[fill["symbol"]] = seq
        held = set(state.positions)
        for sym in held:
            self.entry_seq.setdefault(sym, seq)
        for sym in list(self.entry_seq):
            if sym not in held:
                del self.entry_seq[sym]
        for sym in list(self.sleeve):
            if sym not in held:
                del self.sleeve[sym]

    def ret(self, sym, seq, lookback):
        closes = self.closes.get(sym, {})
        now = closes.get(seq)
        then = closes.get(seq - lookback)
        if now is None or then is None or then == 0:
            return 0.0
        return now / then - 1.0

    def gap(self, sym, seq):
        opens = self.opens.get(sym, {})
        closes = self.closes.get(sym, {})
        if seq in opens and (seq - 1) in closes and closes[seq - 1]:
            return opens[seq] / closes[seq - 1] - 1.0
        return 0.0

    def intra(self, sym, seq):
        opens = self.opens.get(sym, {})
        closes = self.closes.get(sym, {})
        if seq in opens and seq in closes and opens[seq]:
            return closes[seq] / opens[seq] - 1.0
        return 0.0


LEDGER = Ledger()


def on_batch(state, batch):
    seq = batch["seq"]
    LEDGER.record(state, batch)
    if state.warming_up:
        return []
    symbols = sorted(state.symbols)
    equity = state.equity
    if equity <= 0:
        return []
    held = [s for s in symbols if s in state.positions]

    # Breadth gauge: capitulation arms the washout core.
    breadth = sum(LEDGER.ret(s, seq, BREADTH_LOOKBACK) for s in symbols) / len(symbols)
    if breadth <= BREADTH_ARM:
        LEDGER.armed_until = seq + ARM_WINDOW
    armed = seq <= LEDGER.armed_until

    orders = []

    # --- exits first ----------------------------------------------------
    for sym in held:
        pos = state.positions[sym]
        value = state.value(sym, pos.qty)
        gain = value / pos.cost - 1.0 if pos.cost > 0 else 0.0
        age = seq - LEDGER.entry_seq.get(sym, seq)
        do_sell = False
        sell_bps = CORE_SELL_SLIPPAGE_BPS
        if sym in LEDGER.sleeve:
            sleeve_age = seq - LEDGER.sleeve[sym]
            if gain >= SLEEVE_TAKE_PROFIT or gain <= -SLEEVE_STOP_LOSS:
                do_sell, sell_bps = True, 10000
            elif sleeve_age >= SLEEVE_MAX_HOLD:
                do_sell, sell_bps = True, 10000
            elif sleeve_age >= SLEEVE_HOLD:
                do_sell, sell_bps = True, SLEEVE_SELL_SLIPPAGE_BPS
        else:
            if gain >= TAKE_PROFIT and age >= TAKE_PROFIT_AGE:
                do_sell, sell_bps = True, 10000
            elif gain <= -STOP_LOSS and age >= STOP_LOSS_AGE:
                do_sell, sell_bps = True, 10000
            elif age >= CORE_MAX_HOLD:
                do_sell = True  # conditional: only into an up-gap
        if do_sell:
            orders.append({
                "side": "sell",
                "client_id": LEDGER.client_id("x"),
                "symbol": sym,
                "qty": pos.qty,
                "max_slippage_bps": sell_bps,
            })
            LEDGER.last_sell_seq[sym] = seq

    # --- cap ledger for buys -------------------------------------------
    # cash_left and bought_by mirror the harness decision checks exactly:
    # accepted buys in this reply spend cash and consume cap room, sells
    # fund nothing until they fill at the next open.
    cash_left = state.cash
    bought_by = {}
    min_buy = int(MIN_BUY_FRACTION * equity)
    cap_room_total = state.hello["caps"]["max_weight_bps"] * equity // 10000

    def schedule_buy(sym, target_bps, buy_bps, prefix):
        nonlocal cash_left
        held_value = state.value(sym, state.positions[sym].qty) if sym in state.positions else 0
        target_room = target_bps * equity // 10000 - held_value
        cap_room = cap_room_total - held_value - bought_by.get(sym, 0)
        amount = min(target_room, cap_room, cash_left)
        if amount < max(min_buy, int(state.hello["fees"]["min_notional_quote_units"])):
            return False
        orders.append({
            "side": "buy",
            "client_id": LEDGER.client_id(prefix),
            "symbol": sym,
            "notional_quote_units": amount,
            "max_slippage_bps": buy_bps,
        })
        cash_left -= amount
        bought_by[sym] = bought_by.get(sym, 0) + amount
        return True

    # --- washout core entries ------------------------------------------
    if armed:
        ranked = sorted(symbols, key=lambda s: (LEDGER.ret(s, seq, CORE_LOOKBACK), s))
        core_positions = len([s for s in held if s not in LEDGER.sleeve])
        for sym in ranked:
            if -LEDGER.ret(sym, seq, CORE_LOOKBACK) < WASHOUT_MIN:
                continue
            if sym in LEDGER.sleeve:
                continue
            if sym not in state.positions and core_positions >= CORE_MAX_POSITIONS:
                continue
            if schedule_buy(sym, CORE_WEIGHT_BPS, CORE_BUY_SLIPPAGE_BPS, "cb"):
                if sym not in state.positions:
                    core_positions += 1

    # --- rotation sleeve entry -----------------------------------------
    sleeve_value = sum(state.value(s, state.positions[s].qty) for s in LEDGER.sleeve)
    if len(LEDGER.sleeve) < SLEEVE_MAX_POSITIONS and sleeve_value < SLEEVE_BUDGET_BPS * equity // 10000:
        def schedule_score(sym):
            return (W_GAP * LEDGER.gap(sym, seq)
                    + W_INTRA * LEDGER.intra(sym, seq)
                    + W_WASH * (-LEDGER.ret(sym, seq, SLEEVE_WASH_LOOKBACK))
                    + W_RET * LEDGER.ret(sym, seq, SLEEVE_RET_LOOKBACK))

        ranked = sorted(symbols, key=lambda s: (-schedule_score(s), s))
        for sym in ranked:
            if schedule_score(sym) < SLEEVE_SCORE_MIN:
                continue
            if sym in state.positions:
                continue
            if schedule_buy(sym, SLEEVE_WEIGHT_BPS, SLEEVE_BUY_SLIPPAGE_BPS, "sb"):
                break

    return orders[: state.hello["caps"]["max_orders_per_bar"]]


if __name__ == "__main__":
    makefun_bars.run(on_batch)
