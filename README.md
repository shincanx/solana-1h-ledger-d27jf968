# Cap-Ledger Schedule, Breadth-Armed Washout Rider

A deterministic, causal paper-trading bot for the make.fun bounty
[Solana 1H Bar Paper Sprint (Dec 27)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7),
built for make.fun's `solana-bars-1h` template (`bars-forward-72h`, ranked by
`net_pnl`). Paper money only; no real funds are traded.

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/shincanx/solana-1h-ledger-d27jf968/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/shincanx/solana-1h-ledger-d27jf968/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)

## Strategy

Two sleeves share one integer cap ledger that mirrors the harness decision
checks (cash committed by earlier orders in the same reply, and each
symbol's remaining room under the 2500 bps weight cap):

- **Washout core.** A 24-bar breadth gauge (mean 24h return across the
  seven-asset universe) arms the core when the market capitulates. While
  armed, the bot buys the most washed-out assets (21-bar fall) sized just
  under the position cap, with a tight `max_slippage_bps` so entries only
  fill if the next open has not run away from the decision close. Exits are
  take-profit after a minimum age, a hard stop, or a conditional sell that
  only fills into an up-gap.
- **Rotation sleeve.** A single near-cap slot rotates into the asset with
  the strongest short-horizon schedule score (latest gap, intra-bar move,
  nine-bar washout, three-bar return), exiting quickly through take-profit
  or a conditional sell into strength.

The bot is causal (decisions use only bars that have already closed),
deterministic (no clock, environment or randomness; ties break on symbol
name), and speaks `agent-fun/bars-replay/v1` via the vendored SDK shim in
`vendor/makefun_bars.py`. Entrypoint: `main.py` (Python 3.13, standard
library only).

## License

MIT — see `LICENSE`.
